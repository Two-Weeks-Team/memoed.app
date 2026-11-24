package co.twoweeks.memoed

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Collections

/**
 * A synthetic M1-03 authority and Firebase provider for the default Android voice Cloud AI route. It transcribes
 * the recording to [transcript], plans no read and explains with missing evidence, as a voice scope binds no
 * original. A run's completed snapshot is served once its explanation was verified.
 */
internal class SyntheticVoiceCloud(private val transcript: String) {
    private val owner = "synthetic-voice-owner"
    private val workspace = "voice-workspace-fixture"
    private val registrationDigest = sha("synthetic-voice-registration")
    private val policies = mapOf("ptt_asr" to "android-asr", "plan" to "android-plan", "explain" to "android-explain")
        .mapValues { (_, id) -> M103VoiceHost.Policy(id, sha(id)) }
    private val completed = Collections.synchronizedSet(mutableSetOf<String>())
    @Volatile var online = true
    @Volatile var scopesDeleted = false
    /** Completed-snapshot requests that reached the authority, as runId:served. */
    val snapshotLog: MutableList<String> = Collections.synchronizedList(mutableListOf())

    private fun snapshot(scopeDigest: String, lease: Long, sequence: Long) = JSONObject().put("ownerId", owner)
        .put("scopeDigest", scopeDigest).put("epoch", 1).put("sourceRevision", 1).put("serverSequence", sequence)
        .put("cloudAi", !scopesDeleted).put("sync", false).put("share", false).put("deleted", scopesDeleted)
        .put("leaseGeneration", lease).put("observedAtMs", System.currentTimeMillis()).put("sourceVersions", JSONArray())

    fun connection() = AndroidVoiceQuestions(online = { online }, completedSnapshot = { request ->
        request.takeIf { it.ownerId == owner && it.runId in completed && it.registrationDigest == registrationDigest }
            ?.let { snapshot(it.scopeDigest, 3, 2).toString() }
            .also { snapshotLog += "${request.runId}:${it != null}" }
    }) { request ->
        checkNotNull(request.pttAudio)
        var sequence = 1L
        val claimed = mutableSetOf<String>()
        val permits = mutableMapOf<String, String>()
        val authority = M103QuestionAuthority { _, body ->
            val command = JSONObject(body)
            val result = when (command.getString("operation")) {
                "register_scope" -> snapshot(request.scopeDigest, 0, sequence)
                "acquire_lease" -> JSONObject().put("runId", request.runId).put("generation", 3)
                    .put("deadlineMs", request.deadlineMs).put("expiresAtMs", request.deadlineMs - 1_000)
                "snapshot" -> snapshot(request.scopeDigest, 3, sequence)
                "register_ptt_query" -> {
                    sequence++
                    JSONObject().put("queryDigest", command.getString("queryDigest")).put("queryGeneration", 1)
                        .put("serverSequence", sequence)
                }
                "claim_measurement" -> {
                    check(claimed.add(command.getJSONObject("binding").getString("effectId")))
                    JSONObject().put("dispatch", true).put("status", "claimed").put("expiresAtMs", request.deadlineMs - 1_000)
                }
                "reserve" -> {
                    val id = command.getString("coreReservationId")
                    permits[id] = "voice-fixture-$id"
                    JSONObject().put("ownerId", owner).put("binding", command.getJSONObject("binding")).put("reservationId", id)
                        .put("receiptId", permits.getValue(id)).put("issuedAtMs", System.currentTimeMillis())
                        .put("expiresAtMs", minOf(request.deadlineMs - 1_000, command.getLong("permitExpiresAtMs")))
                }
                "claim_dispatch" -> {
                    check(command.getString("receiptId") == permits[command.getString("reservationId")])
                    check(claimed.add(command.getString("effectId")))
                    JSONObject().put("dispatch", true).put("status", "claimed").put("expiresAtMs", request.deadlineMs - 1_000)
                }
                "release" -> JSONObject().put("status", "unknown_consumption").put("refunded", 0)
                else -> error("UNEXPECTED_VOICE_AUTHORITY_OPERATION")
            }
            JSONObject().put("result", result).toString()
        }
        AndroidVoiceQuestions.Registration(authority, owner, workspace, "voice-registered-device", policies,
            JSONObject("""{
                "host":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
                    "localApi":false,"localReady":false,"secureContext":true,"userActivation":false,
                    "noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
                "mode":"only_in_cloud","localAllowed":false,"transportId":"android-question-fixture",
                "modelProfile":{"id":"android-fixture","cloudModel":"gemini-3.5-flash-lite","localModel":null,
                    "configDigest":"fixture-config","evidenceId":"fixture-evidence","inputTokenLimit":4096,
                    "outputTokenLimit":1024,"modalities":["text","audio"],"features":[],"thinkingLevel":"MINIMAL",
                    "languages":["en","ko"]},
                "bounds":[{"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"fixture-evidence",
                    "configDigest":"fixture-config"}]}"""), verify = { operation, raw, _ ->
                val effect = JSONObject(raw)
                if (operation == "claim_dispatch" && effect.getJSONObject("request").getString("task") == "explain") {
                    completed.add(request.runId)
                }
            }, registrationDigest = registrationDigest) { raw, resolveMedia, authorize ->
            authorize()
            val effect = JSONObject(raw)
            val req = effect.getJSONObject("request")
            val profile = req.getJSONObject("modelProfile")
            val now = System.currentTimeMillis()
            val event = JSONObject().put("effectId", effect.getString("id"))
            val manifest = req.optJSONObject("media")
            if (manifest != null) resolveMedia(manifest.getJSONArray("audioSegments").getJSONObject(0).toString())
            if (effect.getString("kind") == "measure_input") {
                event.put("type", "input_measured").put("measurements", JSONArray().put(JSONObject()
                    .put("method", "firebase_cloud_count_tokens").put("payloadSha256", req.getJSONObject("payload").getString("sha256"))
                    .put("mediaSha256", manifest?.let { canonicalSha(it) } ?: JSONObject.NULL)
                    .put("sdkVersion", req.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                    .put("modelConfigDigest", profile.getString("configDigest")).put("totalTokens", 20)
                    .put("startedAtMs", now).put("finishedAtMs", now).put("completeEnvelope", true)
                    .put("responseSha256", "a".repeat(64)))).toString()
            } else {
                val output = when (req.getString("task")) {
                    "ptt_asr" -> JSONObject().put("type", "transcript").put("inputRef", request.runId).put("text", transcript)
                        .put("uncertainty", "low").put("method", "speech_transcription").toString()
                    "plan" -> """{"type":"plan","steps":[]}"""
                    "explain" -> """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
                    else -> error("UNEXPECTED_VOICE_TASK")
                }
                event.put("type", "sdk_returned").put("request", req).put("provenance", "in_cloud")
                    .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0)
                    .put("finishReason", "stop").put("rawOutput", output).put("observation", JSONObject()
                        .put("sdkVersion", req.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                        .put("startedAtMs", now).put("finishedAtMs", now).put("traceId", effect.getString("id"))
                        .put("usage", JSONObject.NULL)).toString()
            }
        }
    }

    private companion object {
        fun sha(input: String) = MessageDigest.getInstance("SHA-256").digest(input.encodeToByteArray()).toHexString()
        fun canonical(input: Any?): String = when (input) {
            is JSONObject -> input.keys().asSequence().sorted().joinToString(",", "{", "}") {
                JSONObject.quote(it) + ":" + canonical(input.get(it))
            }
            is JSONArray -> (0 until input.length()).joinToString(",", "[", "]") { canonical(input.get(it)) }
            is String -> JSONObject.quote(input).replace("\\/", "/")
            null, JSONObject.NULL -> "null"
            else -> input.toString()
        }
        fun canonicalSha(input: JSONObject) = sha(canonical(input))
    }
}
