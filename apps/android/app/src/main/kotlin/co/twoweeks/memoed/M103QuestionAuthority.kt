package co.twoweeks.memoed

import org.json.JSONObject

internal class M103QuestionAuthority(
    private val post: suspend (path: String, body: String) -> String,
) {
    suspend fun snapshot(workspaceId: String, scopeId: String, question: Questions.RouteRequest): String {
        val body = JSONObject()
            .put("operation", "snapshot")
            .put("workspaceId", workspaceId)
            .put("scopeId", scopeId)
            .put("runId", question.runId)
        val envelope = JSONObject(post("/v0/authority", body.toString()))
        check(!envelope.has("error")) { "QUESTION_AUTHORITY_UNAVAILABLE" }
        return envelope.getJSONObject("result").toString()
    }
}
