package example.memoed

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

/** Atomic Store + outbox contract; claims must survive process restarts. */
interface MemoedJournal {
    suspend fun commit(expectedRevision: Long, result: String): Boolean
    suspend fun claim(effectId: String, expectedRevision: Long): Boolean
    suspend fun recordOutcome(effect: String, event: String)
    suspend fun load(runId: String): String?
    suspend fun loadOutcome(effectId: String, kind: String): String?
}
data class MemoedExecutionContext(val checkInput: suspend (String) -> String)
interface MemoedPorts {
    suspend fun authority(): String
    suspend fun execute(effect: String, context: MemoedExecutionContext): String
}
/** The host serializes transport only. Rust owns all task/routing decisions. */
class MemoedRuntime(
    private val core: (String) -> String,
    private val ports: MemoedPorts,
    private val journal: MemoedJournal,
    private val scope: CoroutineScope,
    private val onView: (String) -> Unit = {},
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val mutex = Mutex()
    private var current: JSONObject? = null
    private val operations = mutableMapOf<String, Deferred<String>>()
    suspend fun checkInput(measurement: String): String = mutex.withLock {
        val state=current?.getJSONObject("state") ?: error("RUN_NOT_STARTED")
        val snapshot=authority()
        val measured=org.json.JSONArray(measurement)
        val admission=response(JSONObject().put("schemaVersion",1).put("operation","runtime_input_admission")
            .put("state",state).put("expectedRevision",state.getLong("revision")).put("nowMs",clock()).put("authority",snapshot).put("measurements",measured))
        admission.toString()
    }
    suspend fun snapshot(): String? = mutex.withLock { current?.toString() }
    suspend fun view(): String? = mutex.withLock { current?.getJSONObject("view")?.toString() }
    private fun freshCopy(value: JSONObject) = JSONObject(value.toString())
    private suspend fun authority(): JSONObject = try { JSONObject(ports.authority()) } catch (_: Exception) {
        JSONObject().put("ownerId", "").put("scopeDigest", "").put("epoch", 0)
            .put("sourceRevision", 0).put("cloudAi", false).put("sync", false)
            .put("share", false).put("deleted", true).put("observedAtMs", clock())
            .put("leaseGeneration", 0).put("serverSequence", 0).put("sourceVersions", org.json.JSONArray())
    }
    private fun response(request: JSONObject): JSONObject {
        val response = JSONObject(core(request.toString()))
        check(response.optBoolean("ok")) { response.optJSONObject("error")?.optString("code") ?: "INVALID_CORE_RESPONSE" }
        return response.getJSONObject("result")
    }
    private suspend fun accept(result: JSONObject, expected: Long, allowUnchanged: Boolean = false): String {
        if (!(allowUnchanged && result.getJSONObject("state").getLong("revision") == expected))
            check(journal.commit(expected, result.toString())) { "STATE_CAS_CONFLICT" }
        current = freshCopy(result)
        val view=result.getJSONObject("view").toString();onView(view);return view
    }
    suspend fun start(spec: String, configuration: String): String = mutex.withLock {
        check(current == null) { "RUN_ALREADY_STARTED" }
        accept(response(JSONObject().put("schemaVersion", 1).put("operation", "runtime_begin")
            .put("spec", JSONObject(spec)).put("configuration", JSONObject(configuration))), 0)
    }
    suspend fun restore(runId: String) = mutex.withLock {
        check(current == null) { "RUN_ALREADY_STARTED" }
        val loaded = journal.load(runId) ?: error("RUN_NOT_FOUND")
        val value = JSONObject(loaded)
        check(value.getJSONObject("state").getJSONObject("spec").getString("runId") == runId) { "RUN_ID_MISMATCH" }
        val expected=value.getJSONObject("state").getLong("revision")
        val snapshot=authority()
        accept(response(JSONObject().put("schemaVersion",1).put("operation","runtime_restore")
            .put("state",value.getJSONObject("state")).put("expectedRevision",expected)
            .put("nowMs",clock()).put("authority",snapshot)),expected,true)
    }
    suspend fun refresh(): String {
        val view=refreshState()
        return run() ?: view
    }
    private suspend fun refreshState(): String = mutex.withLock {
        val previous=current?.getJSONObject("state") ?: error("RUN_NOT_STARTED")
        val hidden=response(JSONObject().put("schemaVersion",1).put("operation","runtime_withhold_view").put("state",previous))
        current!!.put("view",hidden);onView(hidden.toString())
        val identity=previous.getJSONObject("spec")
        val loaded=journal.load(identity.getString("runId")) ?: error("RUN_NOT_FOUND")
        val state=JSONObject(loaded).getJSONObject("state");val spec=state.getJSONObject("spec")
        check(spec.getString("runId")==identity.getString("runId") && spec.getString("ownerId")==identity.getString("ownerId")) { "RUN_ID_MISMATCH" }
        check(state.getLong("revision")>=previous.getLong("revision")) { "JOURNAL_REVISION_ROLLBACK" }
        val expected=state.getLong("revision");val snapshot=authority()
        accept(response(JSONObject().put("schemaVersion",1).put("operation","runtime_restore")
            .put("state",state).put("expectedRevision",expected).put("nowMs",clock()).put("authority",snapshot)),expected,true)
    }
    private suspend fun advance(event: JSONObject): String {
        val state = current?.getJSONObject("state") ?: error("RUN_NOT_STARTED")
        val expected = state.getLong("revision")
        val snapshot = authority()
        return accept(response(JSONObject().put("schemaVersion", 1).put("operation", "runtime_advance")
            .put("state", state).put("expectedRevision", expected).put("nowMs", clock())
            .put("authority", snapshot).put("event", event)), expected, true)
    }
    suspend fun send(event: String): String = mutex.withLock { advance(JSONObject(event)) }
    private data class Started(val completion: Deferred<Boolean>)
    suspend fun step(): Boolean {
        val recovered = mutex.withLock {
            val effect = current?.getJSONObject("state")?.optJSONObject("pending") ?: return@withLock false
            val id = effect.getString("id")
            if (operations.containsKey(id)) return@withLock false
            val event = journal.loadOutcome(id, effect.getString("kind")) ?: return@withLock false
            advance(JSONObject(event)); true
        }
        if (recovered) return true
        val started = mutex.withLock {
            val state = current?.getJSONObject("state") ?: return@withLock null
            if (state.isNull("pending")) return@withLock null
            val expected = state.getLong("revision")
            val snapshot = authority()
            val checked = response(JSONObject().put("schemaVersion", 1).put("operation", "runtime_prepare_effect")
                .put("state", state).put("expectedRevision", expected).put("nowMs", clock()).put("authority", snapshot))
            if (checked.getJSONObject("state").getLong("revision") != expected) accept(checked, expected)
            val effect = checked.optJSONObject("effect") ?: return@withLock null
            val id = effect.getString("id")
            if (operations.containsKey(id) || !journal.claim(id,checked.getJSONObject("state").getLong("revision"))) return@withLock null
            if (effect.getString("kind") == "cancel_operation") operations[effect.getString("targetEffectId")]?.cancel()
            val encoded = effect.toString()
            val task = scope.async(start = CoroutineStart.LAZY) { ports.execute(encoded, MemoedExecutionContext { checkInput(it) }) }
            operations[id] = task
            // Both I/O and its completion collector belong to the host scope.
            // Cancelling a UI waiter must not invent an effect failure or lose
            // a later SDK result/reservation receipt.
            val completion = scope.async(start = CoroutineStart.LAZY) {
                val event = try { task.await() } catch (_: Exception) {
                    JSONObject().put("type", "effect_failed").put("effectId", id).put("error", "unknown").toString()
                }
                withContext(NonCancellable) {
                    journal.recordOutcome(encoded, event)
                    mutex.withLock {
                        operations.remove(id)
                        if (current?.getJSONObject("state")?.optJSONObject("pending")?.optString("id") == id || JSONObject(event).optString("type") == "reservation_committed") advance(JSONObject(event))
                    }
                }
                true
            }
            task.start(); completion.start()
            Started(completion)
        } ?: return false
        return started.completion.await()
    }
    suspend fun run(): String? {
        repeat(64) { if (!step()) return view() }
        error("HOST_PUMP_LIMIT")
    }
    suspend fun cancel(): String? {
        send(JSONObject().put("type", "cancel").toString())
        return run()
    }
}
