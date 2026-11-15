package dev.memoed.coreproof

import example.memoed.MemoedExecutionContext
import example.memoed.MemoedJournal
import example.memoed.MemoedPorts
import example.memoed.MemoedRuntime
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** The official SDK port as seen by the dispatcher. No task order, fallback, consent
 * or budget decision lives behind this interface; those arrive as Rust effects. */
interface SdkBridge {
    val sdkVersion: String
    /** True while the pinned port still performs countTokens inside invoke(). */
    val countsInsideInvoke: Boolean
    /** Rust measure_input → the SDK port's measure(effect). Null = the pinned SDK port
     * has no such method yet; the run is then reported as unintegrated. */
    val measure: (suspend (effect: String) -> String)?
    suspend fun invoke(effect: String, checkInput: suspend (String) -> String): String
}

/** In-memory CAS/claim journal for one proof run. Outcomes keep the SDK result,
 * measurements and raw model text apart from the request carried in Core state.
 * Not durable: a process death ends the proof (no replay). */
class MemoryJournal : MemoedJournal {
    private var revision = 0L
    private var saved: String? = null
    private val claims = HashSet<String>()
    private val outcomes = ArrayList<Pair<String, String>>()
    private val lock = Any()
    override suspend fun commit(expectedRevision: Long, result: String): Boolean = synchronized(lock) {
        if (expectedRevision != revision) return false
        val next = (StrictJson.parse(result) as Map<*, *>)["state"].let { (it as Map<*, *>)["revision"] as Long }
        if (next != expectedRevision + 1) return false
        revision = next; saved = result; true
    }
    override suspend fun claim(effectId: String, expectedRevision: Long): Boolean = synchronized(lock) {
        val state=saved?.let { (StrictJson.parse(it) as Map<*, *>)["state"] as Map<*, *> } ?: return@synchronized false
        state["revision"]==expectedRevision && (state["pending"] as? Map<*, *>)?.get("id")==effectId && claims.add(effectId)
    }
    override suspend fun recordOutcome(effect: String, event: String) { synchronized(lock) { outcomes.add(effect to event) } }
    override suspend fun load(runId: String): String? = synchronized(lock) { saved }
    /** Recorded event for the exact effect id and kind (latest wins), so a claimed effect
     * whose outcome was recorded is re-applied once instead of re-executed. */
    override suspend fun loadOutcome(effectId: String, kind: String): String? = synchronized(lock) {
        outcomes.lastOrNull { (effect, _) ->
            val e = runCatching { StrictJson.parse(effect) as? Map<*, *> }.getOrNull()
            e != null && e["id"] == effectId && e["kind"] == kind
        }?.second
    }
    fun outcomes(): List<Pair<String, String>> = synchronized(lock) { outcomes.toList() }
}

/** Effect handler. Authority, reservation, read and commit effects are answered by
 * clearly synthetic local ports built from the fixture; they are not a Firebase server
 * lease, reservation or Store. Only invoke_sdk / measure_input reach the real SDK. */
class ProofDispatcher(
    private val spec: Map<*, *>,
    private val sdk: SdkBridge,
    private val permits: PermitGate,
    private val clock: () -> Long,
    private val note: (effectId: String, type: String, detail: Map<String, Any?>) -> Unit,
) : MemoedPorts {
    private var receipts = 0
    override suspend fun authority(): String {
        val scope = spec["scope"] as Map<*, *>
        val lease = spec["lease"] as Map<*, *>
        return StrictJson.write(linkedMapOf(
            "ownerId" to spec["ownerId"], "scopeDigest" to scope["digest"], "epoch" to scope["epoch"],
            "sourceRevision" to scope["sourceRevision"], "cloudAi" to scope["cloudAi"], "sync" to scope["sync"],
            "share" to scope["share"], "deleted" to false, "observedAtMs" to clock(),
            "leaseGeneration" to lease["generation"], "serverSequence" to scope["serverSequence"],
            "sourceVersions" to (scope["sourceVersions"] ?: emptyList<Any>())))
    }

    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
        val e = StrictJson.parse(effect) as Map<*, *>
        val id = e["id"] as String
        fun event(vararg fields: Pair<String, Any?>) = StrictJson.write(linkedMapOf<String, Any?>(*fields))
        return when (val kind = e["kind"] as String) {
            "refresh_authority" -> event("type" to "authority_refreshed", "effectId" to id)
            "reserve_attempts" -> event("type" to "reservation_committed", "effectId" to id, "receiptId" to "synthetic-local-reservation-" + (++receipts))
            "measure_input" -> {
                val measure = sdk.measure
                if (measure == null) {
                    note(id, "measure_input_unintegrated", linkedMapOf("sdkVersion" to sdk.sdkVersion))
                    event("type" to "effect_failed", "effectId" to id, "error" to "unavailable")
                } else if (needsCloud(e) && !permits.request("cloud_token_count_upper")) {
                    note(id, "permit_denied", linkedMapOf("operation" to "cloud_token_count_upper"))
                    event("type" to "effect_failed", "effectId" to id, "error" to "permission_denied")
                } else measure(effect)
            }
            "invoke_sdk" -> {
                if (sdk.countsInsideInvoke && needsCloud(e) && !permits.request("cloud_token_count_upper")) {
                    note(id, "permit_denied", linkedMapOf("operation" to "cloud_token_count_upper"))
                    event("type" to "sdk_failed", "effectId" to id, "error" to "permission_denied", "noDispatchVerified" to true)
                } else sdk.invoke(effect, context.checkInput)
            }
            "read_tool" -> {
                val command = e["command"] as Map<*, *>
                val wanted = (command["sources"] as List<*>).map { (it as Map<*, *>)["originalId"] }.toSet()
                val records = ((spec["records"] as? List<*>) ?: emptyList<Any>()).filter { ((it as Map<*, *>)["original"] as Map<*, *>)["id"] in wanted }
                event("type" to "host_completed", "effectId" to id, "success" to true, "receiptId" to "synthetic-local-read-" + (++receipts), "records" to records)
            }
            "commit_artifact" -> event("type" to "host_completed", "effectId" to id, "success" to true, "receiptId" to "synthetic-local-commit-" + (++receipts), "records" to emptyList<Any>())
            // The in-flight SDK coroutine is cancelled by MemoedRuntime itself.
            "cancel_operation", "release_reservation" -> event("type" to "cleanup_finished", "effectId" to id, "success" to true)
            else -> {
                note(id, "unsupported_synthetic_effect", linkedMapOf("kind" to kind))
                event("type" to "host_completed", "effectId" to id, "success" to false, "receiptId" to "synthetic-local-unsupported", "records" to emptyList<Any>())
            }
        }
    }

    companion object {
        fun needsCloud(effect: Map<*, *>): Boolean {
            val request = effect["request"] as? Map<*, *>
            val mode = (request?.get("mode") ?: effect["mode"]) as? String
            return mode != "only_on_device"
        }
    }
}

/** One bounded run of the generic Kotlin MemoedRuntime against the actual Rust core. */
class ProofExecution(
    private val core: (String) -> String,
    private val sdk: SdkBridge,
    private val permits: PermitGate,
    private val config: ProofConfig,
    private val clock: () -> Long,
) {
    suspend fun execute(): Map<String, Any?> {
        val journal = MemoryJournal()
        val notes = ArrayList<Map<String, Any?>>()
        val spec = StrictJson.parse(config.specJson) as Map<*, *>
        val dispatcher = ProofDispatcher(spec, sdk, permits, clock) { id, type, detail ->
            synchronized(notes) { notes.add(linkedMapOf("effectId" to id, "type" to type, "detail" to detail, "atMs" to clock())) }
        }
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val runtime = MemoedRuntime(core, dispatcher, journal, scope, clock = clock)
        var failure: String? = null
        var timedOut = false
        try {
            runtime.start(config.specJson, config.configurationJson)
            val left = config.absoluteDeadlineMs - clock()
            val finished = if (left > 0) withTimeoutOrNull(left) { runtime.run(); true } else null
            if (finished == null) {
                timedOut = true
                withContext(NonCancellable) { withTimeoutOrNull(10_000) { runtime.cancel() } }
            }
        } catch (e: Exception) {
            failure = "runtime_" + sanitizedCode(e)
        } finally {
            scope.cancel()
        }
        val snapshot = runtime.snapshot()?.let { StrictJson.parse(it) }
        val view = (snapshot as? Map<*, *>)?.get("view") as? Map<*, *>
        return linkedMapOf(
            "kind" to "result",
            "result" to snapshot,
            "outcomes" to journal.outcomes().map { (effect, event) -> outcome(effect, event) },
            "hostNotes" to synchronized(notes) { notes.toList() },
            "coreStatus" to (view?.get("status") ?: "not_started"),
            "failure" to failure,
            "absoluteDeadlineReached" to timedOut,
            "authority" to "SYNTHETIC LOCAL; actual Android SDK only",
            "platform" to "android",
            "sdkVersion" to sdk.sdkVersion,
            "sessionId" to config.sessionId,
        )
    }

    companion object {
        /** Core/runtime error codes are short identifiers; anything else is withheld. */
        fun sanitizedCode(e: Throwable): String {
            val m = e.message
            return if (m != null && Regex("^[A-Za-z_]{1,64}$").matches(m)) m else failureType(e)
        }
        /** Keeps the raw SDK event (output text, usage, measurements) but stores the
         * request only by reference; the full request remains in Core state. */
        fun outcome(effect: String, event: String): Map<String, Any?> {
            val e = runCatching { StrictJson.parse(effect) as Map<*, *> }.getOrNull()
            val ev = runCatching { StrictJson.parse(event) as Map<*, *> }.getOrNull()
            val effectRef = linkedMapOf<String, Any?>("id" to e?.get("id"), "kind" to e?.get("kind"))
            e?.get("task")?.let { effectRef["task"] = it }
            e?.get("mode")?.let { effectRef["mode"] = it }
            val stored = LinkedHashMap<String, Any?>()
            if (ev == null) stored["unparsed"] = true else for ((k, v) in ev) {
                if (k == "request" && v is Map<*, *>) {
                    stored["requestPayloadSha256"] = ((v["payload"] as? Map<*, *>)?.get("sha256"))
                } else stored[k as String] = v
            }
            return linkedMapOf("effect" to effectRef, "event" to stored)
        }
    }
}
