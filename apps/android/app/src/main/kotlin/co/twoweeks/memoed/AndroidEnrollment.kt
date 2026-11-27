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
 * 4. The registration file (schema version 3) is written for [AndroidVoiceProvisioning.readRegistration]. Its
 *    `authorityOrigin` is the origin the enrollment actually talked to ([MemoedServerApi.origin]).
 *
 * [registrationFile] is the product file ([AndroidVoiceProvisioning.REGISTRATION_FILE]) unless the debug harness
 * enrolls against its local synthetic authority, which uses a file of its own; the product file only ever records an
 * HTTPS origin.
 *
 * A key is created only for a fresh session. If any later step fails, the registration file is put back as it was
 * (restored from a copy, or removed when this call created it) and then the new key is removed. An existing registration
 * is replaced only when the caller asks to; after a successful replacement the previous session's key is deleted.
 * Replacing changes the registration digest, so earlier saved Cloud AI answers stop restoring.
 */
internal class AndroidEnrollment(
    private val server: MemoedServerApi,
    private val accounts: ServerAccounts,
    private val registrationFile: File,
    private val keys: Keys = AndroidKeystoreKeys,
) {
    constructor(context: Context, server: MemoedServerApi, accounts: ServerAccounts) :
        this(server, accounts, File(context.noBackupFilesDir, AndroidVoiceProvisioning.REGISTRATION_FILE))

    /** The device keys enrollment uses; [AndroidKeystoreKeys] in the app. */
    interface Keys {
        fun contains(alias: String): Boolean

        /** Creates an attested EC P-256 signing key and returns its certificate chain (DER, leaf first). */
        fun generate(alias: String, challenge: ByteArray): List<ByteArray>

        /** The leaf certificate's SubjectPublicKeyInfo. */
        fun publicKey(alias: String): ByteArray

        fun delete(alias: String)
    }

    data class Request(
        val workspaceId: String,
        val sessionId: String,
        val firebaseAppId: String,
        val policies: Map<String, M103VoiceHost.Policy> = VOICE_POLICIES,
        val textPolicies: Map<String, M103VoiceHost.Policy> = TEXT_POLICIES,
        val replaceExisting: Boolean = false,
        val capturePolicies: Map<String, M103VoiceHost.Policy> = CAPTURE_POLICIES,
    ) {
        init {
            require(ID.matches(workspaceId) && ID.matches(sessionId)) { "ENROLLMENT_ID" }
            require(firebaseAppId.matches(Regex("1:[0-9]+:android:[0-9a-fA-F]+")) && firebaseAppId.length <= 128) { "ENROLLMENT_APP_ID" }
            require(policies.keys == setOf("ptt_asr", "plan", "explain") && textPolicies.keys == setOf("plan", "explain") &&
                capturePolicies.keys == setOf("capture_asr", "vision")) {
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

    private val productFile = registrationFile.name == AndroidVoiceProvisioning.REGISTRATION_FILE

    suspend fun enroll(request: Request): Result {
        val origin = server.origin
        check(AndroidVoiceAuthority.isHttpsOrigin(origin) || !productFile && MemoedServer.isLoopbackHttp(origin)) {
            "ENROLLMENT_ORIGIN"
        }
        val file = registrationFile
        check(request.replaceExisting || !file.exists()) { "ENROLLMENT_REGISTRATION_EXISTS" }
        val alias = "memoed.voice.requester.${request.sessionId}"
        check(!keys.contains(alias)) { "ENROLLMENT_SESSION_KEY_EXISTS" }
        val previousAlias = readRegistration(file)?.keyAlias
        val previousBytes = if (file.isFile) file.readBytes() else null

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

        val chain = keys.generate(alias, challenge)
        var registrationWritten = false
        try {
            check(chain.size in 2..10) { "ENROLLMENT_CHAIN_LENGTH" }
            val proof = chain.joinToString(".") { encode(it) }
            check(proof.length <= 24_576) { "ENROLLMENT_CHAIN_SIZE" }
            val spki = keys.publicKey(alias)
            val selection = JSONObject()
                .put("workspaceId", request.workspaceId).put("sessionId", request.sessionId)
                .put("firebaseAppId", request.firebaseAppId).put("publicKey", encode(spki)).put("enrollmentProof", proof)
            // A fresh token for the same account: the registration names the UID that requested the challenge.
            val registering = accounts.current()
            check(registering.uid == account.uid) { "ENROLLMENT_ACCOUNT_CHANGED" }
            val registered = server.post(MemoedServer.AUTHORITY_PATH,
                JSONObject().put("operation", "register_android_device").put("selection", selection), registering.credentials)
            check(registered.keys().asSequence().toSet() ==
                setOf("workspaceId", "sessionId", "firebaseAppId", "requesterId", "generation")) { "ENROLLMENT_RESULT_SHAPE" }
            check(registered.getString("workspaceId") == request.workspaceId &&
                registered.getString("sessionId") == request.sessionId &&
                registered.getString("firebaseAppId") == request.firebaseAppId) { "ENROLLMENT_RESULT_BINDING" }
            val requesterId = registered.getString("requesterId").also { check(ID.matches(it)) { "ENROLLMENT_REQUESTER" } }
            val generation = registered.getLong("generation").also { check(it >= 1) { "ENROLLMENT_GENERATION" } }

            val expected = AndroidVoiceProvisioning.Binding(origin, request.firebaseAppId, account.uid,
                request.workspaceId, requesterId, request.sessionId, request.policies, request.textPolicies, request.capturePolicies)
            registrationWritten = true
            writeRegistration(file, registrationBytes(expected))
            check(readRegistration(file) == expected) { "ENROLLMENT_REGISTRATION_UNREADABLE" }
            if (previousAlias != null && previousAlias != alias) runCatching { keys.delete(previousAlias) }
            return Result(expected, generation, chain.size, MemoedServer.sha256Hex(spki))
        } catch (error: Throwable) {
            // The file goes back first; the new key is deleted only once no registration file can name it. If the file
            // cannot be restored, the key it may now name is kept (the server may already hold the session; a new
            // enrollment uses a new session ID).
            val restored = !registrationWritten || runCatching {
                if (previousBytes != null) writeRegistration(file, previousBytes)
                else check(file.delete() || !file.exists()) { "ENROLLMENT_REGISTRATION_RESTORE" }
            }.onFailure(error::addSuppressed).isSuccess
            if (restored) runCatching { keys.delete(alias) }
            throw error
        }
    }

    private fun readRegistration(file: File) =
        AndroidVoiceProvisioning.readRegistration(file, allowLoopbackOrigin = !productFile)

    private fun registrationBytes(binding: AndroidVoiceProvisioning.Binding): ByteArray {
        fun policies(values: Map<String, M103VoiceHost.Policy>) = JSONObject().apply {
            values.forEach { (task, policy) -> put(task, JSONObject().put("id", policy.id).put("digest", policy.digest)) }
        }
        val json = JSONObject()
            .put("schemaVersion", 3)
            .put("authorityOrigin", binding.origin.toString())
            .put("firebaseAppId", binding.firebaseAppId)
            .put("ownerId", binding.ownerId)
            .put("workspaceId", binding.workspaceId)
            .put("requesterId", binding.requesterId)
            .put("sessionId", binding.sessionId)
            .put("policies", policies(binding.policies))
            .put("textPolicies", policies(binding.textPolicies))
            .put("capturePolicies", policies(binding.capturePolicies))
            .toString()
        return json.encodeToByteArray().also { check(it.size <= 8_192) { "ENROLLMENT_REGISTRATION_SIZE" } }
    }

    private fun writeRegistration(file: File, bytes: ByteArray) {
        val temporary = File(file.parentFile, file.name + ".tmp")
        temporary.outputStream().use { stream ->
            stream.write(bytes)
            stream.fd.sync()
        }
        check(temporary.renameTo(file)) { "ENROLLMENT_REGISTRATION_WRITE" }
    }

    /** Attested requester keys in Android Keystore. */
    object AndroidKeystoreKeys : Keys {
        private fun store() = KeyStore.getInstance(KEYSTORE).apply { load(null) }

        override fun contains(alias: String) = store().containsAlias(alias)

        override fun generate(alias: String, challenge: ByteArray): List<ByteArray> {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, KEYSTORE).apply {
                initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setAttestationChallenge(challenge)
                    .build())
                generateKeyPair()
            }
            return try {
                checkNotNull(store().getCertificateChain(alias)) { "ENROLLMENT_CHAIN_MISSING" }.map { it.encoded }
            } catch (error: Throwable) {
                runCatching { delete(alias) }
                throw error
            }
        }

        override fun publicKey(alias: String): ByteArray =
            checkNotNull(store().getCertificate(alias)) { "ENROLLMENT_CHAIN_MISSING" }.publicKey.encoded

        override fun delete(alias: String) = store().deleteEntry(alias)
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
        val HYBRID_TEXT_PLAN_POLICY = M103VoiceHost.Policy("android-text-hybrid-plan-v1",
            "2568786cc7b3c4e2cc66791d97f28ea4399a0c98545b2b9d8cfb2011b9a7e928")
        val TEXT_POLICIES = mapOf(
            "plan" to HYBRID_TEXT_PLAN_POLICY,
            "explain" to M103VoiceHost.Policy("text-explain-policy", "5".repeat(64)),
        )

        val CAPTURE_POLICIES = mapOf(
            "capture_asr" to M103VoiceHost.Policy("capture-asr-policy", "6".repeat(64)),
            "vision" to M103VoiceHost.Policy("capture-vision-policy", "7".repeat(64)),
        )

        private fun encode(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }
}
