package co.twoweeks.memoed

import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.URI
import java.util.Base64

class AndroidEnrollmentTest {
    @get:Rule val folder = TemporaryFolder()

    private class FakeKeys : AndroidEnrollment.Keys {
        val aliases = linkedSetOf<String>()
        override fun contains(alias: String) = alias in aliases
        override fun generate(alias: String, challenge: ByteArray): List<ByteArray> {
            aliases += alias
            return listOf("leaf-$alias".encodeToByteArray(), "root".encodeToByteArray())
        }
        override fun publicKey(alias: String) = "spki-$alias".encodeToByteArray()
        override fun delete(alias: String) {
            aliases.remove(alias)
        }
    }

    private val appId = "1:000000000000:android:0000000000000000"

    private fun server(origin: URI = URI("https://api.memoed.app"), requesterId: String = "requester-1") = FakeServer(origin).apply {
        authority = { command ->
            when (command.getString("operation")) {
                "issue_android_enrollment_challenge" -> JSONObject()
                    .put("challenge", Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32) { 7 }))
                    .put("expiresAtMs", 1_795_000_000_000)
                "register_android_device" -> {
                    val selection = command.getJSONObject("selection")
                    JSONObject().put("workspaceId", selection.getString("workspaceId")).put("sessionId", selection.getString("sessionId"))
                        .put("firebaseAppId", selection.getString("firebaseAppId")).put("requesterId", requesterId).put("generation", 1)
                }
                else -> error("unexpected")
            }
        }
    }

    private fun productFile() = File(folder.root, AndroidVoiceProvisioning.REGISTRATION_FILE)

    private fun request(session: String, replace: Boolean = false, duplicatePolicies: Boolean = false) = AndroidEnrollment.Request(
        workspaceId = "ws-1", sessionId = session, firebaseAppId = appId, replaceExisting = replace,
        // Text policy IDs equal to the voice ones make the written file unreadable, so the failure happens after writing.
        textPolicies = if (duplicatePolicies) mapOf("plan" to AndroidEnrollment.VOICE_POLICIES.getValue("plan"),
            "explain" to AndroidEnrollment.VOICE_POLICIES.getValue("explain")) else AndroidEnrollment.TEXT_POLICIES,
    )

    @Test
    fun aFailureAfterWritingRestoresThePreviousRegistrationAndKeepsItsKey() = runBlocking {
        val keys = FakeKeys()
        val file = productFile()
        AndroidEnrollment(server(), TestAccounts("owner-a"), file, keys).enroll(request("session-a"))
        val before = file.readBytes()

        val error = assertThrows(IllegalStateException::class.java) {
            runBlocking { AndroidEnrollment(server(), TestAccounts("owner-a"), file, keys).enroll(request("session-b", replace = true, duplicatePolicies = true)) }
        }
        assertEquals("ENROLLMENT_REGISTRATION_UNREADABLE", error.message)
        assertArrayEquals(before, file.readBytes())
        assertEquals(setOf("memoed.voice.requester.session-a"), keys.aliases)
        assertEquals("session-a", AndroidVoiceProvisioning.readRegistration(file)!!.sessionId)
    }

    @Test
    fun aFailureAfterWritingAFreshRegistrationRemovesIt() = runBlocking {
        val keys = FakeKeys()
        val file = productFile()
        assertThrows(IllegalStateException::class.java) {
            runBlocking { AndroidEnrollment(server(), TestAccounts("owner-a"), file, keys).enroll(request("session-a", duplicatePolicies = true)) }
        }
        assertFalse(file.exists())
        assertTrue(keys.aliases.isEmpty())
    }

    @Test
    fun aSuccessfulReplacementDeletesThePreviousSessionKey() = runBlocking {
        val keys = FakeKeys()
        val file = productFile()
        AndroidEnrollment(server(), TestAccounts("owner-a"), file, keys).enroll(request("session-a"))
        val result = AndroidEnrollment(server(requesterId = "requester-2"), TestAccounts("owner-a"), file, keys)
            .enroll(request("session-b", replace = true))
        assertEquals(setOf("memoed.voice.requester.session-b"), keys.aliases)
        assertEquals(result.binding, AndroidVoiceProvisioning.readRegistration(file))
        assertEquals("requester-2", result.binding.requesterId)
    }

    @Test
    fun aRegistrationFileThatCannotBeRestoredKeepsTheKeyItMayName() = runBlocking {
        val keys = FakeKeys()
        // A non-empty directory where the file should be: the write fails after the attempt and the path cannot be
        // removed again, so the rollback cannot prove that no registration names the new key.
        val blocked = File(folder.root, AndroidVoiceProvisioning.REGISTRATION_FILE).apply { mkdirs() }
        File(blocked, "child").writeText("x")
        assertEquals("ENROLLMENT_REGISTRATION_WRITE", assertThrows(IllegalStateException::class.java) {
            runBlocking { AndroidEnrollment(server(), TestAccounts("owner-a"), blocked, keys).enroll(request("session-a", replace = true)) }
        }.message)
        assertEquals(setOf("memoed.voice.requester.session-a"), keys.aliases)
    }

    @Test
    fun anExistingRegistrationIsKeptUnlessReplacementIsAsked() = runBlocking {
        val keys = FakeKeys()
        val file = productFile()
        AndroidEnrollment(server(), TestAccounts("owner-a"), file, keys).enroll(request("session-a"))
        assertEquals("ENROLLMENT_REGISTRATION_EXISTS", assertThrows(IllegalStateException::class.java) {
            runBlocking { AndroidEnrollment(server(), TestAccounts("owner-a"), file, keys).enroll(request("session-b")) }
        }.message)
        assertEquals(setOf("memoed.voice.requester.session-a"), keys.aliases)
    }

    @Test
    fun theRegisteringAccountMustBeTheOneThatAskedForTheChallenge() = runBlocking {
        val keys = FakeKeys()
        val file = productFile()
        val accounts = object : ServerAccounts {
            var calls = 0
            override suspend fun current(): ServerAccount =
                ServerAccount(if (calls++ == 0) "owner-a" else "owner-b", MemoedServer.Credentials("token", "app-check"))
        }
        val server = server()
        assertEquals("ENROLLMENT_ACCOUNT_CHANGED", assertThrows(IllegalStateException::class.java) {
            runBlocking { AndroidEnrollment(server, accounts, file, keys).enroll(request("session-a")) }
        }.message)
        assertEquals(listOf("issue_android_enrollment_challenge"), server.operations())
        assertFalse(file.exists())
        assertTrue(keys.aliases.isEmpty())
    }

    @Test
    fun aLocalAuthorityEnrollmentRecordsItsOriginInItsOwnFile() = runBlocking {
        val keys = FakeKeys()
        val loopback = URI("http", null, "127.0.0.1", 22_630, null, null, null)
        // Never into the product file.
        assertEquals("ENROLLMENT_ORIGIN", assertThrows(IllegalStateException::class.java) {
            runBlocking { AndroidEnrollment(server(loopback), TestAccounts("owner-a"), productFile(), keys).enroll(request("session-a")) }
        }.message)
        assertFalse(productFile().exists())

        val local = File(folder.root, "memoed-m401-emulator-registration.json")
        val result = AndroidEnrollment(server(loopback), TestAccounts("owner-a"), local, keys).enroll(request("session-l"))
        assertEquals(loopback, result.binding.origin)
        assertEquals(loopback.toString(), JSONObject(local.readText()).getString("authorityOrigin"))
        assertEquals(result.binding, AndroidVoiceProvisioning.readRegistration(local, allowLoopbackOrigin = true))
        // The product reader refuses a loopback origin even if such a file were put in its place.
        assertEquals(null, AndroidVoiceProvisioning.readRegistration(local))
        assertFalse(productFile().exists())
    }
}
