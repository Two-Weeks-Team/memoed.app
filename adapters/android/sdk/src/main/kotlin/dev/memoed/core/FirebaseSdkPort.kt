package dev.memoed.core

import com.google.firebase.FirebaseApp
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.InferenceSource
import com.google.firebase.ai.OnDeviceConfig
import com.google.firebase.ai.OnDeviceModelOption
import com.google.firebase.ai.OnDeviceModelStatus
import com.google.firebase.ai.type.*
import java.security.MessageDigest
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

private const val HEX = "0123456789abcdef"
const val ANDROID_TYPED_PLAN_TRANSPORT = "android-question-mlkit-typed-plan-v1"
const val ANDROID_HYBRID_TYPED_PLAN_TRANSPORT = "android-text-hybrid-v1"
private const val TYPED_PLAN_EVENT = "sdk_typed_plan_returned_v1"
private const val HYBRID_TYPED_PLAN_EVENT = "sdk_typed_plan_returned_v2"
private const val TYPED_PLAN_MEASUREMENT = "ml_kit_android_typed_plan_count_tokens_v1"
private fun legacyTypedPlan(request: JSONObject) = request.optString("transportId") == ANDROID_TYPED_PLAN_TRANSPORT &&
    request.optString("surface") == "firebase_android" && request.optString("mode") == "only_on_device" &&
    request.optString("task") == "plan" && request.optString("schemaId") == "plan@1" && request.isNull("media")
private fun hybridTypedPlan(request: JSONObject) = request.optString("transportId") == ANDROID_HYBRID_TYPED_PLAN_TRANSPORT &&
    request.optString("surface") == "firebase_android" && request.optString("mode") in setOf("prefer_on_device", "only_in_cloud") &&
    request.optString("task") == "plan" && request.optString("schemaId") == "plan@1" && request.isNull("media")
private fun typedPlan(request: JSONObject) = legacyTypedPlan(request) || hybridTypedPlan(request)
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

fun firebaseWireDigest(value: JSONObject): String = sha(canonical(value).encodeToByteArray())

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
    private val typedDevice: TypedPlanDevice? = null,
    private val hybridDevice: HybridPlanDevice? = null,
) {
    interface TypedPlanDevice {
        suspend fun count(request: TypedPlanInput, authorize: suspend () -> Unit): Int
        suspend fun generate(request: TypedPlanInput, authorize: suspend () -> Unit): TypedPlanResult
    }

    data class TypedPlanInput(val prompt: String, val maxOutputTokens: Int, val model: String)
    data class TypedPlanResult(val candidateCount: Int, val sdkFinish: Int?, val typedObject: JSONObject?)

    interface HybridPlanDevice {
        suspend fun count(request: HybridPlanInput, mode: InferenceMode, authorize: suspend () -> Unit): Int
        suspend fun generate(request: HybridPlanInput, authorize: suspend () -> Unit): HybridPlanResult
    }
    data class HybridPlanInput(val prompt: String, val maxOutputTokens: Int, val cloudModel: String,
        val localModel: String?, val mode: InferenceMode)
    data class HybridPlanResult(val candidateCount: Int, val sdkFinish: Int?, val typedObject: JSONObject?,
        val source: InferenceSource?, val usage: JSONObject? = null, val returnedModelId: String? = null)

    /** A [TypedPlanDevice] throws this when the on-device model refuses use while the app is not in the
     * foreground (AICore BACKGROUND_USE_BLOCKED). A measurement then reports `unavailable`: nothing was counted
     * or dispatched and the question can be asked again in the foreground. A generation keeps `unknown`,
     * because its dispatch is not verified as unused. */
    class BackgroundUseBlocked(cause: Throwable? = null) : Exception("LOCAL_MODEL_BACKGROUND_USE_BLOCKED", cause)

    companion object {
        private fun defaultApp(): FirebaseApp? = try {
            FirebaseApp.getInstance()
        } catch (_: IllegalStateException) {
            null
        }

        fun hasDefaultApp(): Boolean = defaultApp() != null

        /** Readiness, typed-plan dispatch and measurement must select the same local model category. */
        fun onDeviceConfiguration(mode: InferenceMode, maxOutputTokens: Int? = null, candidateCount: Int = 1): OnDeviceConfig =
            if (mode == InferenceMode.ONLY_IN_CLOUD) OnDeviceConfig(mode, maxOutputTokens = maxOutputTokens, candidateCount = candidateCount)
            else OnDeviceConfig(mode, maxOutputTokens = maxOutputTokens, candidateCount = candidateCount, modelOption = OnDeviceModelOption.PREVIEW)

        fun localTypedPlanPort(device: TypedPlanDevice, localGuard: suspend (String) -> Boolean): MemoedFirebaseSdkPort =
            MemoedFirebaseSdkPort(app = { error("TYPED_PORT_REQUIRES_LOCAL_PLAN") }, localGuard = localGuard, typedDevice = device)

        @OptIn(PublicPreviewAPI::class)
        suspend fun readyTextDevice(typedDevice: TypedPlanDevice? = null): Pair<String, MemoedFirebaseSdkPort>? = withTimeoutOrNull(2_000) {
            val app = defaultApp() ?: return@withTimeoutOrNull null
            val model = FirebaseAI.getInstance(app, GenerativeBackend.googleAI()).generativeModel(
                modelName = "gemini-3.5-flash-lite",
                onDeviceConfig = onDeviceConfiguration(InferenceMode.ONLY_ON_DEVICE),
            ).onDeviceExtension ?: return@withTimeoutOrNull null
            if (model.checkStatus() != OnDeviceModelStatus.AVAILABLE) return@withTimeoutOrNull null
            val name = model.getModelName()
            val guard: suspend (String) -> Boolean = { request ->
                val selected = JSONObject(request)
                selected.getString("mode") == "only_on_device" && selected.isNull("media") &&
                    model.checkStatus() == OnDeviceModelStatus.AVAILABLE &&
                    model.getModelName() == name
            }
            name to if (typedDevice != null) localTypedPlanPort(typedDevice, guard)
                else MemoedFirebaseSdkPort(app = { app }, localGuard = guard)
        }
    }

    private class DeadlineClosed : Exception()
    /** Mechanical conversion of the A1 schemas (plan@1, asr@1, ocr@1, explain@1,
     * memo-draft@2, extract@1). Integer enum (`revision`), minLength and
     * additionalProperties are dropped; Rust revalidates all of them. */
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
    suspend fun measure(effect: String, authorizeDispatch: suspend () -> Unit = {}): String =
        execute(effect, true, authorizeDispatch)
    @Suppress("UNUSED_PARAMETER")
    suspend fun invoke(effect: String, inputAdmission: suspend (String) -> String = authorizeInput,
        authorizeDispatch: suspend () -> Unit = {}): String = execute(effect, false, authorizeDispatch)
    private suspend fun execute(effect: String, measuring: Boolean, authorizeDispatch: suspend () -> Unit): String {
        val e = JSONObject(effect); val id = e.getString("id"); var invoked = false; var measuringLocal = false
        fun fail(reason: String): String {
            val result = JSONObject().put("type", if(measuring) "input_measurement_failed" else "sdk_failed").put("effectId", id).put("error", reason)
            if(!measuring) result.put("noDispatchVerified", !invoked)
            if(measuring && measuringLocal && reason == "unsupported") result.put("localUnavailable", true)
            return result.toString()
        }
        try {
            suspend fun authorize() {
                currentCoroutineContext().ensureActive()
                authorizeDispatch()
                currentCoroutineContext().ensureActive()
            }
            val r = e.getJSONObject("request")
            if (e.getString("kind") != (if(measuring) "measure_input" else "invoke_sdk") || r.getString("surface") != "firebase_android" || r.getString("sdkVersion") != sdkVersion) return fail("unsupported")
            if (!measuring && !e.optBoolean("inputVerified", false)) return fail("input_rejected")
            val payload = r.getJSONObject("payload"); val content = payload.getJSONObject("content"); val deadline = r.getLong("deadlineMs")
            fun left(): Long = (deadline - clock()).also { if (it <= 0) throw DeadlineClosed() }
            left(); currentCoroutineContext().ensureActive()
            if (sha(canonical(content).toByteArray(Charsets.UTF_8)) != payload.getString("sha256")) return fail("invalid_response")
            schemaIdentityError(r, content)?.let { return fail(it) }
            val selected = r.getString("mode")
            if (selected == "only_on_device" && !localGuard(r.toString())) return fail("unsupported")
            if (r.optString("transportId") == ANDROID_TYPED_PLAN_TRANSPORT) {
                if (!legacyTypedPlan(r) || selected != e.getString("mode")) return fail("unsupported")
                val device = typedDevice ?: return fail("unsupported")
                val profile = r.getJSONObject("modelProfile")
                val model = profile.getString("localModel")
                if (!content.isNull("thinkingLevel") ||
                    canonical(content).toByteArray(Charsets.UTF_8).size + 1024 >
                    minOf(10 * 1024 * 1024, r.getJSONObject("envelope").getInt("serializedBytes"))) return fail("invalid_response")
                val input = TypedPlanInput(content.getString("prompt"), content.getInt("maxOutputTokens"), model)
                if (!measuring) beforeDispatch(effect)
                val started = clock()
                val response = JSONObject().put("effectId", id)
                if (measuring) {
                    val count = withTimeout(left()) { device.count(input, ::authorize) }
                    val measured = JSONObject().put("method", TYPED_PLAN_MEASUREMENT)
                        .put("payloadSha256", payload.getString("sha256")).put("mediaSha256", JSONObject.NULL)
                        .put("sdkVersion", sdkVersion).put("modelId", model).put("modelConfigDigest", profile.getString("configDigest"))
                        .put("totalTokens", count).put("startedAtMs", started).put("finishedAtMs", clock()).put("completeEnvelope", true)
                        .put("responseSha256", sha(canonical(JSONObject().put("totalTokens", count)).encodeToByteArray()))
                    return response.put("type", "input_measured").put("measurements", JSONArray().put(measured)).toString()
                }
                val result = withTimeout(left()) {
                    device.generate(input) {
                        authorize()
                        invoked = true
                    }
                }
                val typed = result.typedObject
                return response.put("type", TYPED_PLAN_EVENT).put("request", r)
                    .put("typedObject", typed ?: JSONObject.NULL)
                    .put("typedReceipt", JSONObject().put("candidateCount", result.candidateCount)
                        .put("sdkFinish", result.sdkFinish ?: JSONObject.NULL)
                        .put("typedObjectSha256", typed?.let { sha(canonical(it).encodeToByteArray()) } ?: JSONObject.NULL))
                    .put("observation", JSONObject().put("sdkVersion", sdkVersion).put("modelId", model)
                        .put("startedAtMs", started).put("finishedAtMs", clock()).put("traceId", id)
                        .put("usage", JSONObject.NULL).put("rawSha256", JSONObject.NULL)).toString()
            }
            val mode = when (selected) {
                "only_in_cloud" -> InferenceMode.ONLY_IN_CLOUD
                "only_on_device" -> InferenceMode.ONLY_ON_DEVICE
                "prefer_on_device" -> InferenceMode.PREFER_ON_DEVICE
                "prefer_in_cloud" -> InferenceMode.PREFER_IN_CLOUD
                else -> return fail("unsupported")
            }
            if (r.optString("transportId") == ANDROID_HYBRID_TYPED_PLAN_TRANSPORT) {
                if (!hybridTypedPlan(r) || selected != e.getString("mode")) return fail("unsupported")
                val device = hybridDevice ?: return fail("unsupported")
                val profile = r.getJSONObject("modelProfile")
                if (!content.isNull("thinkingLevel") ||
                    canonical(content).encodeToByteArray().size + 1024 >
                    minOf(10 * 1024 * 1024, r.getJSONObject("envelope").getInt("serializedBytes"))) return fail("invalid_response")
                val localModel = profile.optString("localModel").takeUnless { profile.isNull("localModel") || it.isBlank() }
                if (mode == InferenceMode.PREFER_ON_DEVICE && localModel == null) return fail("unsupported")
                val input = HybridPlanInput(content.getString("prompt"), content.getInt("maxOutputTokens"),
                    profile.getString("cloudModel"), localModel, mode)
                authorize()
                val response = JSONObject().put("effectId", id)
                if (measuring) {
                    val measurements = JSONArray()
                    suspend fun count(route: InferenceMode, method: String, model: String) {
                        val started = clock()
                        val tokens = withTimeout(left()) { device.count(input, route, ::authorize) }
                        measurements.put(JSONObject().put("method", method).put("payloadSha256", payload.getString("sha256"))
                            .put("mediaSha256", JSONObject.NULL).put("sdkVersion", sdkVersion).put("modelId", model)
                            .put("modelConfigDigest", profile.getString("configDigest")).put("totalTokens", tokens)
                            .put("startedAtMs", started).put("finishedAtMs", clock()).put("completeEnvelope", true)
                            .put("responseSha256", sha(canonical(JSONObject().put("totalTokens", tokens)).encodeToByteArray())))
                    }
                    if (mode == InferenceMode.PREFER_ON_DEVICE) {
                        measuringLocal = true
                        count(InferenceMode.ONLY_ON_DEVICE, TYPED_PLAN_MEASUREMENT, requireNotNull(localModel))
                    }
                    measuringLocal = false
                    count(InferenceMode.ONLY_IN_CLOUD, "firebase_cloud_count_tokens", input.cloudModel)
                    return response.put("type", "input_measured").put("measurements", measurements).toString()
                }
                beforeDispatch(effect)
                val started = clock()
                val result = withTimeout(left()) {
                    device.generate(input) {
                        authorize()
                        invoked = true
                    }
                }
                val source = when (result.source) {
                    InferenceSource.ON_DEVICE -> "on_device"
                    InferenceSource.IN_CLOUD -> "in_cloud"
                    else -> "unknown"
                }
                val typed = result.typedObject
                return response.put("type", HYBRID_TYPED_PLAN_EVENT).put("request", r).put("provenance", source)
                    .put("typedObject", typed ?: JSONObject.NULL)
                    .put("typedReceipt", JSONObject().put("candidateCount", result.candidateCount)
                        .put("sdkFinish", result.sdkFinish ?: JSONObject.NULL)
                        .put("typedObjectSha256", typed?.let { sha(canonical(it).encodeToByteArray()) } ?: JSONObject.NULL))
                    .put("observation", JSONObject().put("sdkVersion", sdkVersion)
                        .put("modelId", if (source == "on_device") localModel ?: JSONObject.NULL else input.cloudModel)
                        .put("returnedModelId", result.returnedModelId ?: JSONObject.NULL)
                        .put("startedAtMs", started).put("finishedAtMs", clock()).put("traceId", id)
                        .put("usage", result.usage ?: JSONObject.NULL).put("rawSha256", JSONObject.NULL)).toString()
            }
            authorize()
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
            if (!measuring) beforeDispatch(effect)
            authorize()
            val ai = FirebaseAI.getInstance(app(), GenerativeBackend.googleAI(), useLimitedUseAppCheckTokens)
            val model = ai.generativeModel(modelName = r.getJSONObject("modelProfile").getString("cloudModel"), generationConfig = config,
                requestOptions = RequestOptions(timeoutInMillis = left()), onDeviceConfig = onDeviceConfiguration(mode, content.getInt("maxOutputTokens")))
            val input = listOf(parts.build())
            val profile = r.getJSONObject("modelProfile")
            if(measuring) {
            val measurements = JSONArray()
            suspend fun measure(route: InferenceMode, method: String, modelId: String) {
                val measureModel = ai.generativeModel(modelName = profile.getString("cloudModel"), generationConfig = config,
                    requestOptions = RequestOptions(timeoutInMillis = left()), onDeviceConfig = onDeviceConfiguration(route, content.getInt("maxOutputTokens")))
                val started = clock(); val count = withTimeout(left()) {
                    authorize()
                    measureModel.countTokens(input)
                }; val finished = clock()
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
            val started = clock()
            val response = withTimeout(left()) {
                authorize()
                invoked = true
                generateObservedResponse { model.generateContent(input) }
            }
            return sdkResponseEvent(e,response,sdkVersion,started,clock())
        } catch (_: CancellationException) { return fail("deadline") }
        catch (_: DeadlineClosed) { return fail("deadline") }
        catch (_: FirebaseAIOnDeviceNotAvailableException) { return fail("unsupported") }
        catch (_: UnsupportedOperationException) { return fail("unsupported") }
        catch (_: BackgroundUseBlocked) { return fail(if (measuring) "unavailable" else "unknown") }
        catch (_: Exception) { return fail("unknown") }
    }
}

/** A1 versioned task schemas (inference-contract.md). The identity copy must equal
 * the hashed payload copy, prompt/validator versions and the output discriminator;
 * an unknown id fails closed. Like Core `request_contract_matches`, a pre-A1
 * request is legacy only if every A1 field is absent (Core also checks
 * spec.memoTargets, which no effect carries). Android's on-device config has no
 * language parameter: the local locale relies on Core ModelProfile.languages and
 * the injected localGuard. */
val TASK_SCHEMA_IDS = mapOf("plan" to "plan@1", "ptt_asr" to "asr@1", "capture_asr" to "asr@1", "vision" to "ocr@1",
    "explain" to "explain@1", "prepare" to "explain@1", "memo" to "memo-draft@2", "extract" to "extract@1")
private val SCHEMA_OUTPUT_TYPES = mapOf("plan@1" to "plan", "asr@1" to "transcript", "ocr@1" to "vision", "explain@1" to "explain",
    "memo-draft@2" to "memo", "extract@1" to "extract")
internal fun schemaIdentityError(r: JSONObject, content: JSONObject): String? {
    fun absent(o: JSONObject, key: String) = !o.has(key) || o.isNull(key) || o.opt(key) == ""
    if (absent(r, "schemaId")) {
        val legacy = listOf("schemaId", "locale", "promptVersion", "validatorVersion").all { absent(content, it) } &&
            absent(r, "locale") && absent(r, "sourceRevision") && (r.optJSONArray("baseRevisions")?.length() ?: 0) == 0
        return if (legacy) null else "invalid_response"
    }
    val id = TASK_SCHEMA_IDS[r.optString("task")]
    if (id == null || r.optString("schemaId") != id) return "unsupported"
    val locale = r.optString("locale")
    val version = "$id:$locale:prompt@1" + if (typedPlan(r)) ":mlkit-typed-schema-in-prompt@1" else ""
    val type = content.optJSONObject("schema")?.optJSONObject("properties")?.optJSONObject("type")?.optJSONArray("enum")
    val typeOk = type != null && type.length() == 1 && type.opt(0) == SCHEMA_OUTPUT_TYPES[id]
    return if (content.optString("schemaId") != id || locale !in setOf("ko", "en") || content.optString("locale") != locale ||
        r.opt("sourceRevision") !is Number || content.optString("promptVersion") != version ||
        content.optString("validatorVersion") != "$id:$locale:validator@1" || !typeOk) "invalid_response" else null
}

class MemoedReceiptException(val code: String) : Exception(code)
private val ROUTE_ORIGINS = mapOf("only_on_device" to "core_local_only", "only_in_cloud" to "core_cloud_only",
    "prefer_on_device" to "sdk_hybrid", "prefer_in_cloud" to "sdk_hybrid")
private val RECEIPT_EVENTS = mapOf("measure_input" to setOf("input_measured", "input_measurement_failed"),
    "invoke_sdk" to setOf("sdk_returned", TYPED_PLAN_EVENT, HYBRID_TYPED_PLAN_EVENT, "sdk_failed"))
private val MEASUREMENT_FIELDS = listOf("method", "payloadSha256", "mediaSha256", "sdkVersion", "modelId", "modelConfigDigest", "totalTokens",
    "startedAtMs", "finishedAtMs", "completeEnvelope", "responseSha256")
private val OBSERVATION_FIELDS = listOf("sdkVersion", "modelId", "returnedModelId", "startedAtMs", "finishedAtMs", "usage", "traceId", "rawSha256",
    "outputTokenUpperBound")
private val IDENTITY_FIELDS = listOf("runId", "effectId", "stepIndex", "reservationId", "leaseGeneration", "scopeDigest", "epoch", "sourceVersions",
    "surface", "sdkVersion", "transportId", "task")

/** Audit receipt (inference-contract.md, receipt; same definition as
 * adapters/web/firebase-port.mjs `inferenceReceipt`): hashes and metadata only,
 * never prompt, raw output or media bytes. `ownerId`/`requestedMode` come from
 * the requester's RunState; the Core event is forwarded unchanged. */
fun inferenceReceipt(effect: String, event: String, ownerId: String, requestedMode: String): String {
    val e = JSONObject(effect); val ev = JSONObject(event); val nil = JSONObject.NULL
    fun pick(source: JSONObject?, keys: List<String>) = JSONObject().apply { keys.forEach { put(it, source?.opt(it) ?: nil) } }
    val kind = e.optString("kind"); val id = e.optString("id"); val r = e.optJSONObject("request")
    val selected = r?.optString("mode") ?: ""; val origin = ROUTE_ORIGINS[selected]; val type = ev.optString("type")
    if (r == null || origin == null || RECEIPT_EVENTS[kind]?.contains(type) != true || ev.optString("effectId") != id ||
        r.optString("effectId") != id || e.optString("mode") != selected) throw MemoedReceiptException("receipt_event_mismatch")
    // Core narrows PREFER to an ONLY route but never widens or swaps it.
    if (ownerId.isEmpty() || requestedMode !in ROUTE_ORIGINS ||
        (requestedMode != selected && !(requestedMode.startsWith("prefer_") && selected.startsWith("only_")))) throw MemoedReceiptException("receipt_binding_invalid")
    val profile = r.getJSONObject("modelProfile"); val payload = r.getJSONObject("payload")
    val out = pick(r, IDENTITY_FIELDS).put("kind", kind).put("mode", selected).put("modelProfileId", profile.opt("id") ?: nil)
        .put("modelConfigDigest", profile.opt("configDigest") ?: nil).put("payloadSha256", payload.opt("sha256") ?: nil)
        .put("schemaId", r.opt("schemaId") ?: nil).put("locale", r.opt("locale") ?: nil).put("sourceRevision", r.opt("sourceRevision") ?: nil)
        .put("baseRevisions", r.optJSONArray("baseRevisions") ?: JSONArray()).put("requestedMode", requestedMode).put("selectedMode", selected)
        .put("routeOrigin", origin).put("mediaSha256", r.optJSONObject("media")?.let { sha(canonical(it).toByteArray(Charsets.UTF_8)) } ?: nil)
        .put("requestIdempotencyKey", sha(canonical(JSONObject().put("ownerId", ownerId).put("runId", r.opt("runId") ?: nil).put("effectId", id)
            .put("kind", kind).put("stepIndex", r.opt("stepIndex") ?: nil).put("leaseGeneration", r.opt("leaseGeneration") ?: nil)
            .put("reservationId", r.opt("reservationId") ?: nil).put("payloadSha256", payload.opt("sha256") ?: nil)).toByteArray(Charsets.UTF_8)))
    if (kind == "measure_input") {
        val measurements = ev.optJSONArray("measurements") ?: JSONArray()
        return out.put("measurements", JSONArray((0 until measurements.length()).map { pick(measurements.getJSONObject(it), MEASUREMENT_FIELDS) }))
            .put("error", ev.opt("error") ?: nil).let(::canonical)
    }
    if (type == "sdk_failed") {
        // No observation: counts are known zero only for a verified non-dispatch.
        val counted: Any = if (ev.optBoolean("noDispatchVerified", false)) 0 else nil
        return out.put("provenance", "unknown").put("observedLocal", counted).put("observedCloud", counted).put("verifiedUnused", nil)
            .put("finishReason", nil).put("error", ev.opt("error") ?: nil).put("observation", nil)
            .put("fallbackObserved", if (origin == "sdk_hybrid" && counted == nil) nil else false).let(::canonical)
    }
    if (type == TYPED_PLAN_EVENT || type == HYBRID_TYPED_PLAN_EVENT) {
        val hybrid = type == HYBRID_TYPED_PLAN_EVENT
        val typed = ev.optJSONObject("typedReceipt") ?: throw MemoedReceiptException("receipt_event_mismatch")
        val observation = ev.optJSONObject("observation")
        val obj = ev.opt("typedObject")?.takeUnless { it == nil }
        val hash = obj?.let { sha(canonical(it).encodeToByteArray()) } ?: nil
        if (!(if (hybrid) hybridTypedPlan(r) else legacyTypedPlan(r)) || canonical(ev.getJSONObject("request")) != canonical(r) ||
            ev.has("rawOutput") || observation == null || !observation.isNull("rawSha256") ||
            typed.opt("typedObjectSha256") != hash) throw MemoedReceiptException("receipt_event_mismatch")
        val source = if (hybrid) ev.optString("provenance", "unknown") else "on_device"
        if (source !in setOf("on_device", "in_cloud", "unknown")) throw MemoedReceiptException("receipt_event_mismatch")
        if (hybrid && selected == "only_in_cloud" && source != "in_cloud") throw MemoedReceiptException("receipt_route_violation")
        val finish = when (typed.optInt("sdkFinish", Int.MIN_VALUE)) {
            0 -> "stop"
            1 -> "max_tokens"
            else -> "other"
        }
        val known = source != "unknown"
        return out.put("provenance", source)
            .put("observedLocal", if (known) if (source == "on_device") 1 else 0 else nil)
            .put("observedCloud", if (known) if (source == "in_cloud") 1 else 0 else nil)
            .put("verifiedUnused", if (known) if (hybrid && source == "on_device") 1 else 0 else nil)
            .put("finishReason", finish).put("error", nil).put("typedPlanReceiptV1", typed)
            .put("observation", pick(observation, OBSERVATION_FIELDS))
            .put("fallbackObserved", if (!known) nil else hybrid && selected == "prefer_on_device" && source == "in_cloud").let(::canonical)
    }
    if (typedPlan(r)) throw MemoedReceiptException("receipt_event_mismatch")
    val rawSha256 = sha(ev.optString("rawOutput", "").toByteArray(Charsets.UTF_8))
    val observation = ev.optJSONObject("observation")
    val given = observation?.opt("rawSha256")
    if (given != null && given != nil && given != rawSha256) throw MemoedReceiptException("receipt_raw_hash_mismatch")
    val provenance = ev.optString("provenance", "unknown")
    val fallback: Any = when (origin) {
        "core_local_only" -> if (ev.optInt("observedCloud") > 0 || provenance == "in_cloud") throw MemoedReceiptException("privacy_violation") else false
        "core_cloud_only" -> if (ev.optInt("observedLocal") > 0 || provenance == "on_device") throw MemoedReceiptException("receipt_route_violation") else false
        else -> if (provenance == "unknown") nil else provenance != (if (selected == "prefer_on_device") "on_device" else "in_cloud")
    }
    return out.put("provenance", provenance).put("observedLocal", ev.opt("observedLocal") ?: nil).put("observedCloud", ev.opt("observedCloud") ?: nil)
        .put("verifiedUnused", ev.opt("verifiedUnused") ?: nil).put("finishReason", ev.opt("finishReason") ?: nil).put("error", nil)
        .put("observation", pick(observation, OBSERVATION_FIELDS).put("rawSha256", rawSha256)).put("fallbackObserved", fallback).let(::canonical)
}
