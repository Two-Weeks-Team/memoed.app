package dev.memoed.coreproof

import dev.memoed.coreproof.TestFixtures.T
import dev.memoed.coreproof.TestFixtures.bytes
import dev.memoed.coreproof.TestFixtures.config
import org.junit.Assert.*
import org.junit.Test

class ProofConfigTest {
    private fun rejected(b: ByteArray, now: Long = T): String =
        try { ProofConfigParser.parse(b, now); fail("accepted"); "" } catch (e: ConfigRejected) {
            assertFalse(e.code.contains(TestFixtures.FAKE_KEY)); assertFalse(e.code.contains(TestFixtures.FAKE_TOKEN)); e.code
        }

    @Test fun acceptsTheBoundedConfigAndComputesTheEarliestDeadline() {
        val c = ProofConfigParser.parse(bytes(config()), T)
        assertEquals(ProofConfigParser.STABLE_CLOUD, c.sdkVersion)
        assertEquals(T + 45_000, c.absoluteDeadlineMs) // fixture deadline narrows stopAt/token expiry
        assertFalse(c.toString().contains(TestFixtures.FAKE_KEY))
        assertFalse(c.toString().contains(TestFixtures.FAKE_TOKEN))
        assertFalse(c.specJson.contains(TestFixtures.FAKE_TOKEN))
    }
    @Test fun rejectsUnknownMissingAndMistypedFieldsBeforeAnySdkObject() {
        assertEquals("config_fields", rejected(bytes(config { it["googleServicesJson"] = "x" })))
        assertEquals("config_fields", rejected(bytes(config { it.remove("sessionId") })))
        assertEquals("invalid_appCheckExpiresAtMs", rejected(bytes(config { it["appCheckExpiresAtMs"] = "soon" })))
        assertEquals("invalid_apiKey", rejected(bytes(config { it["apiKey"] = "short" })))
        assertEquals("invalid_appId", rejected(bytes(config { it["appId"] = "1:1:ios:abcdef0123" })))
        assertEquals("app_project_mismatch", rejected(bytes(config { it["projectNumber"] = "999" })))
        assertEquals("invalid_appCheckTokens", rejected(bytes(config { it["appCheckTokens"] = listOf(TestFixtures.FAKE_TOKEN, "has space and more text") })))
        assertEquals("invalid_appCheckTokens", rejected(bytes(config { it["appCheckTokens"] = TestFixtures.FAKE_TOKEN })))
        assertEquals("invalid_appCheckTokens", rejected(bytes(config { it["appCheckTokens"] = listOf(TestFixtures.FAKE_TOKEN, 7L) })))
        assertEquals("config_fields", rejected(bytes(config { it.remove("appCheckTokens"); it["appCheckToken"] = TestFixtures.FAKE_TOKEN })))
        assertEquals("config_json", rejected("{\"apiKey\":1,\"apiKey\":2}".toByteArray()))
        assertEquals("config_shape", rejected("[]".toByteArray()))
        assertEquals("config_encoding", rejected(byteArrayOf(0x7b, 0xff.toByte(), 0x7d)))
    }
    @Test fun boundsSizeAndClock() {
        assertEquals("config_size", rejected(ByteArray(ProofConfigParser.MAX_BYTES + 1) { ' '.code.toByte() }))
        assertEquals("config_size", rejected(ByteArray(0)))
        assertEquals("stop_at", rejected(bytes(config { it["stopAtMs"] = T })))
        assertEquals("stop_at", rejected(bytes(config { it["stopAtMs"] = T + ProofConfigParser.MAX_RUN_HORIZON_MS + 1 })))
        assertEquals("app_check_expiry", rejected(bytes(config { it["appCheckExpiresAtMs"] = T - 1 })))
        assertEquals("app_check_expiry", rejected(bytes(config { it["appCheckExpiresAtMs"] = T + ProofConfigParser.MAX_TOKEN_HORIZON_MS + 1 })))
        // Same config, later wall clock: the fixture deadline has passed.
        assertEquals("deadline_passed", rejected(bytes(config()), T + 46_000))
        assertEquals("fixture_clock", rejected(bytes(config()), T - 1))
    }
    @Test fun fixtureMayOnlyNarrowTheParentStopAndMustBeAndroid() {
        assertEquals("fixture_deadline_after_stop", rejected(bytes(config { it["stopAtMs"] = T + 40_000 })))
        assertEquals("fixture_platform", rejected(bytes(config {
            ((it["fixture"] as MutableMap<String, Any?>)["configuration"] as MutableMap<String, Any?>)["host"] =
                (TestFixtures.configuration()["host"] as MutableMap<String, Any?>).also { h -> h["platform"] = "chrome" }
        })))
        assertEquals("fixture_sdk_version", rejected(bytes(config {
            (it["fixture"] as MutableMap<String, Any?>)["configuration"] = TestFixtures.configuration("18.1.0")
        })))
        val beta = ProofConfigParser.parse(bytes(config {
            (it["fixture"] as MutableMap<String, Any?>)["configuration"] = TestFixtures.configuration(ProofConfigParser.LOCAL_BETA)
        }), T)
        assertEquals(ProofConfigParser.LOCAL_BETA, beta.sdkVersion)
    }
    @Test fun tokenPoolIsBoundedUniqueAndSharesOneExpiry() {
        val c = ProofConfigParser.parse(bytes(config()), T)
        assertEquals(listOf(TestFixtures.FAKE_TOKEN, TestFixtures.FAKE_TOKEN_2), c.appCheckTokens)
        assertEquals("app_check_token_count", rejected(bytes(config { it["appCheckTokens"] = emptyList<String>() })))
        val seventeen = (1..17).map { "synthetic.pool.token.%04d.not.real".format(it) }
        assertEquals("app_check_token_count", rejected(bytes(config { it["appCheckTokens"] = seventeen })))
        assertEquals(16, ProofConfigParser.parse(bytes(config { it["appCheckTokens"] = seventeen.take(16) }), T).appCheckTokens.size)
        assertEquals("duplicate_app_check_token", rejected(bytes(config { it["appCheckTokens"] = listOf(TestFixtures.FAKE_TOKEN, TestFixtures.FAKE_TOKEN) })))
        // 16 tokens of the maximum length exceed the 64 KiB input bound as a whole.
        val huge = (1..16).map { n -> n.toString().padStart(2, '0') + "x".repeat(8190) }
        assertEquals("config_size", rejected(bytes(config { it["appCheckTokens"] = huge })))
    }
    @Test fun secretsCannotBeSmuggledIntoTheEchoedFixture() {
        assertEquals("secret_in_fixture", rejected(bytes(config {
            ((it["fixture"] as MutableMap<String, Any?>)["spec"] as MutableMap<String, Any?>)["inputText"] = "x " + TestFixtures.FAKE_TOKEN
        })))
        assertEquals("secret_in_fixture", rejected(bytes(config {
            ((it["fixture"] as MutableMap<String, Any?>)["spec"] as MutableMap<String, Any?>)["inputText"] = "y " + TestFixtures.FAKE_TOKEN_2
        })))
    }
}
