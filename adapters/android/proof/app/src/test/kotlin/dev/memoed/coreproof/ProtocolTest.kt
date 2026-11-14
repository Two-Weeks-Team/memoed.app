package dev.memoed.coreproof

import dev.memoed.coreproof.TestFixtures.T
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    private class Wire(input: String) {
        val out = ByteArrayOutputStream()
        val io = LineIO(ByteArrayInputStream(input.toByteArray(Charsets.UTF_8)), out)
        fun lines() = out.toString(Charsets.UTF_8).split('\n').filter { it.isNotEmpty() }.map { StrictJson.parse(it) as Map<*, *> }
    }
    private class CountingRunner(val reply: Map<String, Any?> = linkedMapOf("kind" to "result", "coreStatus" to "completed")) : ProofRunner {
        val runs = AtomicInteger()
        var permits: PermitGate? = null
        override suspend fun run(config: ProofConfig, permits: PermitGate): Map<String, Any?> { runs.incrementAndGet(); this.permits = permits; return reply }
    }
    private fun configLine() = StrictJson.write(TestFixtures.config()) + "\n"

    @Test fun boundedLineReaderRejectsOversizeAndEof() {
        val big = Wire("x".repeat(10) + "\n")
        try { big.io.readLine(9, 1000); fail() } catch (e: ProtocolError) { assertEquals("line_too_long", e.code) }
        try { Wire("no newline").io.readLine(100, 1000); fail() } catch (e: ProtocolError) { assertEquals("eof", e.code) }
        assertArrayEquals("ok".toByteArray(), Wire("ok\r\n").io.readLine(100, 1000))
    }
    @Test fun foreignPeerIsRefusedBeforeReadingConfig() = runBlocking {
        val runner = CountingRunner(); val gate = ProofSessionGate(); val w = Wire(configLine())
        assertFalse(ProofSession(gate, runner, { T }).serve(w.io, 10_123))
        assertEquals("peer_not_allowed", w.lines().single()["code"])
        assertEquals(0, runner.runs.get()); assertFalse(gate.consumed)
    }
    @Test fun rejectedConfigDoesNotConsumeTheSingleRunAndAcceptedConfigDoes() = runBlocking {
        val runner = CountingRunner(); val gate = ProofSessionGate(); val session = ProofSession(gate, runner, { T })
        val bad = Wire("{}\n")
        assertFalse(session.serve(bad.io, 2000))
        assertEquals("config_fields", bad.lines().single()["code"])
        val good = Wire(configLine())
        assertTrue(session.serve(good.io, 2000))
        val result = good.lines().single()
        assertEquals("result", result["kind"]); assertEquals(emptyList<Any>(), result["permits"])
        val again = Wire(configLine())
        assertFalse(session.serve(again.io, 2000))
        assertEquals("session_already_used", again.lines().single()["code"])
        assertEquals(1, runner.runs.get())
        // Nothing written back may contain a secret value.
        for (w in listOf(bad, good, again)) {
            val text = w.out.toString(Charsets.UTF_8)
            assertFalse(text.contains(TestFixtures.FAKE_KEY)); assertFalse(text.contains(TestFixtures.FAKE_TOKEN)); assertFalse(text.contains(TestFixtures.FAKE_TOKEN_2))
        }
    }
    @Test fun runnerFailureReportsATypeNameNotAMessage() = runBlocking {
        val runner = object : ProofRunner {
            override suspend fun run(config: ProofConfig, permits: PermitGate): Map<String, Any?> =
                throw IllegalArgumentException("leak " + config.apiKey)
        }
        val w = Wire(configLine())
        assertTrue(ProofSession(ProofSessionGate(), runner, { T }).serve(w.io, 0))
        val line = w.out.toString(Charsets.UTF_8)
        assertEquals("runner_IllegalArgumentException", w.lines().single()["code"])
        assertFalse(line.contains(TestFixtures.FAKE_KEY))
    }
    @Test fun permitChannelAcceptsOnlyTheExactReplyAndFailsClosed() = runBlocking {
        val recorded = mutableListOf<Pair<String, Boolean>>()
        fun channel(reply: String) = Wire(reply).let { w -> w to SocketPermitChannel(w.io, T + 10_000, { T }) { op, ok, _ -> recorded += op to ok } }
        val (w1, yes) = channel("{\"permitted\":true}\n")
        assertTrue(yes.request("cloud_generation"))
        assertEquals(mapOf("kind" to "permit", "operation" to "cloud_generation"), w1.lines().single())
        assertFalse(channel("{\"permitted\":false}\n").second.request("cloud_token_count_upper"))
        val (_, extra) = channel("{\"permitted\":true,\"note\":1}\n{\"permitted\":true}\n")
        assertFalse(extra.request("cloud_generation"))
        assertFalse("a malformed reply breaks the channel", extra.request("cloud_generation"))
        assertFalse(channel("").second.request("cloud_generation"))
        val (wExpired, expired) = Wire("{\"permitted\":true}\n").let { w -> w to SocketPermitChannel(w.io, T, { T }) { _, _, _ -> } }
        assertFalse(expired.request("cloud_generation")); assertTrue(wExpired.lines().isEmpty())
        assertEquals(listOf("cloud_generation" to true, "cloud_token_count_upper" to false, "cloud_generation" to false,
            "cloud_generation" to false, "cloud_generation" to false), recorded)
    }
}
