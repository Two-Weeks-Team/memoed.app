package co.twoweeks.memoed

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.spec.ECGenParameterSpec
import java.util.Base64

/**
 * Key Attestation enrollment of this device as an `android_requester` (D-10, server `android-attestation.mjs`).
 *
 * 1. `issue_android_enrollment_challenge` (owner route, ID token + App Check) returns a 32-byte challenge.
 * 2. Android Keystore generates an EC P-256 signing key under `memoed.voice.requester.<sessionId>` with that
 *    challenge as its attestation challenge.
 * 3. `register_android_device` sends the attestation chain (leaf first, unpadded base64url DER joined by `.`) and
 *    the key's SPKI. The server verifies the chain to a Google root and records the session (generation 1).
 * 4. The registration file (`AndroidVoiceProvisioning.REGISTRATION_FILE`, schema version 2) is written for
 *    [AndroidVoiceProvisioning.readRegistration].
 *
 * A key is created only for a fresh session and removed again if any later step fails. An existing registration
 * is replaced only when the caller asks to; replacing changes the registration digest, so earlier saved Cloud AI
 * answers stop restoring.
 */
internal class AndroidEnrollment(
    private val context: Context,
    private val server: MemoedServer,
    private val accounts: ServerAccounts,
    private val keyStore: () -> KeyStore = { KeyStore.getInstance(KEYSTORE).apply { load(null) } },
) {
    data class Request(
        val workspaceId: String,
        val sessionId: String,
        val firebaseAppId: String,
        val authorityOrigin: URI = PRODUCTION_ORIGIN,
        val policies: Map<String, M103VoiceHost.Policy> = VOICE_POLICIES,
        val textPolicies: Map<String, M103VoiceHost.Policy> = TEXT_POLICIES,
        val replaceExisting: Boolean = false,
    ) {
        init {
            require(ID.matches(workspaceId) && ID.matches(sessionId)) { "ENROLLMENT_ID" }
            require(firebaseAppId.matches(Regex("1:[0-9]+:android:[0-9a-fA-F]+")) && firebaseAppId.length <= 128) { "ENROLLMENT_APP_ID" }
            require(AndroidVoiceAuthority.isHttpsOrigin(authorityOrigin)) { "ENROLLMENT_ORIGIN" }
            require(policies.keys == setOf("ptt_asr", "plan", "explain") && textPolicies.keys == setOf("plan", "explain")) {
                "ENROLLMENT_POLICIES"
            }
        }
    }

    data class Result(
        val binding: AndroidVoiceProvisioning.Binding,
        val generation: Long,
        val chainLength: Int,
        val publicKeySha256: String,
    )

    suspend fun enroll(request: Request): Result {
        val file = File(context.noBackupFilesDir, AndroidVoiceProvisioning.REGISTRATION_FILE)
        check(request.replaceExisting || !file.exists()) { "ENROLLMENT_REGISTRATION_EXISTS" }
        val alias = "memoed.voice.requester.${request.sessionId}"
        val store = keyStore()
        check(!store.containsAlias(alias)) { "ENROLLMENT_SESSION_KEY_EXISTS" }

        val account = accounts.current()
        check(ID.matches(account.uid)) { "ENROLLMENT_OWNER" }
        val issued = server.post(MemoedServer.AUTHORITY_PATH, JSONObject()
            .put("operation", "issue_android_enrollment_challenge")
            .put("workspaceId", request.workspaceId).put("sessionId", request.sessionId), account.credentials)
        check(issued.keys().asSequence().toSet() == setOf("challenge", "expiresAtMs")) { "ENROLLMENT_CHALLENGE_SHAPE" }
        val challengeText = issued.getString("challenge")
        check(challengeText.matches(Regex("[A-Za-z0-9_-]{43}"))) { "ENROLLMENT_CHALLENGE" }
        val challenge = Base64.getUrlDecoder().decode(challengeText)
        check(challenge.size == 32 && encode(challenge) == challengeText && issued.getLong("expiresAtMs") > 0) {
            "ENROLLMENT_CHALLENGE"
        }

        KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).apply {
            initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setAttestationChallenge(challenge)
                .build())
            generateKeyPair()
        }
        try {
            val chain = checkNotNull(store.getCertificateChain(alias)) { "ENROLLMENT_CHAIN_MISSING" }
            check(chain.size in 2..10) { "ENROLLMENT_CHAIN_LENGTH" }
            val proof = chain.joinToString(".") { encode(it.encoded) }
            check(proof.length <= 24_576) { "ENROLLMENT_CHAIN_SIZE" }
            val spki = chain[0].publicKey.encoded
            val publicKey = encode(spki)
            val selection = JSONObject()
                .put("workspaceId", request.workspaceId).put("sessionId", request.sessionId)
                .put("firebaseAppId", request.firebaseAppId).put("publicKey", publicKey).put("enrollmentProof", proof)
            val registered = server.post(MemoedServer.AUTHORITY_PATH,
                JSONObject().put("operation", "register_android_device").put("selection", selection), accounts.current().credentials)
            check(registered.keys().asSequence().toSet() ==
                setOf("workspaceId", "sessionId", "firebaseAppId", "requesterId", "generation")) { "ENROLLMENT_RESULT_SHAPE" }
            check(registered.getString("workspaceId") == request.workspaceId &&
                registered.getString("sessionId") == request.sessionId &&
                registered.getString("firebaseAppId") == request.firebaseAppId) { "ENROLLMENT_RESULT_BINDING" }
            val requesterId = registered.getString("requesterId").also { check(ID.matches(it)) { "ENROLLMENT_REQUESTER" } }
            val generation = registered.getLong("generation").also { check(it >= 1) { "ENROLLMENT_GENERATION" } }

            val expected = AndroidVoiceProvisioning.Binding(request.authorityOrigin, request.firebaseAppId, account.uid,
                request.workspaceId, requesterId, request.sessionId, request.policies, request.textPolicies)
            writeRegistration(file, expected)
            val written = AndroidVoiceProvisioning.readRegistration(context)
            check(written == expected) { "ENROLLMENT_REGISTRATION_UNREADABLE" }
            return Result(expected, generation, chain.size, MemoedServer.sha256Hex(spki))
        } catch (error: Throwable) {
            // The server may already hold the session; a new enrollment uses a new session ID.
            runCatching { store.deleteEntry(alias) }
            throw error
        }
    }

    private fun writeRegistration(file: File, binding: AndroidVoiceProvisioning.Binding) {
        fun policies(values: Map<String, M103VoiceHost.Policy>) = JSONObject().apply {
            values.forEach { (task, policy) -> put(task, JSONObject().put("id", policy.id).put("digest", policy.digest)) }
        }
        val json = JSONObject()
            .put("schemaVersion", 2)
            .put("authorityOrigin", binding.origin.toString())
            .put("firebaseAppId", binding.firebaseAppId)
            .put("ownerId", binding.ownerId)
            .put("workspaceId", binding.workspaceId)
            .put("requesterId", binding.requesterId)
            .put("sessionId", binding.sessionId)
            .put("policies", policies(binding.policies))
            .put("textPolicies", policies(binding.textPolicies))
            .toString()
        val bytes = json.encodeToByteArray()
        check(bytes.size <= 8_192) { "ENROLLMENT_REGISTRATION_SIZE" }
        val temporary = File(file.parentFile, file.name + ".tmp")
        temporary.outputStream().use { stream ->
            stream.write(bytes)
            stream.fd.sync()
        }
        check(temporary.renameTo(file)) { "ENROLLMENT_REGISTRATION_WRITE" }
    }

    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private val ID = Regex("[A-Za-z0-9._:-]{1,128}")
        val PRODUCTION_ORIGIN: URI = URI("https://api.memoed.app")

        // The server policy catalog (deploy/server/config/policies.example.json); the digests are the shared
        // identifiers the catalog and the registration must agree on.
        val VOICE_POLICIES = mapOf(
            "ptt_asr" to M103VoiceHost.Policy("asr-policy", "1".repeat(64)),
            "plan" to M103VoiceHost.Policy("plan-policy", "2".repeat(64)),
            "explain" to M103VoiceHost.Policy("explain-policy", "3".repeat(64)),
        )
        val TEXT_POLICIES = mapOf(
            "plan" to M103VoiceHost.Policy("text-plan-policy", "4".repeat(64)),
            "explain" to M103VoiceHost.Policy("text-explain-policy", "5".repeat(64)),
        )

        private fun encode(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }
}
