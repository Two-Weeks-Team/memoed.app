package dev.memoed.coreproof

import example.memoed.MemoedExecutionContext
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

/** FAKE SDK bridge: verifies the dispatcher wiring only. Nothing here is SDK evidence. */
class DispatcherTest {
    private class FakeBridge(override val measure: (suspend (String) -> String)? = null) : SdkBridge {
        override val sdkVersion = "18.2.0"
        override val countsInsideInvoke = measure == null
        val invoked = mutableListOf<String>()
        override suspend fun invoke(effect: String, checkInput: suspend (String) -> String): String {
            invoked += effect; return "{\"type\":\"fake\"}"
        }
    }
    private val ctx = MemoedExecutionContext { "{\"permitted\":false}" }
    private fun dispatcher(bridge: SdkBridge, permit: Boolean, asked: MutableList<String>, notes: MutableList<String> = mutableListOf()) =
        ProofDispatcher(TestFixtures.spec().also { it["records"] = listOf(
            linkedMapOf("original" to linkedMapOf("id" to "a", "kind" to "note", "capturedAt" to "2026-11-14T00:00:00Z"), "revision" to 1L),
            linkedMapOf("original" to linkedMapOf("id" to "b", "kind" to "note", "capturedAt" to "2026-11-14T00:00:00Z"), "revision" to 1L)) },
            bridge, { op -> asked += op; permit }, { TestFixtures.T }) { _, type, _ -> notes += type }
    private fun invokeEffect(mode: String) = "{\"kind\":\"invoke_sdk\",\"id\":\"r:5\",\"mode\":\"$mode\",\"request\":{\"mode\":\"$mode\"}}"

    @Test fun measureInputIsReportedUnintegratedWhileThePortHasNoMeasure() = runBlocking {
        val asked = mutableListOf<String>(); val notes = mutableListOf<String>()
        val out = StrictJson.parse(dispatcher(FakeBridge(), true, asked, notes).execute("{\"kind\":\"measure_input\",\"id\":\"r:3\"}", ctx)) as Map<*, *>
        assertEquals("effect_failed", out["type"]); assertEquals("unavailable", out["error"])
        assertEquals(listOf("measure_input_unintegrated"), notes); assertTrue(asked.isEmpty())
    }
    @Test fun measureInputGoesToSdkMeasureAfterTheCountPermit() = runBlocking {
        val asked = mutableListOf<String>(); var measured = 0
        val bridge = FakeBridge { measured++; "{\"type\":\"input_measured\",\"effectId\":\"r:3\",\"measurements\":[]}" }
        val out = StrictJson.parse(dispatcher(bridge, true, asked).execute("{\"kind\":\"measure_input\",\"id\":\"r:3\",\"request\":{\"mode\":\"only_in_cloud\"}}", ctx)) as Map<*, *>
        assertEquals("input_measured", out["type"]); assertEquals(1, measured); assertEquals(listOf("cloud_token_count_upper"), asked)
    }
    @Test fun deniedMeasurementPermitNeverCallsSdkMeasure() = runBlocking {
        val asked = mutableListOf<String>(); var measured = 0
        val bridge = FakeBridge { measured++; "{}" }
        val out = StrictJson.parse(dispatcher(bridge, false, asked).execute("{\"kind\":\"measure_input\",\"id\":\"r:3\",\"mode\":\"only_in_cloud\",\"request\":{\"mode\":\"only_in_cloud\"}}", ctx)) as Map<*, *>
        assertEquals("effect_failed", out["type"]); assertEquals("permission_denied", out["error"])
        assertEquals(0, measured); assertEquals(listOf("cloud_token_count_upper"), asked)
    }
    @Test fun measuredContractInvokeAsksNoCountPermit() = runBlocking {
        val bridge = FakeBridge { "{}" }; val asked = mutableListOf<String>()
        dispatcher(bridge, false, asked).execute(invokeEffect("only_in_cloud"), ctx)
        assertEquals(1, bridge.invoked.size); assertTrue("counting already happened in measure_input", asked.isEmpty())
    }
    @Test fun deniedCountPermitNeverReachesTheSdk() = runBlocking {
        val bridge = FakeBridge(); val asked = mutableListOf<String>()
        val out = StrictJson.parse(dispatcher(bridge, false, asked).execute(invokeEffect("prefer_on_device"), ctx)) as Map<*, *>
        assertEquals("sdk_failed", out["type"]); assertEquals("permission_denied", out["error"]); assertEquals(true, out["noDispatchVerified"])
        assertTrue(bridge.invoked.isEmpty()); assertEquals(listOf("cloud_token_count_upper"), asked)
    }
    @Test fun localOnlyEffectNeedsNoCloudPermit() = runBlocking {
        val bridge = FakeBridge(); val asked = mutableListOf<String>()
        dispatcher(bridge, false, asked).execute(invokeEffect("only_on_device"), ctx)
        assertEquals(1, bridge.invoked.size); assertTrue(asked.isEmpty())
    }
    @Test fun syntheticReadReturnsOnlyTheRequestedFixtureRecords() = runBlocking {
        val out = StrictJson.parse(dispatcher(FakeBridge(), true, mutableListOf()).execute(
            "{\"kind\":\"read_tool\",\"id\":\"r:7\",\"command\":{\"tool\":\"get_evidence\",\"sources\":[{\"originalId\":\"b\",\"revision\":1}]}}", ctx)) as Map<*, *>
        val records = out["records"] as List<*>
        assertEquals(listOf("b"), records.map { ((it as Map<*, *>)["original"] as Map<*, *>)["id"] })
        assertTrue((out["receiptId"] as String).startsWith("synthetic-local-"))
    }
    @Test fun authorityIsTheFixtureScopeAndLabelledSyntheticByReceipts() = runBlocking {
        val a = StrictJson.parse(dispatcher(FakeBridge(), true, mutableListOf()).authority()) as Map<*, *>
        assertEquals("synthetic-owner", a["ownerId"]); assertEquals(false, a["deleted"]); assertEquals(1L, a["leaseGeneration"])
    }
}
