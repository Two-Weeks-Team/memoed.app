package co.twoweeks.memoed

import android.content.Context
import dev.memoed.core.firebaseWireDigest
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.KeyStore

internal object AndroidVoiceProvisioning {
    const val REGISTRATION_FILE = "memoed-voice-registration-v1.json"
    private val id = Regex("[A-Za-z0-9._:-]{1,128}")
    private val tasks = setOf("ptt_asr", "plan", "explain")

    data class Binding(
        val origin: URI,
        val firebaseAppId: String,
        val ownerId: String,
        val workspaceId: String,
        val requesterId: String,
        val sessionId: String,
        val policies: Map<String, M103VoiceHost.Policy>,
    ) {
        val keyAlias get() = "memoed.voice.requester.$sessionId"
    }

    class Session(
        val credentials: suspend () -> AndroidVoiceAuthority.Credentials,
        val invoke: suspend (String, (String) -> ByteArray, suspend () -> Unit) -> String,
    )

    fun readRegistration(context: Context): Binding? = runCatching {
        val file = File(context.noBackupFilesDir, REGISTRATION_FILE)
        if (!file.isFile || file.length() !in 1..8_192) return null
        val config = JSONObject(file.readText(Charsets.UTF_8))
        check(config.keys().asSequence().toSet() == setOf("schemaVersion", "authorityOrigin", "firebaseAppId",
            "ownerId", "workspaceId", "requesterId", "sessionId", "policies") && config.getInt("schemaVersion") == 1)
        val origin = URI(config.getString("authorityOrigin")).also { check(AndroidVoiceAuthority.isHttpsOrigin(it)) }
        val firebaseAppId = config.getString("firebaseAppId").also { check(it.matches(Regex("1:[0-9]+:android:[0-9a-fA-F]+"))) }
        val policies = config.getJSONObject("policies")
        check(policies.keys().asSequence().toSet() == tasks)
        val bindings = tasks.associateWith { task ->
            val policy = policies.getJSONObject(task)
            check(policy.keys().asSequence().toSet() == setOf("id", "digest"))
            M103VoiceHost.Policy(policy.getString("id").also { check(id.matches(it)) },
                policy.getString("digest").also { check(it.matches(Regex("[0-9a-f]{64}"))) })
        }
        check(bindings.values.map { it.id }.toSet().size == tasks.size)
        fun identifier(field: String) = config.getString(field).also { check(id.matches(it)) }
        Binding(origin, firebaseAppId, identifier("ownerId"), identifier("workspaceId"), identifier("requesterId"),
            identifier("sessionId"), bindings)
    }.getOrNull()

    fun connection(
        context: Context,
        online: () -> Boolean,
        openSession: (Binding) -> Session? = ::firebaseSession,
    ): AndroidVoiceQuestions = AndroidVoiceQuestions(online, completedSnapshot = snapshot@{ request ->
        val binding = readRegistration(context)?.takeIf { it.ownerId == request.ownerId } ?: return@snapshot null
        val session = openSession(binding) ?: return@snapshot null
        val transport = authority(context, binding, session, request.requireCurrentConsent) ?: return@snapshot null
        M103QuestionAuthority(beforeExpiry = transport::beforeExpiry, post = transport::post).completedSnapshot(binding.workspaceId, request)
    }) { request ->
        val binding = readRegistration(context) ?: return@AndroidVoiceQuestions null
        val session = openSession(binding) ?: return@AndroidVoiceQuestions null
        val transport = authority(context, binding, session, request.requireCurrentConsent) ?: return@AndroidVoiceQuestions null
        suspend fun verify(operation: String, extra: JSONObject, effectId: String? = null) {
            val command = extra.put("operation", operation).put("workspaceId", binding.workspaceId)
                .put("scopeId", request.runId).put("runId", request.runId).put("scopeDigest", request.scopeDigest)
            val response = JSONObject(transport.post(AndroidVoiceAuthority.VERIFICATION_PATH, command.toString())).getJSONObject("result")
            check(response.getBoolean("verified") && response.getString("runId") == request.runId &&
                response.getString("scopeDigest") == request.scopeDigest && response.opt("effectId") == effectId)
        }
        verify("question_scope_ready", JSONObject().put("deadlineMs", request.deadlineMs)
            .put("pttAudioSha256", firebaseWireDigest(JSONObject(requireNotNull(request.pttAudio))))
            .put("policyIds", JSONArray(binding.policies.values.map { it.id })))
        AndroidVoiceQuestions.Registration(M103QuestionAuthority(beforeExpiry = transport::beforeExpiry, post = transport::post), binding.ownerId, binding.workspaceId,
            binding.requesterId, binding.policies, configuration(),
            verify = { operation, raw, outcome ->
                val effect = JSONObject(raw)
                val effectId = effect.getString("id")
                val measurement = operation == "claim_measurement"
                val extra = JSONObject().put("effectId", effectId).put("effectSha256", firebaseWireDigest(effect))
                    .put("receiptSha256", firebaseWireDigest(JSONObject(outcome)))
                verify(if (measurement) "question_verify_measurement" else "question_verify_invocation", extra, effectId)
            }, invoke = session.invoke)
    }

    private fun authority(context: Context, binding: Binding, session: Session, consent: suspend () -> Unit): AndroidVoiceAuthority? {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val entry = keyStore.getEntry(binding.keyAlias, null) as? KeyStore.PrivateKeyEntry ?: return null
        return AndroidVoiceAuthority(binding.ownerId, binding.workspaceId, binding.sessionId, entry.certificate.publicKey, entry.privateKey,
            requireRegistration = { check(readRegistration(context) == binding) { "QUESTION_REGISTRATION_CHANGED" } },
            consent = consent, tokens = session.credentials, send = AndroidVoiceAuthority.https(binding.origin))
    }

    private fun firebaseSession(binding: Binding): Session? {
        val firebase = FirebaseVoiceSession.open(binding.firebaseAppId, binding.ownerId) ?: return null
        return Session(credentials = {
            val tokens = firebase.tokens()
            AndroidVoiceAuthority.Credentials(tokens.idToken, tokens.appCheckToken)
        }) { effect, media, authorize ->
            val port = firebase.sdk(media)
            if (JSONObject(effect).getString("kind") == "measure_input") port.measure(effect, authorize)
            else port.invoke(effect, authorizeDispatch = authorize)
        }
    }

    private fun configuration() = JSONObject("""{
      "host":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
        "localApi":false,"localReady":false,"secureContext":true,"userActivation":false,
        "noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
      "mode":"only_in_cloud","localAllowed":false,"transportId":"android-voice-firebase-v1",
      "modelProfile":{"id":"android-voice-firebase-v1","cloudModel":"gemini-3.5-flash-lite","localModel":null,
        "configDigest":"android-voice-firebase-v1","evidenceId":"android-voice-firebase-v1",
        "inputTokenLimit":4096,"outputTokenLimit":1024,"modalities":["text","audio"],"features":[],
        "thinkingLevel":"MINIMAL","languages":["en","ko"]},
      "bounds":[{"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"android-voice-firebase-v1",
        "configDigest":"android-voice-firebase-v1"}]
    }""")
}
