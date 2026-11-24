package co.twoweeks.memoed

import org.json.JSONObject

internal class AndroidVoiceQuestions(
    val online: () -> Boolean,
    val completedSnapshot: suspend (Questions.RestoreRequest) -> String? = { null },
    private val registration: suspend (Questions.RouteRequest) -> Registration?,
) {
    class Registration(
        val authority: M103QuestionAuthority,
        val ownerId: String,
        val workspaceId: String,
        val requesterId: String,
        val policies: Map<String, M103VoiceHost.Policy>,
        val configuration: JSONObject,
        val verify: suspend (operation: String, effect: String, outcome: String) -> Unit,
        val registrationDigest: String? = null,
        val invoke: suspend (effect: String, resolveMedia: (String) -> ByteArray, authorize: suspend () -> Unit) -> String,
    ) {
        init {
            require(policies.keys == setOf("ptt_asr", "plan", "explain"))
        }
    }

    suspend fun route(request: Questions.RouteRequest): Questions.Route? {
        if (request.pttAudio == null) return null
        request.requireCurrentConsent()
        val connection = registration(request) ?: return null
        val run = connection.authority.openVoiceRun(connection.workspaceId, connection.ownerId,
            request, connection.policies.values.map { it.id }, request.requireCurrentConsent)
        return M103VoiceHost(connection.authority, connection.workspaceId, connection.requesterId,
            request, run, connection.policies).route(connection.configuration, connection.verify,
                connection.registrationDigest, connection.invoke)
    }
}
