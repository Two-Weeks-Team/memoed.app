package co.twoweeks.memoed

import android.content.Context
import dev.memoed.core.firebaseWireDigest
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.KeyStore
import java.util.Base64

internal object AndroidVoiceProvisioning {
    // Keeps its name for existing installs; the file holds schemaVersion 1 (voice) or 2 (voice and text).
    // Limit: replacing a version 1 file with version 2 changes the registration digest, so saved voice Cloud AI answers stop restoring.
    const val REGISTRATION_FILE = "memoed-voice-registration-v1.json"
    private val id = Regex("[A-Za-z0-9._:-]{1,128}")
    private val tasks = setOf("ptt_asr", "plan", "explain")
    private val textTasks = setOf("plan", "explain")
    private val captureTasks = setOf("capture_asr", "vision")
    private val baseFields = setOf("schemaVersion", "authorityOrigin", "firebaseAppId", "ownerId", "workspaceId",
        "requesterId", "sessionId", "policies")

    data class Binding(
        val origin: URI,
        val firebaseAppId: String,
        val ownerId: String,
        val workspaceId: String,
        val requesterId: String,
        val sessionId: String,
        val policies: Map<String, M103VoiceHost.Policy>,
        /** Schema version 2 adds the text_goal policies for typed questions; version 1 registers voice only. */
        val textPolicies: Map<String, M103VoiceHost.Policy> = emptyMap(),
        val capturePolicies: Map<String, M103VoiceHost.Policy> = emptyMap(),
    ) {
        val keyAlias get() = "memoed.voice.requester.$sessionId"
    }

    class Session(
        val credentials: suspend () -> AndroidVoiceAuthority.Credentials,
        val invoke: suspend (String, (String) -> ByteArray, suspend () -> Unit) -> String,
    )

    fun readRegistration(context: Context): Binding? = readRegistration(File(context.noBackupFilesDir, REGISTRATION_FILE))

    /**
     * Reads a registration file. The product file ([REGISTRATION_FILE]) always names an HTTPS authority; only the
     * debug harness's separate local-authority file may name the loopback origin ([allowLoopbackOrigin]).
     */
    fun readRegistration(file: File, allowLoopbackOrigin: Boolean = false): Binding? = runCatching {
        if (!file.isFile || file.length() !in 1..8_192) return null
        val config = JSONObject(file.readText(Charsets.UTF_8))
        val version = config.getInt("schemaVersion")
        check(version in 1..3 && config.keys().asSequence().toSet() == when (version) {
            1 -> baseFields
            2 -> baseFields + "textPolicies"
            else -> baseFields + setOf("textPolicies", "capturePolicies")
        })
        val origin = URI(config.getString("authorityOrigin")).also {
            check(AndroidVoiceAuthority.isHttpsOrigin(it) || allowLoopbackOrigin && MemoedServer.isLoopbackHttp(it))
        }
        val firebaseAppId = config.getString("firebaseAppId").also { check(it.matches(Regex("1:[0-9]+:android:[0-9a-fA-F]+"))) }
        fun policies(field: String, expected: Set<String>): Map<String, M103VoiceHost.Policy> {
            val policies = config.getJSONObject(field)
            check(policies.keys().asSequence().toSet() == expected)
            return expected.associateWith { task ->
                val policy = policies.getJSONObject(task)
                check(policy.keys().asSequence().toSet() == setOf("id", "digest"))
                M103VoiceHost.Policy(policy.getString("id").also { check(id.matches(it)) },
                    policy.getString("digest").also { check(it.matches(Regex("[0-9a-f]{64}"))) })
            }
        }
        val bindings = policies("policies", tasks)
        val text = if (version >= 2) policies("textPolicies", textTasks) else emptyMap()
        val capture = if (version == 3) policies("capturePolicies", captureTasks) else emptyMap()
        val all = bindings.values + text.values + capture.values
        check(all.map { it.id }.toSet().size == all.size)
        fun identifier(field: String) = config.getString(field).also { check(id.matches(it)) }
        Binding(origin, firebaseAppId, identifier("ownerId"), identifier("workspaceId"), identifier("requesterId"),
            identifier("sessionId"), bindings, text, capture)
    }.getOrNull()

    fun connection(
        context: Context,
        online: () -> Boolean,
        openSession: (Binding) -> Session? = ::firebaseSession,
    ): AndroidVoiceQuestions = AndroidVoiceQuestions(online, completedSnapshot = snapshot@{ request ->
        val binding = readRegistration(context)?.takeIf { it.ownerId == request.ownerId } ?: return@snapshot null
        val key = requesterKey(binding) ?: return@snapshot null
        if (registrationDigest(binding, key) != request.registrationDigest) return@snapshot null
        val session = openSession(binding) ?: return@snapshot null
        val transport = authority(context, binding, key, session, request.requireCurrentConsent)
        M103QuestionAuthority(beforeExpiry = transport::beforeExpiry, post = transport::post)
            .completedSnapshot(binding.workspaceId, request)
            .takeIf { registrationIsCurrent(context, binding, key) }
    }) { request ->
        val binding = readRegistration(context) ?: return@AndroidVoiceQuestions null
        val capture = request.captureMedia != null
        val text = request.pttAudio == null && !capture
        if (text && (binding.textPolicies.isEmpty() || request.textInputSha256 == null || request.sourceVersions.isEmpty())) {
            return@AndroidVoiceQuestions null
        }
        val key = requesterKey(binding) ?: return@AndroidVoiceQuestions null
        val session = openSession(binding) ?: return@AndroidVoiceQuestions null
        val transport = authority(context, binding, key, session, request.requireCurrentConsent)
        suspend fun verify(operation: String, extra: JSONObject, effectId: String? = null) {
            val command = extra.put("operation", operation).put("workspaceId", binding.workspaceId)
                .put("scopeId", request.runId).put("runId", request.runId).put("scopeDigest", request.scopeDigest)
            val response = JSONObject(transport.post(AndroidVoiceAuthority.VERIFICATION_PATH, command.toString())).getJSONObject("result")
            check(response.getBoolean("verified") && response.getString("runId") == request.runId &&
                response.getString("scopeDigest") == request.scopeDigest && response.opt("effectId") == effectId)
        }
        val opening = JSONObject().put("deadlineMs", request.deadlineMs)
        // The grant binds this input digest; every signed receipt for the run repeats it.
        val inputSha256 = when {
            capture -> firebaseWireDigest(JSONObject(requireNotNull(request.captureMedia)))
            text -> requireNotNull(request.textInputSha256)
            else -> firebaseWireDigest(JSONObject(requireNotNull(request.pttAudio)))
        }
        // Older registrations already own the enrolled signing key. A fresh explicit
        // Capture scope still pins these distinct policies against the server catalog.
        val registeredCapture = binding.capturePolicies.ifEmpty { AndroidEnrollment.CAPTURE_POLICIES }
        val capturePolicies = if (capture) AndroidCaptureInputs.tasks(JSONObject(requireNotNull(request.captureMedia)))
            .associateWith { registeredCapture.getValue(it) } else emptyMap()
        if (capture) {
            opening.put("media", JSONObject(requireNotNull(request.captureMedia)))
                .put("policyIds", JSONArray(capturePolicies.values.map { it.id }))
        } else if (text) {
            opening.put("textInputSha256", inputSha256)
                .put("sourceVersions", JSONArray(request.sourceVersions.map(::JSONObject)))
                .put("policyIds", JSONArray(binding.textPolicies.values.map { it.id }))
        } else {
            opening.put("pttAudioSha256", inputSha256)
                .put("policyIds", JSONArray(binding.policies.values.map { it.id }))
        }
        if (!capture || request.restoreSpec == null) {
            verify(if (capture) "capture_scope_ready" else "question_scope_ready", opening)
        }
        AndroidVoiceQuestions.Registration(M103QuestionAuthority(beforeExpiry = transport::beforeExpiry, post = transport::post), binding.ownerId, binding.workspaceId,
            binding.requesterId, binding.policies, configuration(),
            verify = { operation, raw, outcome ->
                val effect = JSONObject(raw)
                val effectId = effect.getString("id")
                val measurement = operation == "claim_measurement"
                val kind = if (measurement) "measure_input" else "invoke_sdk"
                check(effect.getString("kind") == kind) { "QUESTION_RECEIPT_KIND" }
                val effectSha256 = firebaseWireDigest(effect)
                // The server confirms the step only with a receipt signed by the enrolled key (android-receipt.mjs).
                val receipt = AndroidQuestionReceipt.sign(AndroidQuestionReceipt.Fields(
                    ownerId = binding.ownerId, workspaceId = binding.workspaceId, requesterSessionId = binding.sessionId,
                    generation = checkNotNull(transport.generation) { "QUESTION_RECEIPT_GENERATION" },
                    runId = request.runId, scopeDigest = request.scopeDigest, effectId = effectId,
                    effectSha256 = effectSha256, kind = kind, inputSha256 = inputSha256,
                    // The server accepts ±30 s around its own clock; the bound from this session's challenges
                    // follows the server clock even when the device clock is off.
                    outcome = JSONObject(outcome).getString("type"),
                    observedAtMs = checkNotNull(transport.serverTimeMs()) { "QUESTION_RECEIPT_CLOCK" },
                    sourceAware = text && binding.textPolicies["plan"] == AndroidEnrollment.HYBRID_TEXT_PLAN_POLICY,
                    inferenceSource = if (!measurement && text &&
                        binding.textPolicies["plan"] == AndroidEnrollment.HYBRID_TEXT_PLAN_POLICY)
                        JSONObject(outcome).getString("provenance") else null,
                ), key.privateKey)
                val extra = JSONObject().put("effectId", effectId).put("effectSha256", effectSha256)
                    .put("receiptSha256", AndroidQuestionReceipt.sha256Hex(receipt)).put("deviceReceipt", receipt)
                verify(if (measurement) "question_verify_measurement" else "question_verify_invocation", extra, effectId)
            }, registrationDigest = registrationDigest(binding, key), textPolicies = binding.textPolicies,
            capturePolicies = capturePolicies, invoke = session.invoke)
    }

    private fun requesterKeyStore() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    private fun requesterKey(binding: Binding): KeyStore.PrivateKeyEntry? =
        requesterKeyStore().getEntry(binding.keyAlias, null) as? KeyStore.PrivateKeyEntry

    private fun registrationIsCurrent(context: Context, binding: Binding, originalKey: KeyStore.PrivateKeyEntry): Boolean =
        readRegistration(context) == binding &&
            requesterKeyStore().getCertificate(binding.keyAlias)?.publicKey?.encoded
                ?.contentEquals(originalKey.certificate.publicKey.encoded) == true

    private fun registrationDigest(binding: Binding, key: KeyStore.PrivateKeyEntry): String {
        fun policies(tasks: Map<String, M103VoiceHost.Policy>) = JSONObject().apply {
            tasks.forEach { (task, policy) -> put(task, JSONObject().put("id", policy.id).put("digest", policy.digest)) }
        }
        val publicKey = Base64.getUrlEncoder().withoutPadding().encodeToString(key.certificate.publicKey.encoded)
        val registration = JSONObject()
            .put("authorityOrigin", binding.origin.toString()).put("firebaseAppId", binding.firebaseAppId)
            .put("ownerId", binding.ownerId).put("workspaceId", binding.workspaceId)
            .put("requesterId", binding.requesterId).put("sessionId", binding.sessionId)
            .put("policies", policies(binding.policies)).put("requesterPublicKey", publicKey)
        // A voice-only registration keeps its original digest, so saved voice answers still restore.
        if (binding.textPolicies.isNotEmpty()) registration.put("textPolicies", policies(binding.textPolicies))
        return firebaseWireDigest(registration)
    }

    private fun authority(context: Context, binding: Binding, key: KeyStore.PrivateKeyEntry, session: Session,
        consent: suspend () -> Unit): AndroidVoiceAuthority =
        AndroidVoiceAuthority(binding.ownerId, binding.workspaceId, binding.sessionId, key.certificate.publicKey, key.privateKey,
            requireRegistration = { check(registrationIsCurrent(context, binding, key)) { "QUESTION_REGISTRATION_CHANGED" } },
            consent = consent, tokens = session.credentials,
            timing = { operation, phase, elapsedMs ->
                if (android.util.Log.isLoggable("MemoedQuestionTiming", android.util.Log.DEBUG)) {
                    android.util.Log.d("MemoedQuestionTiming", "operation=$operation phase=$phase elapsedMs=$elapsedMs")
                }
            }, send = AndroidVoiceAuthority.https(binding.origin))

    private fun firebaseSession(binding: Binding): Session? {
        val firebase = FirebaseVoiceSession.open(binding.firebaseAppId, binding.ownerId) ?: return null
        return Session(credentials = {
            val tokens = firebase.tokens()
            AndroidVoiceAuthority.Credentials(tokens.idToken, tokens.appCheckToken)
        }) { effect, media, authorize ->
            val port = firebase.sdk(media)
            val kind = JSONObject(effect).getString("kind")
            val started = android.os.SystemClock.elapsedRealtime()
            try {
                if (kind == "measure_input") port.measure(effect, authorize)
                else port.invoke(effect, authorizeDispatch = authorize)
            } finally {
                if (android.util.Log.isLoggable("MemoedQuestionTiming", android.util.Log.DEBUG)) {
                    android.util.Log.d("MemoedQuestionTiming",
                        "operation=$kind phase=sdk elapsedMs=${android.os.SystemClock.elapsedRealtime() - started}")
                }
            }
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
