package co.twoweeks.memoed

import co.twoweeks.memoed.store.ProtectedStore
import dev.memoed.core.MemoedFirebaseSdkPort
import example.memoed.MemoedCore
import example.memoed.MemoedExecutionContext
import example.memoed.MemoedJournal
import example.memoed.MemoedPorts
import example.memoed.MemoedRuntime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID

internal class Questions(
    private val store: ProtectedStore,
    private val online: () -> Boolean,
    private val routeFor: suspend (RouteRequest) -> Route? = { null },
) {
    data class RouteRequest(val scopeDigest: String, val runId: String)

    class Host(val online: () -> Boolean = { false }, val routeFor: suspend (RouteRequest) -> Route? = { null })

    class Route(
        val scope: JSONObject,
        val configuration: JSONObject,
        val host: MemoedPorts,
        val transport: suspend (effect: String, media: (String) -> ByteArray, authorize: suspend () -> Unit) -> String,
    ) {
        constructor(scope: JSONObject, configuration: JSONObject, host: MemoedPorts,
            sdk: ((String) -> ByteArray) -> MemoedFirebaseSdkPort) :
            this(scope, configuration, host, { effect, media, authorize ->
                sdk(media).let { port ->
                    if (JSONObject(effect).getString("kind") == "measure_input") port.measure(effect, authorize)
                    else port.invoke(effect, authorizeDispatch = authorize)
                }
            })
    }

    data class LocalOriginal(val runId: String, val evidence: AppServices.Evidence)

    data class Result(
        val kind: String,
        val id: String,
        val status: String,
        val artifact: String?,
        val localOriginals: List<LocalOriginal> = emptyList(),
        val inputText: String? = null,
        val createdAtMs: Long = 0L,
        val durationMs: Long? = null,
        val generation: Long = 0L,
    )

    fun openVoiceAudio(result: Result): ByteArray? =
        if (result.kind == "ptt_goal" && result.generation > 0L) store.openQuestionAudio(result.id, result.generation)
        else null

    suspend fun text(input: String, locale: String,
        lookup: suspend (Long) -> List<AppServices.Evidence> = { emptyList() }): Result {
        require(AppServices.validNote(input) && input.encodeToByteArray().size <= 4096) { "INVALID_QUESTION" }
        return run("text_goal", locale, input, null, lookup)
    }

    suspend fun voice(audio: ByteArray, locale: String): Result {
        require(audio.size in 46..960_044 && (audio.size - 44) % 2 == 0 &&
            audio.copyOfRange(0, 44).contentEquals(recordingWavHeader(audio.size - 44))) { "INVALID_QUESTION" }
        return run("ptt_goal", locale, null, audio)
    }

    private suspend fun run(kind: String, locale: String, text: String?, audio: ByteArray?,
        lookup: (suspend (Long) -> List<AppServices.Evidence>)? = null): Result = coroutineScope {
        val id = UUID.randomUUID().toString()
        val generation = store.generation()
        val consent = store.purposeConsent()
        val localOriginals = available { lookup?.invoke(generation).orEmpty() }.orEmpty().map { LocalOriginal(id, it) }
        val size = audio?.size ?: text!!.encodeToByteArray().size
        val hash = audio?.let(::digest) ?: digest(text!!.encodeToByteArray())
        val scopeDigest = digest("${AppServices.OWNER}:$generation:$id:$kind:$hash:$size".encodeToByteArray())
        val request = RouteRequest(scopeDigest, id)
        val route = if (cloudAllowed(generation, consent.revision)) available { routeFor(request) }?.takeIf {
            cloudAllowed(generation, consent.revision) && routeMatches(it, scopeDigest)
        } else null
        val now = System.currentTimeMillis()
        val scope = route?.scope ?: localScope(scopeDigest, consent.revision)
        val spec = json("runId" to id, "requestKey" to id, "ownerId" to AppServices.OWNER, "kind" to kind,
            "scope" to scope, "lease" to json("generation" to generation, "expiresAtMs" to now + 90_000),
            "locale" to if (locale == "ko") "ko" else "en", "nowMs" to now, "deadlineMs" to now + 45_000,
            "stopAtMs" to now + 90_000, "inputRef" to id, "records" to JSONArray())
        if (text != null) spec.put("inputText", text)
        val durationMs = audio?.let { ((it.size - 44L) + 31L) / 32L }
        if (audio != null) {
            val duration = checkNotNull(durationMs)
            spec.put("media", json("contextRef" to id, "clockDomain" to "android-question-samples",
                "acquisitionStartMs" to 0, "acquisitionEndMs" to duration, "frames" to JSONArray(),
                "audioSegments" to JSONArray().put(json("id" to id, "sha256" to hash, "mimeType" to "audio/wav",
                    "startMs" to 0, "endMs" to duration, "serializedBytes" to size))))
        }
        val journal = store.questionJournal(id, generation)
        val runtime = MemoedRuntime(::core, ports(journal, id, generation, scope, consent.revision, route, audio, hash),
            journal.adapter(audio, consent.revision.takeIf { route != null }), this)
        runtime.start(spec.toString(), route?.configuration?.toString() ?: configuration())
        result(kind, checkNotNull(runtime.run())).also { check(it.id == id) }.copy(
            localOriginals = localOriginals,
            inputText = text,
            createdAtMs = now,
            durationMs = durationMs,
            generation = generation,
        )
    }

    suspend fun restore(): Result? = coroutineScope {
        val generation = store.generation()
        val id = store.latestQuestion(generation) ?: return@coroutineScope null
        val journal = store.questionJournal(id, generation)
        val spec = JSONObject(checkNotNull(journal.load())).getJSONObject("state").getJSONObject("spec")
        val scope = spec.getJSONObject("scope")
        val runtime = MemoedRuntime(::core, ports(journal, id, generation, scope, -1, null, null, ""),
            journal.adapter(), this)
        runtime.restore(id)
        val inputText = spec.optString("inputText").takeIf(String::isNotBlank)
        val createdAtMs = spec.optLong("nowMs", 0L)
        val durationMs = spec.optJSONObject("media")?.optLong("acquisitionEndMs")?.takeIf { it > 0L }
        result(spec.getString("kind"), checkNotNull(runtime.view())).copy(
            inputText = inputText,
            createdAtMs = createdAtMs,
            durationMs = durationMs,
            generation = generation,
        )
    }

    private fun cloudAllowed(generation: Long, revision: Long): Boolean =
        store.generation() == generation && online() &&
            store.purposeConsent().let { it.cloudAi && it.revision == revision }

    private fun routeMatches(route: Route, digest: String): Boolean {
        val host = route.configuration.optJSONObject("host") ?: return false
        return host.optString("platform") == "android" && host.optString("surface") == "firebase_android" &&
            host.optString("sdkVersion") == SDK && host.optBoolean("cloudApi") && host.optBoolean("appCheckReady") &&
            route.configuration.optString("mode") == "only_in_cloud" && !route.configuration.optBoolean("localAllowed") &&
            route.scope.optString("digest") == digest && route.scope.optBoolean("cloudAi") &&
            !route.scope.optBoolean("sync") && !route.scope.optBoolean("share") &&
            route.scope.optJSONArray("sources")?.length() == 0 && route.scope.optJSONArray("sourceVersions")?.length() == 0
    }

    private fun ports(journal: ProtectedStore.QuestionJournal, id: String, generation: Long, scope: JSONObject,
        revision: Long, route: Route?, audio: ByteArray?, hash: String): MemoedPorts = object : MemoedPorts {
        override suspend fun authority(): String {
            if (route != null && cloudAllowed(generation, revision)) {
                val value = available { JSONObject(route.host.authority()) }
                if (value != null && cloudAllowed(generation, revision) && authorised(value)) return value.toString()
            }
            return localScope(scope.getString("digest"), scope.getLong("epoch")).apply {
                remove("digest")
                remove("sources")
                put("scopeDigest", scope.getString("digest"))
                put("ownerId", AppServices.OWNER)
                put("leaseGeneration", generation)
                put("deleted", store.generation() != generation)
                put("observedAtMs", System.currentTimeMillis())
            }.toString()
        }

        private fun authorised(value: JSONObject): Boolean {
            val now = System.currentTimeMillis()
            return value.optString("ownerId") == AppServices.OWNER && value.optLong("leaseGeneration") == generation &&
                value.optString("scopeDigest") == scope.getString("digest") && value.optBoolean("cloudAi") &&
                !value.optBoolean("deleted", true) && !value.optBoolean("sync") && !value.optBoolean("share") &&
                value.optLong("observedAtMs") in (now - 30_000)..now &&
                value.optLong("epoch") == scope.getLong("epoch") &&
                value.optLong("sourceRevision") == scope.getLong("sourceRevision") &&
                value.optLong("serverSequence") == scope.getLong("serverSequence") &&
                value.optJSONArray("sourceVersions")?.length() == 0
        }

        private suspend fun authorize() {
            currentCoroutineContext().ensureActive()
            check(cloudAllowed(generation, revision) && authorised(JSONObject(authority()))) { "QUESTION_SCOPE_DENIED" }
            currentCoroutineContext().ensureActive()
        }

        override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
            val command = JSONObject(effect)
            val effectId = command.getString("id")
            val kind = command.getString("kind")
            fun event(type: String) = json("type" to type, "effectId" to effectId)
            return when (kind) {
                "refresh_authority" -> event("authority_refreshed").toString()
                "measure_input", "invoke_sdk" -> {
                    authorize()
                    checkNotNull(route).transport(effect, { raw ->
                        val handle = JSONObject(raw)
                        check(audio != null && handle.getString("id") == id && handle.getString("sha256") == hash &&
                            handle.getString("mimeType") == "audio/wav") { "FOREIGN_QUESTION_INPUT" }
                        audio
                    }, ::authorize).also { authorize() }
                }
                "reserve_attempts" -> {
                    authorize()
                    checkNotNull(route).host.execute(effect, context)
                }
                "release_reservation", "cancel_operation" -> checkNotNull(route).host.execute(effect, context)
                "commit_artifact" -> {
                    authorize()
                    val pending = JSONObject(checkNotNull(journal.load())).getJSONObject("state").getJSONObject("pending")
                    check(pending.toString() == command.toString()) { "FOREIGN_QUESTION_ARTIFACT" }
                    event("host_completed").put("success", true).put("receiptId", "android-question-${digest(effect.encodeToByteArray())}")
                        .put("records", JSONArray()).toString()
                }
                else -> error("UNSUPPORTED_QUESTION_EFFECT")
            }
        }
    }

    private fun ProtectedStore.QuestionJournal.adapter(audio: ByteArray? = null, consentRevision: Long? = null) = object : MemoedJournal {
        override suspend fun commit(expectedRevision: Long, result: String) =
            this@adapter.commit(expectedRevision, result, audio.takeIf { expectedRevision == 0L }, consentRevision)
        override suspend fun load(runId: String) = this@adapter.load()
        override suspend fun claim(effectId: String, expectedRevision: Long) = this@adapter.claim(effectId, expectedRevision)
        override suspend fun recordOutcome(effect: String, event: String) = this@adapter.recordOutcome(effect, event, consentRevision)
        override suspend fun loadOutcome(effectId: String, kind: String) = this@adapter.loadOutcome(effectId, kind)
    }

    private fun result(kind: String, view: String): Result = JSONObject(view).let {
        Result(kind, it.getString("runId"), it.getString("status"), it.optJSONObject("artifact")?.toString())
    }

    private suspend fun <T> available(read: suspend () -> T): T? = try {
        read()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    private fun localScope(digest: String, revision: Long) = json("digest" to digest, "epoch" to revision.coerceAtLeast(1),
        "sourceRevision" to 1, "serverSequence" to 1, "sync" to false, "cloudAi" to false, "share" to false,
        "sourceVersions" to JSONArray(), "sources" to JSONArray())

    private fun configuration() = json(
        "host" to json("platform" to "android", "surface" to "firebase_android", "sdkVersion" to SDK,
            "localApi" to false, "localReady" to false, "secureContext" to true, "userActivation" to false,
            "noCloudGuardVerified" to false, "cloudApi" to false, "appCheckReady" to false),
        "mode" to "only_in_cloud", "localAllowed" to false, "transportId" to "android-questions-unconfigured",
        "modelProfile" to json("id" to "unconfigured", "cloudModel" to "gemini-3.5-flash-lite", "localModel" to JSONObject.NULL,
            "configDigest" to "android-questions-unconfigured", "evidenceId" to "android-questions-unconfigured",
            "inputTokenLimit" to 4096, "outputTokenLimit" to 1024, "modalities" to JSONArray(listOf("text", "audio")),
            "features" to JSONArray(), "thinkingLevel" to "MINIMAL", "languages" to JSONArray(listOf("en", "ko"))),
        "bounds" to JSONArray()).toString()

    private fun json(vararg values: Pair<String, Any>) = JSONObject().apply { values.forEach { (key, value) -> put(key, value) } }
    private fun digest(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
    private fun core(request: String) = MemoedCore.process(request.encodeToByteArray()).decodeToString()

    private companion object { const val SDK = "18.2.0+ondevice16.0.0-beta08" }
}
