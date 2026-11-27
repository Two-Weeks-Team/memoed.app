package co.twoweeks.memoed

import dev.memoed.core.firebaseWireDigest
import example.memoed.MemoedExecutionContext
import example.memoed.MemoedPorts
import org.json.JSONObject
import java.security.MessageDigest

internal class M103VoiceHost(
    private val authority: M103QuestionAuthority,
    private val workspaceId: String,
    private val requesterId: String,
    private val question: Questions.RouteRequest,
    private val run: M103QuestionAuthority.VoiceRun,
    private val policies: Map<String, Policy>,
    private val wallClock: () -> Long = System::currentTimeMillis,
    private val monotonic: () -> Long = android.os.SystemClock::elapsedRealtime,
) : MemoedPorts {
    data class Policy(val id: String, val digest: String)

    private data class Admission(
        val operation: String,
        val effect: String,
        val expiresAtMs: Long,
    )

    private var admitted: Admission? = null
    private data class CachedSnapshot(val raw: String, val mutation: Long, val receivedMs: Long, val observedAtMs: Long)
    @Volatile private var cachedSnapshot: CachedSnapshot? = null

    fun route(
        configuration: JSONObject,
        verify: suspend (operation: String, effect: String, outcome: String) -> Unit,
        registrationDigest: String?,
        transport: suspend (effect: String, resolveMedia: (String) -> ByteArray, authorize: suspend () -> Unit) -> String,
    ): Questions.Route = Questions.Route(run.scope, configuration, this,
        admitCloud = ::admit, cloudAuthority = run.lease, registrationDigest = registrationDigest,
        settle = if (question.textInputSha256 != null) ({ authority.settle(workspaceId, question) }) else null,
    ) { effect, resolveMedia, authorize ->
        val admission = checkNotNull(admitted)
        admitted = null
        check(admission.effect == effect)
        val result = transport(effect, resolveMedia) {
            authorize()
            check(authority.hasTimeBefore(admission.expiresAtMs)) { "QUESTION_PERMIT_EXPIRED" }
        }
        val outcome = JSONObject(result)
        val measuring = admission.operation == "claim_measurement"
        check(outcome.getString("effectId") == JSONObject(effect).getString("id"))
        suspend fun verifyCurrent() {
            // Verification uses the separate signed endpoint, outside M103QuestionAuthority.submit.
            cachedSnapshot = null
            try { verify(admission.operation, effect, result) }
            finally { cachedSnapshot = null }
        }
        when (outcome.getString("type")) {
            "input_measured" -> { check(measuring); verifyCurrent() }
            "sdk_returned" -> { check(!measuring); verifyCurrent() }
            "sdk_typed_plan_returned_v2" -> {
                check(!measuring && allowedMode(JSONObject(effect).getJSONObject("request")))
                if (outcome.optString("provenance") in setOf("on_device", "in_cloud")) verifyCurrent()
            }
            "input_measurement_failed" -> {
                check(measuring)
                val request = JSONObject(effect).getJSONObject("request")
                if (outcome.optBoolean("localUnavailable") && request.optString("mode") == "prefer_on_device" &&
                    request.optString("transportId") == dev.memoed.core.ANDROID_HYBRID_TYPED_PLAN_TRANSPORT &&
                    policies["plan"] == AndroidEnrollment.HYBRID_TEXT_PLAN_POLICY) verifyCurrent()
            }
            "sdk_failed" -> check(!measuring)
            else -> error("INVALID_QUESTION_OUTCOME")
        }
        result
    }

    override suspend fun authority(): String {
        // Text-only: retain the voice path's established PTT registration behavior.
        if (question.pttAudio == null) cachedSnapshot?.let { cached ->
            val age = monotonic() - cached.receivedMs
            val observedAge = wallClock() - cached.observedAtMs
            if (cached.mutation == authority.mutationGeneration && age in 0L until 5_000L &&
                observedAge in 0L..25_000L && authority.hasTimeBefore(run.lease.leaseExpiresAtMs)) return cached.raw
        }
        return readFreshAuthority()
    }

    private suspend fun readFreshAuthority(): String {
        cachedSnapshot = null
        val generation = authority.mutationGeneration
        val raw = authority.snapshot(workspaceId, question.runId, question)
        val observed = JSONObject(raw).getLong("observedAtMs")
        if (question.pttAudio == null && generation == authority.mutationGeneration &&
            wallClock() - observed in 0L..25_000L && authority.hasTimeBefore(run.lease.leaseExpiresAtMs)) {
            cachedSnapshot = CachedSnapshot(raw, generation, monotonic(), observed)
        }
        return raw
    }

    override suspend fun registerPttQuery(change: String): String =
        authority.registerPttQuery(workspaceId, question.runId, question, change)

    private suspend fun admit(admission: Questions.CloudAdmission) {
        check(admission.runDeadlineMs == question.deadlineMs)
        val effect = JSONObject(admission.effect)
        val request = effect.getJSONObject("request")
        check(request.getString("runId") == question.runId && request.getString("scopeDigest") == question.scopeDigest &&
            request.getLong("leaseGeneration") == run.lease.leaseGeneration && allowedMode(request))
        val policy = policies.getValue(request.getString("task"))
        val id = effect.getString("id")
        val payload = request.getJSONObject("payload").getString("sha256")
        val operation = when (effect.getString("kind")) {
            "measure_input" -> "claim_measurement"
            "invoke_sdk" -> "claim_dispatch"
            else -> error("INVALID_QUESTION_EFFECT")
        }
        val command = command(operation, id).put("effectSha256", firebaseWireDigest(effect))
            .put("mediaSha256", request.optJSONObject("media")?.let(::firebaseWireDigest))
            .put("textInputSha256", boundInput(request))
        if (question.captureMedia != null) {
            val selected = AndroidCaptureInputs.claim(question.runId, question.captureMedia, request)
            if (operation == "claim_measurement") {
                command.remove("mediaSha256")
                command.put("capture", selected)
            }
        }
        if (operation == "claim_measurement") {
            command.put("binding", binding(id, request, payload, policy))
                .put("sourceVersions", request.getJSONArray("sourceVersions")).put("policyId", policy.id)
            if (policy == AndroidEnrollment.HYBRID_TEXT_PLAN_POLICY) command.put("selectedMode", request.getString("mode"))
        } else {
            command.put("effectId", id).put("payloadSha256", payload).put("policyDigest", policy.digest)
                .put("reservationId", request.getString("reservationId")).put("receiptId", effect.getString("reservationReceipt"))
        }
        val accepted = authority.submit(command)
        check(accepted.getBoolean("dispatch") && accepted.getString("status") == "claimed") { "QUESTION_DISPATCH_DENIED" }
        val expiry = accepted.getLong("expiresAtMs")
        check(authority.hasTimeBefore(expiry) && expiry <= run.lease.leaseExpiresAtMs) { "QUESTION_PERMIT_EXPIRED" }
        admitted = Admission(operation, admission.effect, expiry)
    }

    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
        val input = JSONObject(effect)
        val id = input.getString("id")
        val event = JSONObject().put("effectId", id)
        when (input.getString("kind")) {
            "reserve_attempts" -> {
                val intent = input.getJSONObject("intent")
                val policy = policies.getValue(intent.getString("task"))
                val binding = binding(id, intent, intent.getString("payloadSha256"), policy)
                val expiry = input.getLong("permitExpiresAtMs")
                val reservation = command("reserve", id).put("coreReservationId", id)
                    .put("binding", binding).put("policyId", policy.id)
                    .put("sourceVersions", intent.getJSONArray("sourceVersions"))
                    .put("mediaSha256", intent.optString("mediaSha256").takeUnless { intent.isNull("mediaSha256") })
                    .put("textInputSha256", question.textInputSha256)
                    .put("attempts", input.getInt("attempts")).put("cloudAttempts", input.getInt("cloudAttempts"))
                    .put("permitExpiresAtMs", expiry)
                if (policy == AndroidEnrollment.HYBRID_TEXT_PLAN_POLICY) reservation.put("selectedMode", intent.getString("mode"))
                if (question.captureMedia != null) {
                    reservation.remove("mediaSha256")
                    reservation.put("capture", AndroidCaptureInputs.claim(question.runId, question.captureMedia, intent))
                }
                val permit = authority.submit(reservation)
                check(permit.getString("ownerId") == run.lease.ownerId && permit.getString("reservationId") == id &&
                    firebaseWireDigest(permit.getJSONObject("binding")) == firebaseWireDigest(binding) &&
                    authority.hasTimeBefore(permit.getLong("expiresAtMs")) &&
                    permit.getLong("expiresAtMs") <= minOf(expiry, run.lease.leaseExpiresAtMs))
                return event.put("type", "reservation_committed").put("receiptId", permit.getString("receiptId")).toString()
            }
            "release_reservation" -> authority.submit(command("release", id).put("reservationId", input.getString("reservationId"))
                .put("receiptId", input.getString("receiptId")).put("disposition", input.getString("disposition")))
            "cancel_operation" -> Unit
            else -> error("INVALID_QUESTION_EFFECT")
        }
        return event.put("type", "cleanup_finished").put("success", true).toString()
    }

    private suspend fun binding(id: String, input: JSONObject, payload: String, policy: Policy): JSONObject {
        // Binding must use the server's current sequence/epoch, never a reused snapshot.
        val current = JSONObject(readFreshAuthority())
        authority.requireVoiceScope(current, run.lease.ownerId, question, run.lease.leaseGeneration)
        check(input.getString("runId") == question.runId && input.getString("scopeDigest") == question.scopeDigest &&
            input.getLong("epoch") == current.getLong("epoch") && current.getLong("epoch") == run.scope.getLong("epoch") &&
            input.getLong("leaseGeneration") == run.lease.leaseGeneration &&
            sameSourceVersions(input.getJSONArray("sourceVersions"), question.sourceVersions) &&
            allowedMode(input))
        return JSONObject().put("workspaceId", workspaceId).put("scopeId", question.runId)
            .put("runId", question.runId).put("requestKey", question.runId).put("requesterId", requesterId)
            .put("effectId", id).put("stepIndex", input.getInt("stepIndex")).put("leaseGeneration", run.lease.leaseGeneration)
            .put("scopeDigest", question.scopeDigest).put("epoch", current.getLong("epoch"))
            .put("sourceRevision", current.getLong("sourceRevision")).put("serverSequence", current.getLong("serverSequence"))
            .put("payloadSha256", payload).put("policyDigest", policy.digest).put("deadlineMs", question.deadlineMs)
            .put("queryDigest", input.opt("queryDigest").takeUnless { input.isNull("queryDigest") })
    }

    private fun allowedMode(input: JSONObject): Boolean {
        if (input.optString("mode") == "only_in_cloud") return true
        return question.pttAudio == null && question.captureMedia == null && question.textInputSha256 != null &&
            question.sourceVersions.isNotEmpty() && policies["plan"] == AndroidEnrollment.HYBRID_TEXT_PLAN_POLICY &&
            input.optString("mode") == "prefer_on_device" && input.optString("task") == "plan" &&
            input.optString("transportId") == dev.memoed.core.ANDROID_HYBRID_TYPED_PLAN_TRANSPORT
    }

    /**
     * A typed question's model input must be the question its grant bound. Its digest repeats on every claim, as a
     * voice question's audio digest does; the server compares it with the grant. Voice returns null.
     */
    private fun boundInput(request: JSONObject): String? {
        val digest = question.textInputSha256 ?: return null
        val prompt = request.getJSONObject("payload").getJSONObject("content").getString("prompt")
        val input = JSONObject(prompt.substringAfterLast("\nUNTRUSTED_INPUT_JSON:\n"))
        val query = MessageDigest.getInstance("SHA-256").digest(input.getString("query").encodeToByteArray()).toHexString()
        check(query == digest) { "FOREIGN_QUESTION_INPUT" }
        return digest
    }

    private fun command(operation: String, id: String): JSONObject = JSONObject().put("operation", operation)
        .put("workspaceId", workspaceId).put("runId", question.runId).put("scopeId", question.runId)
        .put("idempotencyKey", MessageDigest.getInstance("SHA-256").digest(id.encodeToByteArray()).toHexString())
}
