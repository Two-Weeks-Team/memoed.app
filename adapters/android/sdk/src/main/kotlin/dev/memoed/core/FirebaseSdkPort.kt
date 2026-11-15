package dev.memoed.core

import com.google.firebase.FirebaseApp
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.InferenceSource
import com.google.firebase.ai.OnDeviceConfig
import com.google.firebase.ai.type.*
import java.security.MessageDigest
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

/** Stateless official SDK18.2 + ondevicebeta08 bridge. No task selection,
 * prompt construction, result parsing, fallback loop or paid retry lives here. */
@OptIn(PublicPreviewAPI::class)
class MemoedFirebaseSdkPort(
    private val app: suspend () -> FirebaseApp,
    private val localGuard: suspend (String) -> Boolean = { false },
    private val resolveMedia: suspend (String) -> ByteArray = { error("MEDIA_PORT_MISSING") },
    private val authorizeInput: suspend (String) -> String = { "{\"permitted\":false}" },
    private val beforeDispatch: suspend (String) -> Unit = {},
    private val useLimitedUseAppCheckTokens: Boolean = false,
    private val sdkVersion: String = "18.2.0+ondevice16.0.0-beta08",
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private class DeadlineClosed : Exception()
    private companion object { const val HEX = "0123456789abcdef" }
    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    /** serde_json string encoding (the Rust payload hash): escape only quote,
     * backslash and C0 controls (short \b \t \n \f \r, otherwise \u00xx); every
     * other Unicode scalar (U+2028, U+0085, DEL, emoji, combining marks) stays raw.
     * org.json's quote() additionally escapes some of these on JVM/Android. */
    private fun quote(s: String): String = buildString(s.length + 2) {
        append('"')
        for (c in s) when (c) {
            '"' -> append("\\\""); '\\' -> append("\\\\")
            '\n' -> append("\\n"); '\r' -> append("\\r"); '\t' -> append("\\t")
            '\b' -> append("\\b"); '\u000c' -> append("\\f")
            else -> if (c < ' ') append("\\u00").append(HEX[c.code shr 4]).append(HEX[c.code and 15]) else append(c)
        }
        append('"')
    }
    /** Core payloads carry objects, arrays, strings, integers, booleans and null
     * only; integral numbers render the same as serde_json. */
    private fun canonical(value: Any?): String = when (value) {
        null, JSONObject.NULL -> "null"
        is JSONObject -> value.keys().asSequence().toList().sorted().joinToString(",", "{", "}") { quote(it) + ":" + canonical(value.get(it)) }
        is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { canonical(value.get(it)) }
        is String -> quote(value)
        is Number -> JSONObject.numberToString(value)
        is Boolean -> value.toString()
        else -> error("UNSUPPORTED_JSON")
    }
    private fun schema(v: JSONObject): Schema {
        val types = v.optJSONArray("type")
        val nullable = types?.let { a -> (0 until a.length()).any { a.getString(it) == "null" } } ?: false
        val type = if (types == null) v.getString("type") else (0 until types.length()).map { types.getString(it) }.first { it != "null" }
        return when (type) {
            "string" -> v.optJSONArray("enum")?.let { a -> Schema.enumeration((0 until a.length()).map { a.getString(it) }, nullable = nullable) } ?: Schema.string(nullable = nullable)
            "integer" -> Schema.integer(nullable = nullable)
            "boolean" -> Schema.boolean(nullable = nullable)
            "array" -> Schema.array(schema(v.getJSONObject("items")), nullable = nullable, minItems = if (v.has("minItems")) v.getInt("minItems") else null, maxItems = if (v.has("maxItems")) v.getInt("maxItems") else null)
            "object" -> {
                val properties = v.getJSONObject("properties")
                val required = v.optJSONArray("required")?.let { a -> (0 until a.length()).map { a.getString(it) }.toSet() } ?: emptySet()
                Schema.obj(properties.keys().asSequence().associateWith { schema(properties.getJSONObject(it)) }, optionalProperties = properties.keys().asSequence().filter { it !in required }.toList(), nullable = nullable)
            }
            else -> error("UNSUPPORTED_SCHEMA")
        }
    }
    suspend fun measure(effect: String): String = execute(effect, true)
    @Suppress("UNUSED_PARAMETER")
    suspend fun invoke(effect: String, inputAdmission: suspend (String) -> String = authorizeInput): String = execute(effect, false)
    private suspend fun execute(effect: String, measuring: Boolean): String {
        val e = JSONObject(effect); val id = e.getString("id"); var invoked = false; var measuringLocal = false
        fun fail(reason: String): String {
            val result = JSONObject().put("type", if(measuring) "input_measurement_failed" else "sdk_failed").put("effectId", id).put("error", reason)
            if(!measuring) result.put("noDispatchVerified", !invoked)
            if(measuring && measuringLocal && reason == "unsupported") result.put("localUnavailable", true)
            return result.toString()
        }
        try {
            val r = e.getJSONObject("request")
            if (e.getString("kind") != (if(measuring) "measure_input" else "invoke_sdk") || r.getString("surface") != "firebase_android" || r.getString("sdkVersion") != sdkVersion) return fail("unsupported")
            if (!measuring && !e.optBoolean("inputVerified", false)) return fail("input_rejected")
            val payload = r.getJSONObject("payload"); val content = payload.getJSONObject("content"); val deadline = r.getLong("deadlineMs")
            fun left(): Long = (deadline - clock()).also { if (it <= 0) throw DeadlineClosed() }
            left(); currentCoroutineContext().ensureActive()
            if (sha(canonical(content).toByteArray(Charsets.UTF_8)) != payload.getString("sha256")) return fail("invalid_response")
            val selected = r.getString("mode")
            if (selected == "only_on_device" && !localGuard(r.toString())) return fail("unsupported")
            val mode = when (selected) {
                "only_in_cloud" -> InferenceMode.ONLY_IN_CLOUD
                "only_on_device" -> InferenceMode.ONLY_ON_DEVICE
                "prefer_on_device" -> InferenceMode.PREFER_ON_DEVICE
                "prefer_in_cloud" -> InferenceMode.PREFER_IN_CLOUD
                else -> return fail("unsupported")
            }
            val parts = Content.Builder().text(content.getString("prompt"))
            var bytes = canonical(content).toByteArray(Charsets.UTF_8).size
            r.optJSONObject("media")?.let { manifest ->
                for (key in listOf("audioSegments", "frames")) {
                    val handles = manifest.optJSONArray(key) ?: JSONArray()
                    // This port currently registers raw-media conversion for cloud only.
                    if (selected != "only_in_cloud" && handles.length() != 0) return fail("unsupported")
                    for (i in 0 until handles.length()) {
                        val h = handles.getJSONObject(i); val data = resolveMedia(h.toString())
                        if (sha(data) != h.getString("sha256")) return fail("invalid_response")
                        bytes += ((data.size + 2) / 3) * 4 + 128
                        parts.inlineData(data, h.getString("mimeType"))
                    }
                }
            }
            if (bytes + 1024 > minOf(10 * 1024 * 1024, r.getJSONObject("envelope").getInt("serializedBytes"))) return fail("invalid_response")
            val config = GenerationConfig.Builder().apply {
                maxOutputTokens = content.getInt("maxOutputTokens")
                if (selected == "only_in_cloud") {
                    responseMimeType = "application/json"; responseSchema = schema(content.getJSONObject("schema"))
                }
                val level = content.optString("thinkingLevel", "")
                if (level.isNotEmpty() && level != "null") thinkingConfig = ThinkingConfig.Builder().setThinkingLevel(when(level) {
                    "MINIMAL" -> ThinkingLevel.MINIMAL; "LOW" -> ThinkingLevel.LOW; "MEDIUM" -> ThinkingLevel.MEDIUM; "HIGH" -> ThinkingLevel.HIGH; else -> return fail("unsupported")
                }).build()
            }.build()
            val ai = FirebaseAI.getInstance(app(), GenerativeBackend.googleAI(), useLimitedUseAppCheckTokens)
            val model = ai.generativeModel(modelName = r.getJSONObject("modelProfile").getString("cloudModel"), generationConfig = config,
                requestOptions = RequestOptions(timeoutInMillis = left()), onDeviceConfig = OnDeviceConfig(mode, maxOutputTokens = content.getInt("maxOutputTokens")))
            val input = listOf(parts.build())
            val profile = r.getJSONObject("modelProfile")
            if(measuring) {
            val measurements = JSONArray()
            suspend fun measure(route: InferenceMode, method: String, modelId: String) {
                val measureModel = ai.generativeModel(modelName = profile.getString("cloudModel"), generationConfig = config,
                    requestOptions = RequestOptions(timeoutInMillis = left()), onDeviceConfig = OnDeviceConfig(route, maxOutputTokens = content.getInt("maxOutputTokens")))
                val started = clock(); val count = withTimeout(left()) { measureModel.countTokens(input) }; val finished = clock()
                measurements.put(JSONObject().put("method",method).put("payloadSha256",payload.getString("sha256"))
                    .put("mediaSha256",r.optJSONObject("media")?.let { sha(canonical(it).toByteArray(Charsets.UTF_8)) } ?: JSONObject.NULL)
                    .put("sdkVersion",sdkVersion).put("modelId",modelId).put("modelConfigDigest",profile.getString("configDigest"))
                    .put("totalTokens",count.totalTokens).put("startedAtMs",started).put("finishedAtMs",finished).put("completeEnvelope",true)
                    .put("responseSha256",sha(canonical(JSONObject().put("totalTokens",count.totalTokens)).toByteArray(Charsets.UTF_8))))
            }
            if(selected != "only_in_cloud") {
                measuringLocal = true
                measure(InferenceMode.ONLY_ON_DEVICE,"firebase_android_on_device_count_tokens",profile.getString("localModel"))
                measuringLocal = false
            }
            if(selected != "only_on_device") measure(InferenceMode.ONLY_IN_CLOUD,"firebase_cloud_count_tokens",profile.getString("cloudModel"))
                return JSONObject().put("type","input_measured").put("effectId",id).put("measurements",measurements).toString()
            }
            beforeDispatch(effect);val started = clock();val remaining = left();invoked = true
            val response = withTimeout(remaining) { generateObservedResponse { model.generateContent(input) } }
            return sdkResponseEvent(e,response,sdkVersion,started,clock())
        } catch (_: CancellationException) { return fail("deadline") }
        catch (_: DeadlineClosed) { return fail("deadline") }
        catch (_: FirebaseAIOnDeviceNotAvailableException) { return fail("unsupported") }
        catch (_: UnsupportedOperationException) { return fail("unsupported") }
        catch (_: Exception) { return fail("unknown") }
    }
}
