package co.twoweeks.memoed

import java.util.Base64
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AndroidHybridContractTest {
    @Test fun readyHybridUsesTypedTransportAndExactTwoOneBound() {
        val c = AndroidVoiceQuestions.hybridTextConfiguration("nano-v4-synthetic")
        assertEquals("android-text-hybrid-v1", c.getString("transportId"))
        assertEquals("prefer_on_device", c.getString("mode"))
        assertTrue(c.getJSONObject("host").getBoolean("localReady"))
        assertTrue(c.getJSONObject("host").getBoolean("noCloudGuardVerified"))
        assertEquals("nano-v4-synthetic", c.getJSONObject("modelProfile").getString("localModel"))
        assertTrue(c.getJSONObject("modelProfile").isNull("thinkingLevel"))
        assertEquals(2, c.getJSONArray("bounds").getJSONObject(0).getInt("maximum"))
        assertEquals(1, c.getJSONArray("bounds").getJSONObject(0).getInt("cloudMaximum"))
    }

    @Test fun unreadyHybridRetainsCoreCloudSubsetWithTypedSchema() {
        val c = AndroidVoiceQuestions.hybridTextConfiguration(null)
        assertEquals("android-text-hybrid-v1", c.getString("transportId"))
        assertFalse(c.getJSONObject("host").getBoolean("localReady"))
        assertFalse(c.getJSONObject("host").getBoolean("noCloudGuardVerified"))
        assertTrue(c.getJSONObject("modelProfile").isNull("localModel"))
    }

    private fun fields(kind: String, source: String?) = AndroidQuestionReceipt.Fields(
        ownerId = "synthetic-owner", workspaceId = "synthetic-workspace", requesterSessionId = "synthetic-session",
        generation = 1, runId = "synthetic-run", scopeDigest = "a".repeat(64), effectId = "synthetic-effect",
        effectSha256 = "b".repeat(64), kind = kind, inputSha256 = "c".repeat(64),
        outcome = if (kind == "measure_input") "input_measured" else "sdk_typed_plan_returned_v2",
        observedAtMs = 10_000, sourceAware = true, inferenceSource = source,
    )

    @Test fun hybridReceiptSignsSourceAndVersion() {
        val local = fields("invoke_sdk", "on_device")
        val cloud = fields("invoke_sdk", "in_cloud")
        val a = AndroidQuestionReceipt.signedBytes(local).decodeToString()
        val b = AndroidQuestionReceipt.signedBytes(cloud).decodeToString()
        assertTrue(a.startsWith("[\"memoed-android-question-receipt@2\","))
        assertTrue(a.endsWith(",\"on_device\"]"))
        assertNotEquals(a, b)
        val encoded = AndroidQuestionReceipt.encode(local, ByteArray(64))
        val decoded = JSONObject(String(Base64.getUrlDecoder().decode(encoded)))
        assertEquals("on_device", decoded.getString("inferenceSource"))
    }

    @Test fun measurementSignsNullSourceWithoutInventingAResult() {
        val f = fields("measure_input", null)
        assertTrue(AndroidQuestionReceipt.signedBytes(f).decodeToString().endsWith(",null]"))
    }

    @Test fun hybridReceiptRejectsUnknownSourceAndMeasurementSource() {
        assertThrows(IllegalArgumentException::class.java) { fields("invoke_sdk", "unknown") }
        assertThrows(IllegalArgumentException::class.java) { fields("measure_input", "on_device") }
    }

    @Test fun unavailableLocalMeasurementHasASourceAwareFailureReceipt() {
        val failed = fields("measure_input", null).copy(outcome = "input_measurement_failed")
        assertTrue(AndroidQuestionReceipt.signedBytes(failed).decodeToString().contains("input_measurement_failed"))
        assertThrows(IllegalArgumentException::class.java) { failed.copy(sourceAware = false) }
    }
}
