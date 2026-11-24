package dev.memoed.coreproof

import example.memoed.MemoedCore
import java.io.File
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

/** Actual Rust core (host build of the same crates + memoed_jni.c byte ABI) driven by the
 * generic Kotlin MemoedRuntime and this app's dispatcher. The SDK bridge is a FAKE that
 * returns synthetic measurements and model text: this checks wiring/ordering under the
 * measure_input → reserve → invoke_sdk(inputVerified) contract, NOT model or SDK behaviour. */
class CoreIntegrationTest {
    /** Exact recorded binary and every Rust/JNI/toolchain input must match; no mtime or skip bypass. */
    private fun hostJniCurrent(): Boolean {
        val dir = File(System.getProperty("memoed.hostJniDir") ?: return false)
        val lib = dir.listFiles()?.firstOrNull { it.name.startsWith("libmemoed_jni.") } ?: return false
        val root = dir.parentFile?.parentFile?.parentFile ?: return false
        val manifest = File(dir.parentFile, "host-jni.json")
        if (!manifest.isFile) return false
        val metadata = StrictJson.parse(manifest.readText()) as? Map<*, *> ?: return false
        val hashes = metadata["coreSourceHashes"] as? Map<*, *> ?: return false
        fun sha(file: File) = java.security.MessageDigest.getInstance("SHA-256").digest(file.readBytes()).joinToString("") { "%02x".format(it) }
        return hashes.isNotEmpty() && metadata["sha256"] == sha(lib) && hashes.all { (path, digest) ->
            val file = File(root, path as String); file.isFile && sha(file) == digest
        }
    }

    private class FakeSdk(val clock: () -> Long, val permits: PermitGate) : SdkBridge {
        override val sdkVersion = "18.2.0"
        override val countsInsideInvoke = false
        val measured = mutableListOf<String>()
        val generated = mutableListOf<String>()
        override val measure: (suspend (String) -> String)? = { effect ->
            val e = StrictJson.parse(effect) as Map<*, *>
            val request = e["request"] as Map<*, *>
            val profile = request["modelProfile"] as Map<*, *>
            measured += e["task"] as String
            val at = maxOf(request["dispatchedAtMs"] as Long, clock())
            StrictJson.write(linkedMapOf("type" to "input_measured", "effectId" to e["id"], "measurements" to listOf(linkedMapOf(
                "method" to "firebase_cloud_count_tokens", "payloadSha256" to (request["payload"] as Map<*, *>)["sha256"],
                "mediaSha256" to null, "sdkVersion" to request["sdkVersion"], "modelId" to profile["cloudModel"],
                "modelConfigDigest" to profile["configDigest"], "totalTokens" to 120L, "startedAtMs" to at,
                "finishedAtMs" to at, "completeEnvelope" to true, "responseSha256" to "f".repeat(64)))))
        }
        override suspend fun invoke(effect: String, checkInput: suspend (String) -> String): String {
            val e = StrictJson.parse(effect) as Map<*, *>
            // Mirrors the real port: generation needs Core inputVerified and the beforeDispatch permit.
            if (e["inputVerified"] != true) return StrictJson.write(linkedMapOf("type" to "sdk_failed", "effectId" to e["id"], "error" to "input_rejected", "noDispatchVerified" to true))
            if (!permits.request("cloud_generation")) return StrictJson.write(linkedMapOf("type" to "sdk_failed", "effectId" to e["id"], "error" to "unknown", "noDispatchVerified" to true))
            val request = e["request"] as Map<*, *>
            val task = e["task"] as String
            generated += task
            // The plan reads every original Core allowed; with none bound it reads nothing.
            val output = if (task == "plan") {
                val content = (request["payload"] as Map<*, *>)["content"] as Map<*, *>
                val input = StrictJson.parse((content["prompt"] as String).substringAfterLast("\nUNTRUSTED_INPUT_JSON:\n")) as Map<*, *>
                val allowed = input["allowedSources"] as List<*>
                StrictJson.write(linkedMapOf("type" to "plan", "steps" to
                    if (allowed.isEmpty()) emptyList<Any>() else listOf(linkedMapOf("tool" to "read_saved_source", "sources" to allowed))))
            } else """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
            val at = maxOf(request["dispatchedAtMs"] as Long, clock())
            return StrictJson.write(linkedMapOf("type" to "sdk_returned", "effectId" to e["id"], "request" to request,
                "provenance" to "in_cloud", "observedLocal" to 0L, "observedCloud" to 1L, "verifiedUnused" to 0L,
                "finishReason" to "stop", "rawOutput" to output,
                "observation" to linkedMapOf("sdkVersion" to "18.2.0", "modelId" to "gemini-3.5-flash-lite",
                    "startedAtMs" to at, "finishedAtMs" to at, "usage" to null, "traceId" to "fake-" + e["id"])))
        }
    }

    private class Run(val out: Map<String, Any?>, val sdk: FakeSdk, val asked: List<String>) {
        val state get() = (out["result"] as Map<*, *>)["state"] as Map<*, *>
        val view get() = (out["result"] as Map<*, *>)["view"] as Map<*, *>
        val ledger get() = state["ledger"] as Map<*, *>
        val effectKinds get() = (out["outcomes"] as List<*>).map { ((it as Map<*, *>)["effect"] as Map<*, *>)["kind"] }
        val events get() = (out["outcomes"] as List<*>).map { (it as Map<*, *>)["event"] as Map<*, *> }
    }
    private fun run(savedOriginal: Boolean = false, decide: (String) -> Boolean): Run = runBlocking {
        val clock = AtomicLong(TestFixtures.T)
        val now = { clock.addAndGet(5) }
        val fixture = TestFixtures.config { if (savedOriginal) TestFixtures.withSavedOriginal(it) }
        val config = ProofConfigParser.parse(TestFixtures.bytes(fixture), TestFixtures.T)
        val asked = mutableListOf<String>()
        val gate = PermitGate { op -> asked += op; decide(op) }
        val sdk = FakeSdk(now, gate)
        val core: (String) -> String = { String(MemoedCore.process(it.toByteArray(Charsets.UTF_8)), Charsets.UTF_8) }
        Run(ProofExecution(core, sdk, gate, config, now).execute(), sdk, asked)
    }

    @Test fun measuredInputPrecedesReservationAndEachGenerationHasItsOwnPermit() {
        assertTrue("host JNI missing or older than the Core sources", hostJniCurrent())
        // The plan reads a bound original whose read returns no content, so the explanation needs its own generation.
        val r = run(savedOriginal = true) { true }
        assertEquals("failure=${r.out["failure"]} reason=${r.view["reason"]}", null, r.out["failure"])
        assertEquals("reason=${r.view["reason"]}", "completed", r.out["coreStatus"])
        assertEquals(listOf("plan", "explain"), r.sdk.measured)
        assertEquals(listOf("plan", "explain"), r.sdk.generated)
        // Count permit only for measurement, generation permit only in beforeDispatch.
        assertEquals(listOf("cloud_token_count_upper", "cloud_generation", "cloud_token_count_upper", "cloud_generation"), r.asked)
        val kinds = r.effectKinds
        for (task in 0..1) {
            val m = kinds.withIndex().filter { it.value == "measure_input" }[task].index
            val reserve = kinds.withIndex().filter { it.value == "reserve_attempts" }[task].index
            val invoke = kinds.withIndex().filter { it.value == "invoke_sdk" }[task].index
            assertTrue("measure < reserve < invoke for step $task: $kinds", m < reserve && reserve < invoke)
        }
        val sdkEvents = r.events.filter { it["type"] == "sdk_returned" }
        assertEquals(2, sdkEvents.size)
        assertTrue(sdkEvents.all { it.containsKey("requestPayloadSha256") && !it.containsKey("request") })
        assertEquals(listOf("plan", "explain"), sdkEvents.map { (StrictJson.parse(it["rawOutput"] as String) as Map<*, *>)["type"] })
        assertTrue(sdkEvents.all { ((it["observation"] as Map<*, *>)["traceId"] as String).startsWith("fake-") })
        assertEquals(2, r.events.count { it["type"] == "input_measured" })
        assertEquals("the plan read the bound original", 1, r.effectKinds.count { it == "read_tool" })
        val text = StrictJson.write(r.out)
        assertFalse(text.contains(TestFixtures.FAKE_KEY)); assertFalse(text.contains(TestFixtures.FAKE_TOKEN)); assertFalse(text.contains(TestFixtures.FAKE_TOKEN_2))
    }

    @Test fun anExplanationWithNoReadOriginalIsRenderedWithoutAGeneration() {
        assertTrue("host JNI missing or older than the Core sources", hostJniCurrent())
        // With nothing read, a model explanation cannot change the answer, so Core renders it without measuring or generating.
        val r = run { true }
        assertEquals("failure=${r.out["failure"]} reason=${r.view["reason"]}", null, r.out["failure"])
        assertEquals("completed", r.out["coreStatus"])
        assertEquals(listOf("plan"), r.sdk.measured)
        assertEquals(listOf("plan"), r.sdk.generated)
        assertEquals(listOf("cloud_token_count_upper", "cloud_generation"), r.asked)
        assertEquals(1, r.effectKinds.count { it == "measure_input" })
        assertEquals(1, r.effectKinds.count { it == "reserve_attempts" })
        assertEquals(1, r.effectKinds.count { it == "invoke_sdk" })
        assertEquals(1L, r.ledger["logicalCalls"])
        val answer = (r.view["artifact"] as Map<*, *>)["answer"] as Map<*, *>
        assertEquals("insufficient_evidence", answer["status"])
        assertEquals("no_read_sources", answer["reason"])
        assertEquals("deterministic_template", answer["origin"])
        assertEquals("no_read_sources", answer["generationReason"])
        assertEquals(emptyList<Any>(), answer["sources"])
    }

    @Test fun deniedCountPermitMeansNoReservationAndNoGeneration() {
        assertTrue("host JNI missing or older than the Core sources", hostJniCurrent())
        val r = run { op -> op != "cloud_token_count_upper" }
        assertTrue(r.sdk.measured.isEmpty()); assertTrue(r.sdk.generated.isEmpty())
        assertEquals(listOf("cloud_token_count_upper"), r.asked)
        assertFalse("no reservation effect: ${r.effectKinds}", "reserve_attempts" in r.effectKinds)
        assertFalse("invoke_sdk" in r.effectKinds)
        assertEquals(0L, r.ledger["reserved"]); assertEquals(0L, r.ledger["committed"]); assertEquals(0L, r.ledger["logicalCalls"])
        assertEquals("failed", r.out["coreStatus"])
        assertEquals("sdk_input_measurement_failed", r.view["reason"])
        assertEquals("permission_denied", ((r.state["hostFailures"] as List<*>).single() as Map<*, *>)["error"])
    }

    @Test fun deniedGenerationPermitConsumesNoGenerationAndKeepsTheVerifiedNoDispatch() {
        assertTrue("host JNI missing or older than the Core sources", hostJniCurrent())
        val r = run { op -> op != "cloud_generation" }
        assertEquals(listOf("plan"), r.sdk.measured)
        assertTrue(r.sdk.generated.isEmpty())
        assertEquals(listOf("cloud_token_count_upper", "cloud_generation"), r.asked)
        assertEquals(0L, r.ledger["committed"]); assertEquals(0L, r.ledger["unknown"]); assertEquals(0L, r.ledger["reserved"])
        assertEquals("failed", r.out["coreStatus"])
        assertEquals("sdk_unknown", r.view["reason"])
    }
}
