package co.twoweeks.memoed

import org.json.JSONObject

internal class AndroidVoiceQuestions(
    val online: () -> Boolean,
    val completedSnapshot: suspend (Questions.RestoreRequest) -> String? = { null },
    /** The on-device text model when it is ready to answer; a ready model keeps text questions on the device. */
    val textDevice: suspend () -> Questions.TextDevice? = { firebaseTextDevice() },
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
        /** The registered text_goal policies; a registration without them has no text route. */
        val textPolicies: Map<String, M103VoiceHost.Policy> = emptyMap(),
        val invoke: suspend (effect: String, resolveMedia: (String) -> ByteArray, authorize: suspend () -> Unit) -> String,
    ) {
        init {
            require(policies.keys == setOf("ptt_asr", "plan", "explain"))
            require(textPolicies.isEmpty() || textPolicies.keys == setOf("plan", "explain"))
        }
    }

    suspend fun route(request: Questions.RouteRequest): Questions.Route? {
        if (request.pttAudio == null) return textRoute(request)
        request.requireCurrentConsent()
        val connection = registration(request) ?: return null
        val run = connection.authority.openVoiceRun(connection.workspaceId, connection.ownerId,
            request, connection.policies.values.map { it.id }, request.requireCurrentConsent)
        return M103VoiceHost(connection.authority, connection.workspaceId, connection.requesterId,
            request, run, connection.policies).route(connection.configuration, connection.verify,
                connection.registrationDigest, connection.invoke)
    }

    /**
     * A text question prefers the device. When the on-device model is ready, no cloud route is opened and the
     * question runs on the device route. Otherwise a registered device with current Cloud AI consent opens a
     * server-bound PREFER_ON_DEVICE route; with the local model unavailable, Core selects its cloud subset.
     */
    private suspend fun textRoute(request: Questions.RouteRequest): Questions.Route? {
        val input = request.textInputSha256 ?: return null
        if (request.deviceTextReady) return null
        request.requireCurrentConsent()
        val connection = registration(request)?.takeIf { it.textPolicies.isNotEmpty() } ?: return null
        val run = connection.authority.openTextRun(connection.workspaceId, connection.ownerId, request, input,
            connection.textPolicies.values.map { it.id }, request.requireCurrentConsent)
        return M103VoiceHost(connection.authority, connection.workspaceId, connection.requesterId,
            request, run, connection.textPolicies).route(textConfiguration(), connection.verify,
                connection.registrationDigest, connection.invoke)
    }

    companion object {
        const val TEXT_TRANSPORT = "android-text-firebase-v1"

        /**
         * PREFER_ON_DEVICE for a text question whose on-device model is not ready. The local route stays
         * allowed but unready, so Core narrows the request to its server-admitted cloud subset (one cloud
         * attempt per step within the two-attempt hybrid bound) and never dispatches unmeasured local work.
         */
        fun textConfiguration() = JSONObject("""{
          "host":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
            "localApi":true,"localReady":false,"secureContext":true,"userActivation":false,
            "noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
          "mode":"prefer_on_device","localAllowed":true,"transportId":"$TEXT_TRANSPORT",
          "modelProfile":{"id":"$TEXT_TRANSPORT","cloudModel":"gemini-3.5-flash-lite","localModel":null,
            "configDigest":"$TEXT_TRANSPORT","evidenceId":"$TEXT_TRANSPORT",
            "inputTokenLimit":4096,"outputTokenLimit":1024,"modalities":["text"],"features":[],
            "thinkingLevel":"MINIMAL","languages":["en","ko"]},
          "bounds":[{"mode":"prefer_on_device","maximum":2,"cloudMaximum":1,"evidenceId":"$TEXT_TRANSPORT",
            "configDigest":"$TEXT_TRANSPORT"}]
        }""")
    }
}
