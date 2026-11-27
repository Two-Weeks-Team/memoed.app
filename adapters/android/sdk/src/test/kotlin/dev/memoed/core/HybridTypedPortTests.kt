package dev.memoed.core

import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.InferenceSource
import java.io.File
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

@OptIn(com.google.firebase.ai.type.PublicPreviewAPI::class)
class HybridTypedPortTests {
    private fun effect(measure: Boolean): JSONObject {
        val root = File(requireNotNull(System.getenv("MEMOED_ANDROID_EFFECT_FIXTURE"))).parentFile
        return JSONObject(File(root, "android-hybrid-prefer${if (measure) "-measure" else ""}.json").readText())
    }

    private class Device(
        val source: InferenceSource = InferenceSource.ON_DEVICE,
        val failLocal: Boolean = false,
        val failGenerate: Boolean = false,
    ) : MemoedFirebaseSdkPort.HybridPlanDevice {
        var localCounts = 0
        var cloudCounts = 0
        var generations = 0
        override suspend fun count(request: MemoedFirebaseSdkPort.HybridPlanInput, mode: InferenceMode,
            authorize: suspend () -> Unit): Int {
            authorize()
            check(request.mode == InferenceMode.PREFER_ON_DEVICE)
            check(request.cloudModel == "gemini-3.5-flash-lite" && request.localModel == "nano-v4-synthetic")
            return when (mode) {
                InferenceMode.ONLY_ON_DEVICE -> { localCounts++; if (failLocal) throw UnsupportedOperationException(); 17 }
                InferenceMode.ONLY_IN_CLOUD -> { cloudCounts++; 23 }
                else -> error("A measurement must select one explicit route")
            }
        }
        override suspend fun generate(request: MemoedFirebaseSdkPort.HybridPlanInput,
            authorize: suspend () -> Unit): MemoedFirebaseSdkPort.HybridPlanResult {
            check(request.mode == InferenceMode.PREFER_ON_DEVICE)
            authorize()
            generations++
            if (failGenerate) error("synthetic failure after dispatch")
            return MemoedFirebaseSdkPort.HybridPlanResult(1, 0, JSONObject("""{"type":"plan","steps":[]}"""), source,
                usage = if (source == InferenceSource.IN_CLOUD) JSONObject("""{"inputTokens":17,"outputTokens":5,"thinkingTokens":0,"cachedTokens":0}""") else null)
        }
    }

    private suspend fun call(measure: Boolean, device: Device, authorize: suspend () -> Unit = {}): JSONObject {
        val e = effect(measure)
        val port = MemoedFirebaseSdkPort(app = { error("No real Firebase app in a contract test") },
            clock = { e.getJSONObject("request").getLong("deadlineMs") - 30_000 }, hybridDevice = device)
        return JSONObject(if (measure) port.measure(e.toString(), authorize) else port.invoke(e.toString(), authorizeDispatch = authorize))
    }

    @Test fun preferMeasuresLocalAndCloudSeparatelyBeforeGeneration() = runBlocking {
        val device = Device()
        val result = call(true, device)
        assertEquals(result.toString(), "input_measured", result.getString("type"))
        val m = result.getJSONArray("measurements")
        assertEquals(2, m.length())
        assertEquals("ml_kit_android_typed_plan_count_tokens_v1", m.getJSONObject(0).getString("method"))
        assertEquals(17, m.getJSONObject(0).getInt("totalTokens"))
        assertEquals("firebase_cloud_count_tokens", m.getJSONObject(1).getString("method"))
        assertEquals(23, m.getJSONObject(1).getInt("totalTokens"))
        assertEquals(0, device.generations)
    }

    @Test fun typedLocalResponseForwardsSourceWithoutSupplyingCoreAccounting() = runBlocking {
        val result = call(false, Device())
        assertEquals(result.toString(), "sdk_typed_plan_returned_v2", result.getString("type"))
        assertEquals("on_device", result.getString("provenance"))
        assertTrue(result.getJSONObject("observation").isNull("usage"))
        for (key in listOf("observedLocal", "observedCloud", "verifiedUnused", "rawOutput")) assertFalse(key, result.has(key))
    }

    @Test fun typedCloudResponseRetainsActualUsageInsteadOfInventingLocalUsage() = runBlocking {
        val result = call(false, Device(source = InferenceSource.IN_CLOUD))
        assertEquals(result.toString(), "sdk_typed_plan_returned_v2", result.getString("type"))
        assertEquals("in_cloud", result.getString("provenance"))
        assertEquals(5, result.getJSONObject("observation").getJSONObject("usage").getInt("outputTokens"))
        assertFalse(result.has("verifiedUnused"))
    }

    @Test fun localMeasurementUnavailabilityDoesNotFirstSendACloudCount() = runBlocking {
        val device = Device(failLocal = true)
        val result = call(true, device)
        assertEquals("input_measurement_failed", result.getString("type"))
        assertEquals("unsupported", result.getString("error"))
        assertTrue(result.getBoolean("localUnavailable"))
        assertEquals(1, device.localCounts)
        assertEquals(0, device.cloudCounts)
        assertEquals(0, device.generations)
    }

    @Test fun failedGenerationAfterAuthorizationRemainsAnUnknownDispatch() = runBlocking {
        val result = call(false, Device(failGenerate = true))
        assertEquals("sdk_failed", result.getString("type"))
        assertEquals("unknown", result.getString("error"))
        assertFalse(result.getBoolean("noDispatchVerified"))
    }

    @Test fun revokedAuthorizationStopsBeforeAnyTypedSdkCall() = runBlocking {
        val device = Device()
        val result = call(false, device) { error("revoked synthetic scope") }
        assertEquals("sdk_failed", result.getString("type"))
        assertTrue(result.getBoolean("noDispatchVerified"))
        assertEquals(0, device.generations)
    }
}
