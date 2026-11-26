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
        val capturePolicies: Map<String, M103VoiceHost.Policy> = emptyMap(),
        val invoke: suspend (effect: String, resolveMedia: (String) -> ByteArray, authorize: suspend () -> Unit) -> String,
    ) {
        init {
            require(policies.keys == setOf("ptt_asr", "plan", "explain"))
            require(textPolicies.isEmpty() || textPolicies.keys == setOf("plan", "explain"))
            require(capturePolicies.isEmpty() || (capturePolicies.keys.size in 1..2 &&
                capturePolicies.keys.all { it in setOf("capture_asr", "vision") }))
        }
    }

    suspend fun route(request: Questions.RouteRequest): Questions.Route? {
        if (request.captureMedia != null) {
            request.requireCurrentConsent()
            val connection = registration(request)?.takeIf { it.capturePolicies.isNotEmpty() } ?: return null
            val tasks = AndroidCaptureInputs.tasks(JSONObject(request.captureMedia))
            check(connection.capturePolicies.keys == tasks) { "CAPTURE_POLICY_SCOPE" }
            val run = connection.authority.openCaptureRun(connection.workspaceId, connection.ownerId,
                request, connection.capturePolicies.values.map { it.id })
            return M103VoiceHost(connection.authority, connection.workspaceId, connection.requesterId,
                request, run, connection.capturePolicies).route(captureConfiguration(), connection.verify,
                connection.registrationDigest, connection.invoke)
        }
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
     * The app chooses a text question's route from the on-device model's readiness when the question starts; the
     * SDK does not fall back between them. A ready model keeps the question on the device route and no server scope
     * is opened. Otherwise a registered device with current Cloud AI consent and at least one verified original
     * opens a server-bound route configured as PREFER_ON_DEVICE with the local model unready, so Core selects its
     * ONLY_IN_CLOUD subset. The grant names exactly those originals, and Core reads and cites only them.
     */
    private suspend fun textRoute(request: Questions.RouteRequest): Questions.Route? {
        val input = request.textInputSha256 ?: return null
        if (request.deviceTextReady || request.sourceVersions.isEmpty()) return null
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

        fun captureConfiguration() = JSONObject("""{
          "host":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
            "localApi":false,"localReady":false,"secureContext":true,"userActivation":false,
            "noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
          "mode":"only_in_cloud","localAllowed":false,"transportId":"android-capture-firebase-v1",
          "modelProfile":{"id":"android-capture-firebase-v1","cloudModel":"gemini-3.5-flash-lite","localModel":null,
            "configDigest":"android-capture-firebase-v1","evidenceId":"android-capture-firebase-v1",
            "inputTokenLimit":4096,"outputTokenLimit":1024,"modalities":["text","audio","image"],"features":[],
            "thinkingLevel":"MINIMAL","languages":["en","ko"]},
          "bounds":[{"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"android-capture-firebase-v1",
            "configDigest":"android-capture-firebase-v1"}]
        }""")


        /**
         * PREFER_ON_DEVICE for a text question whose on-device model was not ready when it started. The local route
         * stays allowed but unready, so Core narrows the request to its server-admitted ONLY_IN_CLOUD subset (one
         * cloud attempt per step within the two-attempt hybrid bound) and never dispatches unmeasured local work.
         * The official SDK hybrid branch is not used.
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
