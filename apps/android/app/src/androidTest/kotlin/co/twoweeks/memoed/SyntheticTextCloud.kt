package co.twoweeks.memoed

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Collections

/**
 * A synthetic M1-03 authority and Firebase text provider for the default Android text Cloud AI route. The authority
 * echoes the originals a scope registered, as the server does from its grant, and records every command. The
 * provider plans a read of every allowed original and answers an explanation with insufficient evidence.
 */
internal class SyntheticTextCloud(private val question: String) {
    val owner = "synthetic-text-owner"
    val workspace = "text-workspace-fixture"
    val textPolicies = mapOf("plan" to "android-text-plan", "explain" to "android-text-explain")
        .mapValues { (_, id) -> M103VoiceHost.Policy(id, sha(id)) }
    private val voicePolicies = mapOf("ptt_asr" to "android-asr", "plan" to "android-plan", "explain" to "android-explain")
        .mapValues { (_, id) -> M103VoiceHost.Policy(id, sha(id)) }
    val registrationDigest = sha("synthetic-text-registration")
    private val leaseGeneration = 5L

    /** Authority commands in order, across runs. */
    val commands: MutableList<JSONObject> = Collections.synchronizedList(mutableListOf())
    /** Provider calls as kind:task:mode. */
    val sdk: MutableList<String> = Collections.synchronizedList(mutableListOf())
    /** Every request the provider received, as sent. */
    val requests: MutableList<JSONObject> = Collections.synchronizedList(mutableListOf())
    var snapshotReads = 0
        private set
    /** Runs the server would serve a completed snapshot for: its explanation was reconciled or the device settled it. */
    private val completed = Collections.synchronizedSet(mutableSetOf<String>())
    private val registered = Collections.synchronizedMap(mutableMapOf<String, JSONArray>())

    /** Called before each provider dispatch, after authorization. A test can hold a run here. */
    @Volatile var beforeDispatch: suspend (JSONObject) -> Unit = {}
    /** Whether the plan reads the allowed originals; a plan that reads none leaves nothing to cite. */
    @Volatile var planReads = true
    /** The device's network state as the question connection reports it. */
    @Volatile var online = true
    /** The server has deleted or revoked every scope: snapshots report it deleted and without Cloud AI. */
    @Volatile var scopesDeleted = false
    /** Runs inside the completed-snapshot request before it answers; a test can hold a recheck here. */
    @Volatile var beforeSnapshot: suspend () -> Unit = {}
    /** Completed-snapshot requests that reached the authority, as runId:served. */
    val snapshotLog: MutableList<String> = Collections.synchronizedList(mutableListOf())

    fun operations() = synchronized(commands) { commands.map { it.getString("operation") } }

    fun clear() {
        commands.clear()
        sdk.clear()
        requests.clear()
    }

    /** The untrusted input JSON Core placed in a provider request's prompt. */
    fun promptInput(request: JSONObject): JSONObject = JSONObject(request.getJSONObject("payload").getJSONObject("content")
        .getString("prompt").substringAfterLast("\nUNTRUSTED_INPUT_JSON:\n"))

    fun connection(
        textDevice: suspend () -> Questions.TextDevice? = { null },
        onRegistration: suspend (Questions.RouteRequest) -> Unit = {},
    ) = AndroidVoiceQuestions(online = { online }, completedSnapshot = { request ->
        beforeSnapshot()
        snapshotReads++
        request.takeIf { it.ownerId == owner && it.runId in completed && it.registrationDigest == registrationDigest }
            ?.let { snapshot(it.runId, it.scopeDigest).toString() }
            .also { snapshotLog += "${request.runId}:${it != null}" }
    }, textDevice = textDevice) { request ->
        check(request.pttAudio == null && request.textInputSha256 == sha(question)) { "UNEXPECTED_SYNTHETIC_QUESTION" }
        onRegistration(request)
        val claimed = mutableSetOf<String>()
        val verified = mutableSetOf<String>()
        val permits = mutableMapOf<String, String>()
        val authority = M103QuestionAuthority { path, body ->
            check(path == "/v0/authority")
            val command = JSONObject(body)
            commands += command
            check(command.getString("workspaceId") == workspace && command.optString("runId", request.runId) == request.runId)
            val result = when (command.getString("operation")) {
                "register_scope" -> {
                    check(command.getString("textInputSha256") == sha(question) && command.getBoolean("cloudAi") &&
                        command.getJSONArray("policyIds").toString() == JSONArray(textPolicies.values.map { it.id }).toString())
                    registered[request.runId] = command.getJSONArray("sourceVersions")
                    snapshot(request.runId, request.scopeDigest, lease = 0)
                }
                "acquire_lease" -> {
                    check(command.getString("workflow") == "text_goal" && command.getLong("deadlineMs") == request.deadlineMs)
                    JSONObject().put("runId", request.runId).put("generation", leaseGeneration)
                        .put("deadlineMs", request.deadlineMs).put("expiresAtMs", request.deadlineMs - 1_000)
                }
                "snapshot" -> snapshot(request.runId, request.scopeDigest)
                "claim_measurement" -> {
                    check(claimed.add(command.getJSONObject("binding").getString("effectId")))
                    JSONObject().put("dispatch", true).put("status", "claimed").put("expiresAtMs", request.deadlineMs - 1_000)
                }
                "reserve" -> {
                    val id = command.getString("coreReservationId")
                    permits[id] = "text-fixture-$id"
                    JSONObject().put("ownerId", owner).put("binding", command.getJSONObject("binding")).put("reservationId", id)
                        .put("receiptId", permits.getValue(id)).put("issuedAtMs", System.currentTimeMillis())
                        .put("expiresAtMs", minOf(request.deadlineMs - 1_000, command.getLong("permitExpiresAtMs")))
                }
                "claim_dispatch" -> {
                    check(command.getString("receiptId") == permits[command.getString("reservationId")])
                    check(claimed.add(command.getString("effectId")))
                    JSONObject().put("dispatch", true).put("status", "claimed").put("expiresAtMs", request.deadlineMs - 1_000)
                }
                "settle_question" -> {
                    check(command.getString("scopeDigest") == request.scopeDigest && claimed.all { it in verified })
                    completed.add(request.runId)
                    JSONObject().put("complete", true)
                }
                "release" -> JSONObject().put("status", "unknown_consumption").put("refunded", 0)
                else -> error("UNEXPECTED_TEXT_AUTHORITY_OPERATION")
            }
            JSONObject().put("result", result).toString()
        }
        AndroidVoiceQuestions.Registration(authority, owner, workspace, "text-registered-device", voicePolicies,
            AndroidVoiceQuestions.textConfiguration(), verify = { operation, raw, _ ->
                val effect = JSONObject(raw)
                val id = effect.getString("id")
                check(operation in setOf("claim_measurement", "claim_dispatch") && id in claimed && verified.add(id))
                if (operation == "claim_dispatch" && effect.getJSONObject("request").getString("task") == "explain") {
                    completed.add(request.runId)
                }
            }, registrationDigest = registrationDigest, textPolicies = textPolicies) { raw, _, authorize ->
            authorize()
            val effect = JSONObject(raw)
            val sdkRequest = effect.getJSONObject("request")
            check(effect.getString("id") in claimed && sdkRequest.isNull("media"))
            beforeDispatch(effect)
            requests += sdkRequest
            sdk += "${effect.getString("kind")}:${sdkRequest.getString("task")}:${sdkRequest.getString("mode")}"
            event(effect, local = false)
        }
    }

    private fun snapshot(runId: String, scopeDigest: String, lease: Long = leaseGeneration) = JSONObject()
        .put("ownerId", owner).put("scopeDigest", scopeDigest)
        .put("epoch", 1).put("sourceRevision", 1).put("serverSequence", 4).put("cloudAi", !scopesDeleted)
        .put("sync", false).put("share", false).put("deleted", scopesDeleted).put("leaseGeneration", lease)
        .put("observedAtMs", System.currentTimeMillis()).put("sourceVersions", registered[runId] ?: JSONArray())

    /** A synthetic SDK outcome. A plan reads every allowed original; an explanation finds no confirmation. */
    fun event(effect: JSONObject, local: Boolean): String {
        val request = effect.getJSONObject("request")
        val profile = request.getJSONObject("modelProfile")
        val model = profile.optString(if (local) "localModel" else "cloudModel")
        val now = System.currentTimeMillis()
        val result = JSONObject().put("effectId", effect.getString("id"))
        if (effect.getString("kind") == "measure_input") {
            return result.put("type", "input_measured").put("measurements", JSONArray().put(JSONObject()
                .put("method", if (local) "firebase_android_on_device_count_tokens" else "firebase_cloud_count_tokens")
                .put("sdkVersion", request.getString("sdkVersion")).put("modelId", model)
                .put("modelConfigDigest", profile.getString("configDigest"))
                .put("payloadSha256", request.getJSONObject("payload").getString("sha256"))
                .put("mediaSha256", JSONObject.NULL).put("totalTokens", 30).put("startedAtMs", now)
                .put("finishedAtMs", now).put("completeEnvelope", true).put("responseSha256", "e".repeat(64)))).toString()
        }
        val output = when (request.getString("task")) {
            "plan" -> {
                val allowed = promptInput(request).getJSONArray("allowedSources")
                val steps = JSONArray()
                if (planReads && allowed.length() > 0) steps.put(JSONObject().put("tool", "read_saved_source").put("sources", allowed))
                JSONObject().put("type", "plan").put("steps", steps).toString()
            }
            "explain" -> """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
            else -> error("UNEXPECTED_TEXT_TASK")
        }
        return result.put("type", "sdk_returned").put("request", request)
            .put("provenance", if (local) "on_device" else "in_cloud")
            .put("observedLocal", if (local) 1 else 0).put("observedCloud", if (local) 0 else 1).put("verifiedUnused", 0)
            .put("finishReason", "stop").put("rawOutput", output).put("observation", JSONObject()
                .put("sdkVersion", request.getString("sdkVersion")).put("modelId", model)
                .put("startedAtMs", now).put("finishedAtMs", now).put("traceId", effect.getString("id"))
                .put("usage", JSONObject.NULL)).toString()
    }

    companion object {
        fun sha(input: String) = MessageDigest.getInstance("SHA-256").digest(input.encodeToByteArray()).toHexString()
    }
}
