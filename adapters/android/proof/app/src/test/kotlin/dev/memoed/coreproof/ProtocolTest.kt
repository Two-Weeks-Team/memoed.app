package dev.memoed.coreproof

import dev.memoed.coreproof.TestFixtures.T
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ProtocolTest {
    @Test fun resultWriteResetsTheTimeoutLeftByARead() {
        var socketTimeout=0
        val output=object:ByteArrayOutputStream() {
            override fun write(b:Int) {assertEquals(10_000,socketTimeout);super.write(b)}
            override fun write(b:ByteArray,off:Int,len:Int) {assertEquals(10_000,socketTimeout);super.write(b,off,len)}
        }
        val io=LineIO(ByteArrayInputStream("ok\n".toByteArray()),output,{0}) {socketTimeout=it}
        assertArrayEquals("ok".toByteArray(),io.readLine(16,1));assertEquals(1,socketTimeout)
        io.writeLine("{}");assertEquals("{}\n",output.toString(Charsets.UTF_8))
    }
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
    /** A peer that sends one byte per [delayMs]; each single read stays short. */
    private class SlowStream(text: String, private val delayMs: Long, private val tick: () -> Unit = {}) : java.io.InputStream() {
        private val bytes = text.toByteArray(Charsets.UTF_8); private var at = 0
        override fun read(): Int { if (at >= bytes.size) return -1; Thread.sleep(delayMs); tick(); return bytes[at++].toInt() and 0xff }
    }
    @Test fun aSlowPeerCannotStretchOneLineBeyondItsTotalTimeout() {
        val timeouts = mutableListOf<Int>()
        val io = LineIO(SlowStream("x".repeat(12) + "\n", 40), ByteArrayOutputStream()) { timeouts += it }
        try { io.readLine(100, 150); fail("a 480 ms line passed a 150 ms bound") } catch (e: ProtocolError) { assertEquals("read_timeout_or_closed", e.code) }
        // Every read gets only the remaining time, never the full bound again.
        assertTrue(timeouts.size > 1); assertTrue(timeouts.zipWithNext().all { (a, b) -> b <= a })
    }
    @Test fun aPermitArrivingAfterTheAbsoluteDeadlineIsDenied() = runBlocking {
        var now = 0L
        val reply = "{\"permitted\":true}\n"
        val io = LineIO(SlowStream(reply, 0) { now += 300 }, ByteArrayOutputStream())
        val records = mutableListOf<Triple<String, Boolean, Long>>()
        val channel = SocketPermitChannel(io, 1_000, { now }) { op, ok, at -> records += Triple(op, ok, at) }
        assertFalse(channel.request("cloud_generation"))
        assertEquals(false, records.single().second)
    }
    @Test fun refusedPeersDoNotUseConfigAttemptsAndTheListenerStillCloses() {
        val budget = ListenerBudget(maxConfigAttempts = 4, maxRefusedPeers = 16)
        repeat(15) { assertNull(budget.afterConnection(consumed = false, peerAllowed = false)) }
        repeat(3) { assertNull(budget.afterConnection(consumed = false, peerAllowed = true)) }
        assertEquals("config_attempt_limit", budget.afterConnection(consumed = false, peerAllowed = true))
        val refused = ListenerBudget(maxConfigAttempts = 4, maxRefusedPeers = 16)
        repeat(15) { refused.afterConnection(consumed = false, peerAllowed = false) }
        assertEquals("refused_peer_limit", refused.afterConnection(consumed = false, peerAllowed = false))
        assertEquals("session_used", ListenerBudget().afterConnection(consumed = true, peerAllowed = true))
    }
    @Test fun aNewlineReturnedAfterTheLineDeadlineIsRejected() {
        var now=0L
        val stream=object:java.io.InputStream() {override fun read():Int {now=1001;return '\n'.code}}
        val io=LineIO(stream,ByteArrayOutputStream(),clock={now})
        try {io.readLine(100,1000);fail("newline arrived after the absolute line deadline")}
        catch(e:ProtocolError){assertEquals("read_timeout_or_closed",e.code)}
    }

}
