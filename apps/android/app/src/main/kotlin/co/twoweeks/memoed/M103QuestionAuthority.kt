package co.twoweeks.memoed

import example.memoed.MemoedAuthorityException
import org.json.JSONObject

internal class M103QuestionAuthority(
    private val post: suspend (path: String, body: String) -> String,
) {
    suspend fun snapshot(workspaceId: String, scopeId: String, question: Questions.RouteRequest): String =
        submit(command("snapshot", workspaceId, scopeId, question.runId))

    suspend fun registerPttQuery(workspaceId: String, scopeId: String, question: Questions.RouteRequest, change: String): String {
        val registration = JSONObject(change)
        check(registration.getString("runId") == question.runId) { "FOREIGN_PTT_QUERY_REGISTRATION" }
        return submit(command("register_ptt_query", workspaceId, scopeId, question.runId)
            .put("leaseGeneration", registration.getLong("leaseGeneration"))
            .put("serverSequence", registration.getLong("serverSequence"))
            .put("priorQueryDigest", registration.get("priorQueryDigest"))
            .put("queryDigest", registration.getString("queryDigest")))
    }

    private fun command(operation: String, workspaceId: String, scopeId: String, runId: String) = JSONObject()
        .put("operation", operation)
        .put("workspaceId", workspaceId)
        .put("scopeId", scopeId)
        .put("runId", runId)

    private suspend fun submit(body: JSONObject): String {
        val envelope = JSONObject(post("/v0/authority", body.toString()))
        if (envelope.has("error")) throw MemoedAuthorityException(envelope.getString("error"))
        return envelope.getJSONObject("result").toString()
    }
}
