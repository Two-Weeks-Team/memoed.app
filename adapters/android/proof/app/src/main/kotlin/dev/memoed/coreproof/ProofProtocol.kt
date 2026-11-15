package dev.memoed.coreproof

import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicBoolean

class ProtocolError(val code: String) : Exception(code) {
    override fun fillInStackTrace(): Throwable = this
}

/** Newline-delimited JSON over the loopback/ADB-private socket. `timeoutMs` bounds the
 * whole line: SO_TIMEOUT applies per read, so each read gets only the time left and a
 * peer sending one byte at a time cannot stretch a line past the bound. */
class LineIO(
    private val input: InputStream,
    private val output: OutputStream,
    private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
    private val setReadTimeoutMs: (Int) -> Unit = {},
) {
    fun readLine(maxBytes: Int, timeoutMs: Int): ByteArray {
        val deadline = clock() + timeoutMs.coerceAtLeast(1)
        val buffer = java.io.ByteArrayOutputStream()
        while (true) {
            val left = deadline - clock()
            if (left <= 0) throw ProtocolError("read_timeout_or_closed")
            setReadTimeoutMs(left.coerceAtMost(Int.MAX_VALUE.toLong()).toInt())
            val b = try { input.read() } catch (_: java.io.IOException) { throw ProtocolError("read_timeout_or_closed") }
            if (clock() >= deadline) throw ProtocolError("read_timeout_or_closed")
            if (b < 0) throw ProtocolError("eof")
            if (b == '\n'.code) return buffer.toByteArray().let { if (it.isNotEmpty() && it.last() == '\r'.code.toByte()) it.copyOf(it.size - 1) else it }
            if (buffer.size() >= maxBytes) throw ProtocolError("line_too_long")
            buffer.write(b)
        }
    }
    @Synchronized fun writeLine(json: String) {
        // Android LocalSocket's SO_TIMEOUT also changes the send timeout. A
        // near-deadline read must not leave the final result with a 1ms write.
        setReadTimeoutMs(10_000)
        output.write(json.toByteArray(Charsets.UTF_8)); output.write('\n'.code); output.flush()
    }
}

fun interface PermitGate { suspend fun request(operation: String): Boolean }

/** Bounded proof guard, not a product feature: before each cloud token count / cloud
 * generation the app asks the parent and waits. Anything malformed means "denied". */
class SocketPermitChannel(
    private val io: LineIO,
    private val deadlineMs: Long,
    private val clock: () -> Long,
    private val record: (operation: String, permitted: Boolean, atMs: Long) -> Unit,
) : PermitGate {
    private val lock = kotlinx.coroutines.sync.Mutex()
    private var broken = false
    override suspend fun request(operation: String): Boolean = lock.withLockCompat {
        require(operation in OPERATIONS) { "unknown_operation" }
        val decision = if (broken) false else try {
            val left = deadlineMs - clock()
            if (left <= 0) false else {
                io.writeLine(StrictJson.write(linkedMapOf("kind" to "permit", "operation" to operation)))
                val reply = StrictJson.parse(String(io.readLine(4096, minOf(left, 60_000L).toInt()), Charsets.UTF_8))
                if (!(reply is Map<*, *> && reply.keys == setOf("permitted") && reply["permitted"] is Boolean)) { broken = true; false }
                // A well-formed answer that arrives at/after the absolute deadline is a denial.
                else if (clock() >= deadlineMs) false
                else reply["permitted"] as Boolean
            }
        } catch (_: Exception) { broken = true; false }
        record(operation, decision, clock())
        decision
    }
    companion object { val OPERATIONS = setOf("cloud_token_count_upper", "cloud_generation") }
}

private suspend fun <T> kotlinx.coroutines.sync.Mutex.withLockCompat(block: suspend () -> T): T {
    lock(); try { return block() } finally { unlock() }
}

/** Bounds the proof listener. A refused peer never uses one of the config attempts, and
 * both counters are finite, so failed connections cannot keep it open forever. Returns
 * null to keep listening, otherwise the reason the listener closes. */
class ListenerBudget(private val maxConfigAttempts: Int = 4, private val maxRefusedPeers: Int = 16) {
    private var configAttempts = 0
    private var refusedPeers = 0
    fun afterConnection(consumed: Boolean, peerAllowed: Boolean): String? = when {
        consumed -> "session_used"
        !peerAllowed -> if (++refusedPeers >= maxRefusedPeers) "refused_peer_limit" else null
        else -> if (++configAttempts >= maxConfigAttempts) "config_attempt_limit" else null
    }
}

/** One accepted configuration per process. A rejected config does not consume it. */
class ProofSessionGate {
    private val used = AtomicBoolean(false)
    fun tryAcquire(): Boolean = used.compareAndSet(false, true)
    val consumed: Boolean get() = used.get()
}

interface ProofRunner {
    suspend fun run(config: ProofConfig, permits: PermitGate): Map<String, Any?>
}

/** ADB forwards localabstract connections from adbd (uid shell=2000); root is allowed
 * for rooted test devices. Any other local app is refused before reading a byte. */
val ALLOWED_PEER_UIDS = setOf(0, 2000)

class ProofSession(
    private val gate: ProofSessionGate,
    private val runner: ProofRunner,
    private val clock: () -> Long = System::currentTimeMillis,
    private val status: (String) -> Unit = {},
) {
    /** Returns true when the gate was consumed (an SDK-facing run was attempted). */
    suspend fun serve(io: LineIO, peerUid: Int): Boolean {
        fun error(code: String) = io.writeLine(StrictJson.write(linkedMapOf("kind" to "error", "code" to code)))
        if (peerUid !in ALLOWED_PEER_UIDS) { status("Rejected: peer not allowed"); error("peer_not_allowed"); return false }
        if (gate.consumed) { error("session_already_used"); return false }
        val config = try {
            ProofConfigParser.parse(io.readLine(ProofConfigParser.MAX_BYTES, 15_000), clock())
        } catch (e: ConfigRejected) { status("Config rejected: " + e.code); error(e.code); return false }
        catch (e: ProtocolError) { status("Config rejected: " + e.code); error(e.code); return false }
        if (!gate.tryAcquire()) { error("session_already_used"); return false }
        status("Running proof session")
        val permits = mutableListOf<Map<String, Any?>>()
        val channel = SocketPermitChannel(io, config.absoluteDeadlineMs, clock) { op, ok, at ->
            synchronized(permits) { permits.add(linkedMapOf("operation" to op, "permitted" to ok, "atMs" to at)) }
        }
        val result = LinkedHashMap<String, Any?>(try {
            runner.run(config, channel)
        } catch (e: Exception) {
            linkedMapOf("kind" to "error", "code" to "runner_" + failureType(e))
        })
        result["permits"] = synchronized(permits) { permits.toList() }
        status(if (result["kind"] == "result") "Finished: " + (result["coreStatus"] ?: "unknown") else "Failed: " + result["code"])
        io.writeLine(StrictJson.write(result))
        return true
    }
}

/** A type name only; never an exception message (which may contain request data). */
fun failureType(e: Throwable): String = (e.javaClass.simpleName.ifEmpty { "anonymous" }).take(64)
