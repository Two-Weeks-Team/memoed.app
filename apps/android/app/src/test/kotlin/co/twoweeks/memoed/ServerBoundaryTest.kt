package co.twoweeks.memoed

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.net.URI
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.spec.ECGenParameterSpec
import java.util.Base64

class ServerBoundaryTest {
    @Test
    fun errorBodiesThatCannotBeReadStillBecomeFailures() {
        fun failure(bytes: ByteArray) = MemoedServer.failure(409, ByteArrayInputStream(bytes))
        assertEquals("scope_conflict", failure("""{"error":"scope_conflict"}""".encodeToByteArray()).code)
        assertEquals("unknown", failure("""{"other":1}""".encodeToByteArray()).code)
        assertEquals(MemoedServer.ERROR_BODY_NOT_UTF8, failure(byteArrayOf(0x7b, 0xff.toByte(), 0x7d)).code)
        val large = failure(ByteArray(MemoedServer.MAX_ERROR_BYTES + 1) { 0x20 })
        assertEquals(MemoedServer.ERROR_BODY_TOO_LARGE, large.code)
        assertEquals(409, large.status)
    }

    @Test
    fun onlyHttpsOrTheExactLoopbackOriginIsAccepted() {
        assertTrue(MemoedServer.isLoopbackHttp(URI("http://127.0.0.1:22630")))
        assertFalse(MemoedServer.isLoopbackHttp(URI("http://10.0.2.2:22630")))
        assertFalse(MemoedServer.isLoopbackHttp(URI("http://127.0.0.1:80")))
        assertFalse(MemoedServer.isLoopbackHttp(URI("http://127.0.0.1:22630/path")))
        assertThrows(IllegalArgumentException::class.java) { MemoedServer(URI("http://example.test")) }
        assertEquals(URI("https://api.memoed.app"), MemoedServer.https(URI("https://api.memoed.app")).origin)
    }

    @Test
    fun tokensAreNotPrinted() {
        val credentials = MemoedServer.Credentials("id-token-value", "app-check-value")
        val printed = listOf(credentials.toString(), ServerAccount("uid-1", credentials).toString(),
            AndroidVoiceAuthority.Credentials("id-token-value", "app-check-value").toString())
        printed.forEach { assertFalse(it, it.contains("id-token-value") || it.contains("app-check-value")) }
        assertTrue(printed[1].contains("uid-1"))
    }

    @Test
    fun signInNonceSendsTheHashToGoogleAndTheRawValueToFirebase() {
        val nonce = AccountSignIn.newNonce()
        val expected = MessageDigest.getInstance("SHA-256").digest(nonce.raw.encodeToByteArray())
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        assertEquals(expected, nonce.hashed)
        assertTrue(nonce.raw.matches(Regex("[A-Za-z0-9_-]{43}")))
        assertNotEquals(nonce.raw, AccountSignIn.newNonce().raw)
        assertFalse(nonce.toString().contains(nonce.raw))

        val encoder = Base64.getUrlEncoder().withoutPadding()
        fun token(claims: JSONObject) = "e30." + encoder.encodeToString(claims.toString().encodeToByteArray()) + ".c2ln"
        assertEquals(nonce.hashed, AccountSignIn.nonceClaim(token(JSONObject().put("sub", "1").put("nonce", nonce.hashed))))
        assertNull(AccountSignIn.nonceClaim(token(JSONObject().put("sub", "1"))))
        assertNull(AccountSignIn.nonceClaim("not-a-token"))
    }

    @Test
    fun receiptTimeFollowsTheServerClockFromTheLatestChallenge() = runBlocking {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val keyId = MessageDigest.getInstance("SHA-256")
            .digest(JSONObject.quote(Base64.getUrlEncoder().withoutPadding().encodeToString(pair.public.encoded)).encodeToByteArray())
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        val serverNow = 1_795_000_000_000L
        var elapsed = 50_000L
        val authority = AndroidVoiceAuthority("owner-a", "ws-1", "session-a", pair.public, pair.private,
            requireRegistration = {}, consent = {}, tokens = { AndroidVoiceAuthority.Credentials("t", "a") },
            // The device clock runs 20 s ahead of the server (inside the challenge's accepted range).
            clock = { serverNow + 20_000 + (elapsed - 50_000) }, elapsedClock = { elapsed },
            send = { path, body, _, proof ->
                elapsed += 200
                if (proof == null) JSONObject().put("result", JSONObject().put("issuedAtMs", serverNow)
                    .put("expiresAtMs", serverNow + 30_000).put("generation", 3).put("nonce", "n".repeat(43))
                    .put("keyId", keyId)).toString()
                else JSONObject().put("result", JSONObject().put("path", path).put("body", body)).toString()
            })
        assertNull(authority.serverTimeMs())
        authority.post(AndroidVoiceAuthority.CONTROL_PATH, JSONObject().put("operation", "snapshot").put("workspaceId", "ws-1").toString())
        elapsed += 1_000
        val bound = checkNotNull(authority.serverTimeMs())
        // issuedAt + challenge round trip (200 ms) + time since its reply (200 ms of the signed call, then 1 s).
        assertEquals(serverNow + 200 + 200 + 1_000, bound)
        assertTrue(bound - serverNow in 0..30_000)
        assertEquals(3L, authority.generation)
    }
}
