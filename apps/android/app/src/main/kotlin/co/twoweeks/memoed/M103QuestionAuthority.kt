package co.twoweeks.memoed

import co.twoweeks.memoed.store.ProtectedStore
import example.memoed.MemoedAuthorityException
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong

internal class M103QuestionAuthority(
    private val beforeExpiry: (Long) -> Boolean = { System.currentTimeMillis() < it },
    private val post: suspend (path: String, body: String) -> String,
) {
    private val mutations = AtomicLong()
    val mutationGeneration: Long get() = mutations.get()
    data class VoiceRun(val scope: JSONObject, val lease: ProtectedStore.QuestionAuthority)

    suspend fun openVoiceRun(
        workspaceId: String,
        ownerId: String,
        question: Questions.RouteRequest,
        policyIds: List<String>,
        requireCurrentConsent: suspend () -> Unit,
    ): VoiceRun {
        val manifest = JSONObject(requireNotNull(question.pttAudio))
        require(policyIds.size == 3 && policyIds.toSet().size == 3 && question.sourceVersions.isEmpty())
        return openRun(workspaceId, ownerId, question, policyIds, "ptt_goal", "pttAudio" to manifest, requireCurrentConsent)
    }

    /**
     * A typed question binds the digest of its input text, the local originals it may read and the two text_goal
     * policies; it has no original audio.
     */
    suspend fun openTextRun(
        workspaceId: String,
        ownerId: String,
        question: Questions.RouteRequest,
        textInputSha256: String,
        policyIds: List<String>,
        requireCurrentConsent: suspend () -> Unit,
    ): VoiceRun {
        require(question.pttAudio == null && textInputSha256.matches(Regex("[0-9a-f]{64}")) && question.sourceVersions.isNotEmpty())
        require(policyIds.size == 2 && policyIds.toSet().size == 2)
        return openRun(workspaceId, ownerId, question, policyIds, "text_goal", "textInputSha256" to textInputSha256,
            requireCurrentConsent)
    }

    suspend fun openCaptureRun(
        workspaceId: String,
        ownerId: String,
        request: Questions.RouteRequest,
        policyIds: List<String>,
    ): VoiceRun {
        val manifest = JSONObject(requireNotNull(request.captureMedia))
        require(request.pttAudio == null && request.textInputSha256 == null && request.sourceVersions.isEmpty())
        request.restoreSpec?.let { raw ->
            val spec = JSONObject(raw)
            require(spec.getString("runId") == request.runId && spec.getString("kind") == "capture" && spec.getBoolean("analysisOnly") &&
                spec.getString("ownerId") == ownerId && spec.getLong("deadlineMs") == request.deadlineMs &&
                spec.getJSONObject("scope").getString("digest") == request.scopeDigest &&
                dev.memoed.core.firebaseWireDigest(spec.getJSONObject("media")) == dev.memoed.core.firebaseWireDigest(manifest))
            request.requireCurrentConsent()
            val current = JSONObject(snapshot(workspaceId, request.runId, request))
            val generation = spec.getJSONObject("lease").getLong("generation")
            requireVoiceScope(current, ownerId, request, generation)
            request.requireCurrentConsent()
            return VoiceRun(spec.getJSONObject("scope"), ProtectedStore.QuestionAuthority(ownerId, generation,
                spec.getJSONObject("lease").getLong("expiresAtMs"), request.deadlineMs, request.scopeDigest))
        }
        return openRun(workspaceId, ownerId, request, policyIds, "capture",
            "captureMediaSha256" to dev.memoed.core.firebaseWireDigest(manifest), request.requireCurrentConsent)
    }

    private suspend fun openRun(
        workspaceId: String,
        ownerId: String,
        question: Questions.RouteRequest,
        policyIds: List<String>,
        workflow: String,
        input: Pair<String, Any>,
        requireCurrentConsent: suspend () -> Unit,
    ): VoiceRun {
        val runId = question.runId
        val versions = question.sourceVersions.map(::JSONObject)
        requireCurrentConsent()
        val registered = submit(command("register_scope", workspaceId, runId)
            .put("scopeDigest", question.scopeDigest)
            .put("sourceRevision", 1)
            .put("sourceVersions", JSONArray(versions))
            .put("cloudAi", true).put("sync", false).put("share", false)
            .put("policyIds", JSONArray(policyIds))
            .put(input.first, input.second))
        requireVoiceScope(registered, ownerId, question, 0)

        requireCurrentConsent()
        val acquire = command("acquire_lease", workspaceId, runId, runId)
            .put("workflow", workflow).put("requestKey", runId).put("goalId", runId)
            .put("deadlineMs", question.deadlineMs)
        if (workflow == "capture") {
            val media = JSONObject(requireNotNull(question.captureMedia))
            acquire.put("analysisOnly", true).put("grantId", runId).put("audioChunks", media.getJSONArray("audioSegments").length())
                .put("includeVision", media.getJSONArray("frames").length() > 0)
        }
        val granted = submit(acquire)
        check(granted.getString("runId") == runId && granted.getLong("deadlineMs") == question.deadlineMs)
        val lease = ProtectedStore.QuestionAuthority(ownerId, granted.getLong("generation"),
            granted.getLong("expiresAtMs"), question.deadlineMs, question.scopeDigest)

        requireCurrentConsent()
        val current = submit(command("snapshot", workspaceId, runId, runId))
        requireCurrentConsent()
        requireVoiceScope(current, ownerId, question, lease.leaseGeneration)
        check(hasTimeBefore(lease.leaseExpiresAtMs) &&
            current.getLong("epoch") == registered.getLong("epoch") &&
            current.getLong("serverSequence") >= registered.getLong("serverSequence"))
        return VoiceRun(JSONObject().put("digest", question.scopeDigest)
            .put("epoch", current.getLong("epoch"))
            .put("sourceRevision", current.getLong("sourceRevision"))
            .put("serverSequence", current.getLong("serverSequence"))
            .put("cloudAi", true).put("sync", false).put("share", false)
            .put("sources", JSONArray(versions.map { version ->
                JSONObject().put("originalId", version.getString("sourceId")).put("revision", version.getLong("rowRevision"))
            }))
            .put("sourceVersions", JSONArray(versions)), lease)
    }

    suspend fun snapshot(workspaceId: String, scopeId: String, question: Questions.RouteRequest): String =
        submit(command("snapshot", workspaceId, scopeId, question.runId)).toString()

    suspend fun completedSnapshot(workspaceId: String, question: Questions.RestoreRequest): String =
        submit(command("completed_question_snapshot", workspaceId, question.runId, question.runId)
            .put("scopeDigest", question.scopeDigest)).toString()

    /**
     * Completes a typed run whose saved answer needs no further model step. The server accepts it only when every
     * step the run opened is reconciled, or its signed hybrid cloud result retains an unknown local attempt;
     * the run then opens no new step and UNKNOWN is never refunded.
     */
    suspend fun settle(workspaceId: String, question: Questions.RouteRequest) {
        val settled = submit(command("settle_question", workspaceId, question.runId, question.runId)
            .put("scopeDigest", question.scopeDigest))
        check(settled.getBoolean("complete")) { "QUESTION_NOT_SETTLED" }
    }

    suspend fun registerPttQuery(workspaceId: String, scopeId: String, question: Questions.RouteRequest, change: String): String {
        val registration = JSONObject(change)
        check(registration.getString("runId") == question.runId) { "FOREIGN_PTT_QUERY_REGISTRATION" }
        return submit(command("register_ptt_query", workspaceId, scopeId, question.runId)
            .put("leaseGeneration", registration.getLong("leaseGeneration"))
            .put("serverSequence", registration.getLong("serverSequence"))
            .put("priorQueryDigest", registration.get("priorQueryDigest"))
            .put("queryDigest", registration.getString("queryDigest"))).toString()
    }

    fun requireVoiceScope(scope: JSONObject, ownerId: String, question: Questions.RouteRequest, lease: Long) {
        val now = System.currentTimeMillis()
        check(scope.getString("ownerId") == ownerId && scope.getString("scopeDigest") == question.scopeDigest &&
            scope.getBoolean("cloudAi") && !scope.getBoolean("deleted") && !scope.getBoolean("sync") &&
            !scope.getBoolean("share") && scope.getLong("leaseGeneration") == lease &&
            scope.getLong("epoch") > 0 && scope.getLong("sourceRevision") == 1L &&
            scope.getLong("serverSequence") > 0 && scope.getLong("observedAtMs") in (now - 30_000)..now &&
            sameSourceVersions(scope.getJSONArray("sourceVersions"), question.sourceVersions)) { "QUESTION_SCOPE_DENIED" }
    }

    private fun command(operation: String, workspaceId: String, scopeId: String, runId: String? = null) = JSONObject()
        .put("operation", operation)
        .put("workspaceId", workspaceId)
        .put("scopeId", scopeId)
        .put("runId", runId)

    fun hasTimeBefore(expiresAtMs: Long): Boolean = beforeExpiry(expiresAtMs)

    suspend fun submit(body: JSONObject): JSONObject {
        val operation = body.getString("operation")
        val mutating = operation !in setOf("snapshot", "completed_question_snapshot")
        if (mutating) mutations.incrementAndGet()
        try {
            val envelope = JSONObject(post("/v0/authority", body.toString()))
            if (envelope.has("error")) throw MemoedAuthorityException(envelope.getString("error"))
            return envelope.getJSONObject("result").apply {
                if (operation in setOf("register_scope", "snapshot", "completed_question_snapshot")) {
                    val now = System.currentTimeMillis()
                    val observed = getLong("observedAtMs")
                    check(AndroidVoiceAuthority.observedServerTimeIsFresh(observed, now)) { "QUESTION_SCOPE_DENIED" }
                    // Core's freshness check uses the device clock. A response already received cannot be in its future.
                    if (observed > now) put("observedAtMs", now)
                }
            }
        } finally {
            if (mutating) mutations.incrementAndGet()
        }
    }
}
