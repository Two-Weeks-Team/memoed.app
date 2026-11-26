package co.twoweeks.memoed

import android.os.SystemClock
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.runInterruptible
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.util.Base64
import javax.net.ssl.HttpsURLConnection

internal class AndroidVoiceAuthority(
    private val owner: String,
    private val workspace: String,
    private val session: String,
    publicKey: PublicKey,
    private val privateKey: PrivateKey,
    private val requireRegistration: () -> Unit,
    private val consent: suspend () -> Unit,
    private val tokens: suspend () -> Credentials,
    private val clock: () -> Long = System::currentTimeMillis,
    private val elapsedClock: () -> Long = SystemClock::elapsedRealtime,
    private val timing: (operation: String, phase: String, elapsedMs: Long) -> Unit = { _, _, _ -> },
    private val send: suspend (path: String, body: String, credentials: Credentials, proof: String?) -> String,
) {
    data class Credentials(val idToken: String, val appCheck: String) {
        override fun toString() = "Credentials(idToken=<redacted>, appCheck=<redacted>)"
    }

    private data class ServerClockBound(val latestAtReceiptMs: Long, val receivedElapsedMs: Long)

    @Volatile private var serverClock: ServerClockBound? = null

    /** The session generation the server named in the latest device challenge; a signed receipt carries it. */
    @Volatile var generation: Long? = null
        private set

    private val keyId = sha(JSONObject.quote(encode(publicKey.encoded)))

    init {
        require(listOf(owner, workspace, session).all { it.matches(Regex("[A-Za-z0-9._:-]{1,128}")) })
        require(publicKey.algorithm == "EC" && privateKey.algorithm == "EC")
    }

    suspend fun post(path: String, body: String): String {
        val command = JSONObject(body)
        val operation = command.getString("operation")
        check(command.getString("workspaceId") == workspace)
        check(if (path == CONTROL_PATH) operation in CONTROL_OPERATIONS
            else path == VERIFICATION_PATH && operation in VERIFY_OPERATIONS)

        requireCurrent(operation)
        val credentials = timed(operation, "credentials") { tokens() }
        requireCurrent(operation)
        val request = JSONObject().put("operation", "issue_device_challenge")
            .put("workspaceId", workspace).put("sessionId", session).put("role", ROLE)
        val startedElapsed = elapsedClock()
        val challenge = JSONObject(timed(operation, "challenge") {
            send(CONTROL_PATH, request.toString(), credentials, null)
        }).getJSONObject("result")
        val receivedElapsed = elapsedClock()
        val issued = challenge.getLong("issuedAtMs")
        val expires = challenge.getLong("expiresAtMs")
        val generation = challenge.getLong("generation")
        val nonce = challenge.getString("nonce")
        val now = clock()
        check(observedServerTimeIsFresh(issued, now) && expires in (issued + 1)..(issued + 30_000) &&
            generation > 0 && nonce.matches(Regex("[A-Za-z0-9_-]{43}")) && challenge.getString("keyId") == keyId)
        // Charging the full challenge round trip gives an upper bound on server time after receipt.
        serverClock = ServerClockBound(issued + (receivedElapsed - startedElapsed).coerceAtLeast(0L), receivedElapsed)
        this.generation = generation
        check(beforeExpiry(expires))

        val signed = JSONArray().put("memoed-pair-proof@1")
        val proof = JSONObject()
        for ((field, value) in listOf(
            "ownerId" to owner, "workspaceId" to workspace, "role" to ROLE, "sessionId" to session,
            "generation" to generation, "keyId" to keyId, "nonce" to nonce, "bodySha256" to sha(body),
            "issuedAtMs" to issued, "expiresAtMs" to expires, "explicitRequest" to (operation in EXPLICIT_OPERATIONS),
        )) {
            signed.put(value)
            proof.put(field, value)
        }
        val signature = Signature.getInstance("SHA256withECDSA").run {
            initSign(privateKey)
            update(signed.toString().encodeToByteArray())
            rawSignature(sign())
        }
        proof.put("signature", encode(signature))
        requireCurrent(operation)
        check(beforeExpiry(expires))
        return timed(operation, "command") {
            send(path, body, credentials, encode(proof.toString().encodeToByteArray()))
        }
    }

    /** Opt-in diagnostics contain only a fixed operation/phase and elapsed time, never request or credential data. */
    private suspend fun <T> timed(operation: String, phase: String, call: suspend () -> T): T {
        val started = elapsedClock()
        try {
            return call()
        } finally {
            timing(operation, phase, elapsedClock() - started)
        }
    }

    fun beforeExpiry(expiresAtMs: Long): Boolean = maxOf(clock(), serverTimeMs() ?: 0L) < expiresAtMs

    /**
     * An upper bound on the server's current time, from the latest device challenge (its `issuedAtMs` plus the
     * monotonic time since the challenge request started), or null before the first challenge. It does not depend
     * on the device's wall clock.
     */
    fun serverTimeMs(): Long? = serverClock?.let { sample ->
        sample.latestAtReceiptMs + (elapsedClock() - sample.receivedElapsedMs).coerceAtLeast(0L)
    }

    private suspend fun requireCurrent(operation: String) {
        currentCoroutineContext().ensureActive()
        requireRegistration()
        if (operation != "release") consent()
        currentCoroutineContext().ensureActive()
    }

    private fun rawSignature(der: ByteArray): ByteArray {
        check(der.size in 8..72 && der[0] == 0x30.toByte() && der[1].toInt() == der.size - 2)
        var position = 2
        fun copyInteger(raw: ByteArray, offset: Int) {
            check(position + 2 <= der.size && der[position++] == 2.toByte())
            val length = der[position++].toInt()
            check(length in 1..33 && position + length <= der.size && der[position] >= 0)
            val pad = if (length > 1 && der[position] == 0.toByte()) 1 else 0
            val width = length - pad
            check(width <= 32)
            der.copyInto(raw, offset + 32 - width, position + pad, position + length)
            position += length
        }
        return ByteArray(64).also {
            copyInteger(it, 0)
            copyInteger(it, 32)
            check(position == der.size)
        }
    }

    private fun encode(value: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(value)
    private fun sha(value: String) = MessageDigest.getInstance("SHA-256").digest(value.encodeToByteArray()).toHexString()

    companion object {
        const val CONTROL_PATH = "/v0/authority"
        const val VERIFICATION_PATH = "/v0/android-question-verification"
        private const val ROLE = "android_requester"
        private const val MAX_SERVER_AHEAD_MS = 5_000L
        private val EXPLICIT_OPERATIONS = setOf("register_scope", "acquire_lease", "question_scope_ready", "capture_scope_ready")
        private val CONTROL_OPERATIONS = setOf("register_scope", "acquire_lease", "snapshot", "completed_question_snapshot", "register_ptt_query",
            "claim_measurement", "reserve", "claim_dispatch", "release", "settle_question")
        private val VERIFY_OPERATIONS = setOf("question_scope_ready", "capture_scope_ready", "question_verify_measurement", "question_verify_invocation")

        fun observedServerTimeIsFresh(observedAtMs: Long, now: Long): Boolean =
            observedAtMs in (now - 30_000)..(now + MAX_SERVER_AHEAD_MS)

        fun isHttpsOrigin(origin: URI): Boolean =
            origin.scheme == "https" && origin.host != null && origin.rawUserInfo == null &&
                origin.rawQuery == null && origin.rawFragment == null && origin.rawPath.orEmpty() in setOf("", "/")

        fun https(origin: URI): suspend (String, String, Credentials, String?) -> String {
            require(isHttpsOrigin(origin))
            return { path, body, credentials, proof ->
                runInterruptible(Dispatchers.IO) {
                    require(path == CONTROL_PATH || path == VERIFICATION_PATH)
                    val bytes = body.encodeToByteArray()
                    require(bytes.size <= 65_536)
                    val exchange = origin.resolve(path).toURL().openConnection() as HttpsURLConnection
                    try {
                        exchange.requestMethod = "POST"
                        exchange.instanceFollowRedirects = false
                        exchange.useCaches = false
                        exchange.connectTimeout = 4_000
                        exchange.readTimeout = 4_000
                        exchange.doOutput = true
                        exchange.setFixedLengthStreamingMode(bytes.size)
                        exchange.setRequestProperty("Content-Type", "application/json")
                        exchange.setRequestProperty("Authorization", "Bearer ${credentials.idToken}")
                        exchange.setRequestProperty("X-Firebase-AppCheck", credentials.appCheck)
                        if (proof != null) exchange.setRequestProperty("X-Memoed-Requester-Proof", proof)
                        exchange.outputStream.use { it.write(bytes) }
                        val status = exchange.responseCode
                        check(status == 200 || status in 400..599)
                        val source = if (status == 200) exchange.inputStream else exchange.errorStream
                        checkNotNull(source).use { stream ->
                            val buffer = ByteArray(65_537)
                            var length = 0
                            while (length < buffer.size) {
                                val count = stream.read(buffer, length, buffer.size - length)
                                if (count < 0) break
                                length += count
                            }
                            check(length <= 65_536)
                            val json = buffer.decodeToString(endIndex = length, throwOnInvalidSequence = true)
                            check(if (status == 200) JSONObject(json).has("result") else JSONObject(json).has("error"))
                            json
                        }
                    } finally {
                        exchange.disconnect()
                    }
                }
            }
        }
    }
}
