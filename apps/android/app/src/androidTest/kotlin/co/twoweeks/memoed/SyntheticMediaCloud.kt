package co.twoweeks.memoed

import dev.memoed.core.firebaseWireDigest
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

/** Fixture only: exercises the product Capture host, Core and protected Store without a provider call. */
internal class SyntheticMediaCloud(private val text: String) {
    var scopeOpens = 0
    var measurements = 0
    var generations = 0
    var beforeReturn: (() -> Unit)? = null
    var visionMethod = "visible_text"
    var failMeasurements = 0
    var unknownGeneration = false
    val stepTexts = mutableMapOf<Int, String>()
    val resolved = mutableListOf<String>()
    private val owner = "synthetic-media-owner"

    fun host(): Questions.Host {
        val connection = AndroidVoiceQuestions(online = { true }, textDevice = { null }) { selected ->
            val media = JSONObject(checkNotNull(selected.captureMedia))
            val policies = AndroidCaptureInputs.tasks(media).associateWith {
                M103VoiceHost.Policy("synthetic-$it", sha(it.encodeToByteArray()))
            }
            val claims = mutableSetOf<String>()
            val permits = mutableMapOf<String, String>()
            fun snapshot(lease: Long) = JSONObject().put("ownerId", owner).put("scopeDigest", selected.scopeDigest)
                .put("epoch", 1).put("sourceRevision", 1).put("serverSequence", 1)
                .put("cloudAi", true).put("sync", false).put("share", false).put("deleted", false)
                .put("leaseGeneration", lease).put("observedAtMs", System.currentTimeMillis()).put("sourceVersions", JSONArray())
            val authority = M103QuestionAuthority { _, raw ->
                val command = JSONObject(raw)
                val result = when (command.getString("operation")) {
                    "register_scope" -> {
                        check(command.getString("captureMediaSha256") == firebaseWireDigest(media))
                        scopeOpens++
                        snapshot(0)
                    }
                    "acquire_lease" -> {
                        check(command.getString("workflow") == "capture" && command.getBoolean("analysisOnly"))
                        check(command.getInt("audioChunks") == media.getJSONArray("audioSegments").length())
                        check(command.getBoolean("includeVision") == (media.getJSONArray("frames").length() > 0))
                        JSONObject().put("runId", selected.runId).put("generation", 3)
                            .put("deadlineMs", selected.deadlineMs).put("expiresAtMs", selected.deadlineMs - 1_000)
                    }
                    "snapshot" -> snapshot(3)
                    "claim_measurement" -> {
                        check(claims.add(command.getJSONObject("binding").getString("effectId")))
                        JSONObject().put("dispatch", true).put("status", "claimed").put("expiresAtMs", selected.deadlineMs - 1_000)
                    }
                    "reserve" -> {
                        val id = command.getString("coreReservationId")
                        permits[id] = "media-fixture-$id"
                        JSONObject().put("ownerId", owner).put("binding", command.getJSONObject("binding")).put("reservationId", id)
                            .put("receiptId", permits.getValue(id)).put("issuedAtMs", System.currentTimeMillis())
                            .put("expiresAtMs", minOf(selected.deadlineMs - 1_000, command.getLong("permitExpiresAtMs")))
                    }
                    "claim_dispatch" -> {
                        check(command.getString("receiptId") == permits[command.getString("reservationId")])
                        check(claims.add(command.getString("effectId")))
                        JSONObject().put("dispatch", true).put("status", "claimed").put("expiresAtMs", selected.deadlineMs - 1_000)
                    }
                    "release" -> JSONObject().put("status", "unknown_consumption").put("refunded", 0)
                    else -> error("UNEXPECTED_MEDIA_AUTHORITY_OPERATION")
                }
                JSONObject().put("result", result).toString()
            }
            val unusedVoice = listOf("ptt_asr", "plan", "explain").associateWith { M103VoiceHost.Policy(it, "a".repeat(64)) }
            AndroidVoiceQuestions.Registration(authority, owner, "fixture-workspace", "fixture-requester", unusedVoice,
                AndroidVoiceQuestions.captureConfiguration(), verify = { _, _, _ -> }, registrationDigest = "b".repeat(64),
                capturePolicies = policies) { raw, resolve, authorize ->
                authorize()
                val effect = JSONObject(raw)
                val request = effect.getJSONObject("request")
                val manifest = request.getJSONObject("media")
                for (kind in listOf("audioSegments", "frames")) {
                    val parts = manifest.getJSONArray(kind)
                    for (i in 0 until parts.length()) {
                        val handle = parts.getJSONObject(i)
                        val bytes = resolve(handle.toString())
                        check(sha(bytes) == handle.getString("sha256") && bytes.size == handle.getInt("serializedBytes"))
                        resolved += handle.getString("id")
                    }
                }
                val profile = request.getJSONObject("modelProfile")
                val now = System.currentTimeMillis()
                val event = JSONObject().put("effectId", effect.getString("id"))
                if (effect.getString("kind") == "measure_input") {
                    measurements++
                    if (failMeasurements > 0) {
                        failMeasurements--
                        return@Registration event.put("type", "input_measurement_failed").put("error", "unavailable").toString()
                    }
                    event.put("type", "input_measured").put("measurements", JSONArray().put(JSONObject()
                        .put("method", "firebase_cloud_count_tokens").put("payloadSha256", request.getJSONObject("payload").getString("sha256"))
                        .put("mediaSha256", firebaseWireDigest(manifest)).put("sdkVersion", request.getString("sdkVersion"))
                        .put("modelId", profile.getString("cloudModel")).put("modelConfigDigest", profile.getString("configDigest"))
                        .put("totalTokens", 20).put("startedAtMs", now).put("finishedAtMs", now)
                        .put("completeEnvelope", true).put("responseSha256", "a".repeat(64)))).toString()
                } else {
                    generations++
                    if (unknownGeneration) return@Registration event.put("type", "sdk_failed").put("error", "unknown")
                        .put("noDispatchVerified", false).toString()
                    val task = request.getString("task")
                    val output = JSONObject().put("inputRef", effect.getString("inputRef"))
                        .put("text", stepTexts[request.getInt("stepIndex")] ?: text).put("uncertainty", "low")
                    when (task) {
                        "capture_asr" -> output.put("type", "transcript").put("method", "speech_transcription")
                        "vision" -> output.put("type", "vision").put("method", visionMethod).put("sources", JSONArray())
                        else -> error("UNREQUESTED_MEDIA_TASK_$task")
                    }
                    beforeReturn?.invoke()
                    event.put("type", "sdk_returned").put("request", request).put("provenance", "in_cloud")
                        .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0)
                        .put("finishReason", "stop").put("rawOutput", output.toString()).put("observation", JSONObject()
                            .put("sdkVersion", request.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                            .put("startedAtMs", now).put("finishedAtMs", now).put("traceId", effect.getString("id"))
                            .put("usage", JSONObject.NULL)).toString()
                }
            }
        }
        return Questions.Host(online = { true }, localText = { null }, routeFor = connection::route)
    }

    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
}
