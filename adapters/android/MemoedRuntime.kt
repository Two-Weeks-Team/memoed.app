package example.memoed

import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.security.MessageDigest

/** Atomic Store + outbox contract; claims must survive process restarts. */
interface MemoedJournal {
    suspend fun commit(expectedRevision: Long, result: String): Boolean
    suspend fun claim(effectId: String, expectedRevision: Long): Boolean
    suspend fun recordOutcome(effect: String, event: String)
    suspend fun load(runId: String): String?
    suspend fun loadOutcome(effectId: String, kind: String): String?
}
data class MemoedExecutionContext(val checkInput: suspend (String) -> String)
class MemoedAuthorityException(val code: String) : IllegalStateException(code)

interface MemoedPorts {
    suspend fun authority(): String
    suspend fun execute(effect: String, context: MemoedExecutionContext): String
    suspend fun registerPttQuery(change: String): String = error("PTT_QUERY_AUTHORITY_UNAVAILABLE")
}
/** The host serializes transport only. Rust owns all task/routing decisions. */
enum class MemoedEngine { WORKFLOW, COLLECTION, SOURCE, SOURCE_TRANSFER }
class MemoedRuntime(
    private val core: (String) -> String,
    private val ports: MemoedPorts,
    private val journal: MemoedJournal,
    private val scope: CoroutineScope,
    private val engine: MemoedEngine = MemoedEngine.WORKFLOW,
    clockDomain: String? = null,
    private val onView: (String) -> Unit = {},
    clock: (() -> Long)? = null,
) {
    private val clock: () -> Long = clock ?: if(engine!=MemoedEngine.WORKFLOW) throw IllegalArgumentException("COLLECTION_MONOTONIC_CLOCK_REQUIRED") else System::currentTimeMillis
    private val effectClockDomain: String? = if(engine!=MemoedEngine.WORKFLOW) requireNotNull(clockDomain) {"COLLECTION_CLOCK_DOMAIN_REQUIRED"} else clockDomain
    private val mutex = Mutex()
    private var current: JSONObject? = null
    private val operations = mutableMapOf<String, Job>()
    private var unrecordedCollectionStoreFailure: Pair<String, String>? = null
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
        if(engine==MemoedEngine.SOURCE) JSONObject().put("ownerId","").put("sourceId","").put("rowRevision",0).put("contentRevision",0).put("sourceEpoch",0).put("deleted",true).put("observedAtMs",clock())
        else if(engine==MemoedEngine.SOURCE_TRANSFER) JSONObject().put("ownerId","").put("scopeDigest","").put("consentEpoch",0).put("sourceVersions",org.json.JSONArray()).put("sync",false).put("share",false).put("cloudAi",false).put("revoked",true).put("observedAtMs",clock()).put("serverSequence",0)
        else if(engine==MemoedEngine.COLLECTION) JSONObject().put("ownerId","").put("scopeDigest","").put("permissionEpoch",0).put("targets",org.json.JSONArray()).put("audioAllowed",false).put("imagesAllowed",false).put("eventsAllowed",false).put("observedAtMs",clock()).put("revoked",true)
        else unavailableWorkflowAuthority()
    }
    private fun unavailableWorkflowAuthority() = JSONObject().put("ownerId", "").put("scopeDigest", "").put("epoch", 0)
        .put("sourceRevision", 0).put("cloudAi", false).put("sync", false)
        .put("share", false).put("deleted", true).put("observedAtMs", clock())
        .put("leaseGeneration", 0).put("serverSequence", 0).put("sourceVersions", org.json.JSONArray())
    private fun response(request: JSONObject): JSONObject {
        if(engine!=MemoedEngine.WORKFLOW) {
            val prefix=when(engine){MemoedEngine.COLLECTION->"collection_";MemoedEngine.SOURCE->"source_";MemoedEngine.SOURCE_TRANSFER->"source_transfer_"}
            val operation=request.getString("operation").replaceFirst("runtime_",prefix)
            request.put("operation",operation);request.remove("configuration")
            if(!operation.endsWith("_withhold_view")&&(engine==MemoedEngine.COLLECTION||!operation.endsWith("_begin")))request.put("clockDomain",effectClockDomain)
        }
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
    suspend fun start(spec: String, configuration: String = "{}"): String = mutex.withLock {
        check(current == null) { "RUN_ALREADY_STARTED" }
        accept(response(JSONObject().put("schemaVersion", 1).put("operation", "runtime_begin")
            .put("spec", JSONObject(spec)).put("configuration", JSONObject(configuration))), 0)
    }
    suspend fun restore(runId: String) = mutex.withLock {
        check(current == null) { "RUN_ALREADY_STARTED" }
        val loaded = journal.load(runId) ?: error("RUN_NOT_FOUND")
        val value = JSONObject(loaded)
        check(value.getJSONObject("state").getJSONObject("spec").getString("runId") == runId) { "RUN_ID_MISMATCH" }
        val state = value.getJSONObject("state")
        val expected = state.getLong("revision")
        val snapshot = if (awaitingFirstPttRegistration(state)) pttAuthority() else authority()
        accept(response(JSONObject().put("schemaVersion",1).put("operation","runtime_restore")
            .put("state",state).put("expectedRevision",expected)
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
        val active=engine==MemoedEngine.COLLECTION || operations.containsKey(state.optJSONObject("pending")?.optString("id"))
        val request=JSONObject().put("schemaVersion",1).put("operation",if(active) "runtime_advance" else "runtime_restore")
            .put("state",state).put("expectedRevision",expected).put("nowMs",clock()).put("authority",snapshot)
        if(active) request.put("event",JSONObject().put("type","tick"))
        accept(response(request),expected,true)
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
    private fun awaitingFirstPttRegistration(state: JSONObject): Boolean {
        if (engine != MemoedEngine.WORKFLOW || state.optInt("stepIndex") != 1 ||
            state.optJSONObject("pending")?.optString("kind") != "refresh_authority") return false
        val spec = state.getJSONObject("spec")
        return spec.optString("kind") == "ptt_goal" && spec.getJSONObject("scope").optBoolean("cloudAi") &&
            state.optString("pttQuery").isNotEmpty()
    }

    private val pttRejections = setOf("stale_query", "stale_lease", "stale_authority", "expired", "authority_denied")

    private suspend fun pttAuthority(): JSONObject = try {
        JSONObject(ports.authority())
    } catch (failure: MemoedAuthorityException) {
        if (failure.code !in pttRejections) throw failure
        unavailableWorkflowAuthority()
    }

    private suspend fun authorityBeforeEffect(state: JSONObject): JSONObject {
        if (!awaitingFirstPttRegistration(state)) return authority()
        val spec = state.getJSONObject("spec")
        val generation = spec.getJSONObject("lease").getLong("generation")
        val owner = spec.getString("ownerId")
        val scopeDigest = spec.getJSONObject("scope").getString("digest")
        fun matches(value: JSONObject) = value.optString("ownerId") == owner &&
            value.optString("scopeDigest") == scopeDigest && value.optLong("leaseGeneration") == generation &&
            value.optBoolean("cloudAi") && !value.optBoolean("deleted", true)

        val query = state.getString("pttQuery")
        val digest = MessageDigest.getInstance("SHA-256").digest(query.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it.toInt() and 255) }
        var snapshot = pttAuthority()
        for (attempt in 0..1) {
            val sequence = snapshot.optLong("serverSequence", -1)
            if (!matches(snapshot) || sequence < 0) return snapshot
            val request = JSONObject().put("runId", spec.getString("runId")).put("leaseGeneration", generation)
                .put("serverSequence", sequence).put("priorQueryDigest", JSONObject.NULL).put("queryDigest", digest)
            val receipt = try {
                JSONObject(ports.registerPttQuery(request.toString()))
            } catch (failure: MemoedAuthorityException) {
                if (failure.code in pttRejections) return snapshot.put("deleted", true)
                if (failure.code != "stale_sequence" || attempt != 0) throw failure
                snapshot = pttAuthority()
                continue
            }
            val registeredSequence = receipt.optLong("serverSequence", -1)
            check(receipt.optString("queryDigest") == digest && registeredSequence >= sequence &&
                receipt.optLong("queryGeneration") > 0) { "UNVERIFIED_PTT_QUERY_REGISTRATION" }
            if (receipt.optBoolean("withheld")) return snapshot.put("deleted", true)

            val current = pttAuthority()
            if (!matches(current)) return current.put("deleted", true)
            if (current.optLong("serverSequence", -1) < registeredSequence) {
                throw MemoedAuthorityException("stale_sequence")
            }
            return current
        }
        error("PTT_QUERY_REGISTRATION_RETRY_EXHAUSTED")
    }

    private data class Started(val completion: Deferred<Boolean>)
    suspend fun step(): Boolean {
        val recovered = mutex.withLock {
            val recovery=current?.optJSONArray("recoveryEffects")
            if(recovery!=null)for(i in 0 until recovery.length()) {
                val ref=recovery.getJSONObject(i);val id=ref.getString("effectId")
                if(operations.containsKey(id))continue
                val recorded=journal.loadOutcome(id,ref.getString("kind"))?:continue
                val event=JSONObject(recorded);val accepted=ref.getJSONArray("acceptedEventTypes")
                if((0 until accepted.length()).any {accepted.getString(it)==event.getString("type")}) {advance(event);return@withLock true}
            }
            val effect = current?.getJSONObject("state")?.optJSONObject("pending") ?: return@withLock false
            val id = effect.getString("id")
            if (operations.containsKey(id)) return@withLock false
            val recorded = journal.loadOutcome(id, effect.getString("kind"))
            val failed = unrecordedCollectionStoreFailure?.takeIf { it.first == id }
            val event = recorded ?: failed?.second ?: return@withLock false
            if (recorded == null) journal.recordOutcome(effect.toString(), event)
            if (failed != null) unrecordedCollectionStoreFailure = null
            advance(JSONObject(event)); true
        }
        if (recovered) return true
        val started = mutex.withLock {
            val state = current?.getJSONObject("state") ?: return@withLock null
            if (state.isNull("pending")) return@withLock null
            if (operations.containsKey(state.getJSONObject("pending").getString("id"))) return@withLock null
            val expected = state.getLong("revision")
            val snapshot = authorityBeforeEffect(state)
            val checked = response(JSONObject().put("schemaVersion", 1).put("operation", "runtime_prepare_effect")
                .put("state", state).put("expectedRevision", expected).put("nowMs", clock()).put("authority", snapshot))
            if (checked.getJSONObject("state").getLong("revision") != expected) accept(checked, expected)
            val effect = checked.optJSONObject("effect") ?: return@withLock null
            val id = effect.getString("id")
            if (operations.containsKey(id) || !journal.claim(id,checked.getJSONObject("state").getLong("revision"))) return@withLock null
            if (effect.getString("kind") == "cancel_operation") operations[effect.getString("targetEffectId")]?.cancel()
            val encoded = effect.toString()
            // A cancelled worker can still finish an atomic NonCancellable Store
            // commit. Its typed return value must survive the Job's cancellation.
            val outcome=CompletableDeferred<String>()
            fun failure()=JSONObject().put("type","effect_failed").put("effectId",id).put("error","unknown").toString()
            val task = scope.launch(start = CoroutineStart.LAZY) {
                val event=try {ports.execute(encoded, MemoedExecutionContext { checkInput(it) })} catch (_: Exception) {failure()}
                outcome.complete(event)
            }
            task.invokeOnCompletion {if(!outcome.isCompleted)outcome.complete(failure())}
            operations[id] = task
            // Both I/O and its completion collector belong to the host scope.
            // Cancelling a UI waiter must not invent an effect failure or lose
            // a later SDK result/reservation receipt.
            val completion = scope.async(start = CoroutineStart.LAZY) {
                val event = outcome.await()
                withContext(NonCancellable) {
                    val collectionStore = engine == MemoedEngine.COLLECTION && effect.getString("kind") == "store_context"
                    var recorded = false
                    try {
                        journal.recordOutcome(encoded, event)
                        recorded = true
                    } finally {
                        if (recorded || collectionStore) mutex.withLock {
                            operations.remove(id)
                            // A Store success can already be durable. If both writes failed,
                            // retry the failure record on the next pump without reexecuting capture.
                            if (!recorded && JSONObject(event).optString("type") == "effect_failed")
                                unrecordedCollectionStoreFailure = id to event
                            if (recorded && (engine!=MemoedEngine.WORKFLOW || current?.getJSONObject("state")?.optJSONObject("pending")?.optString("id") == id || JSONObject(event).optString("type") == "reservation_committed" || (JSONObject(event).optString("type") == "host_completed" && current?.getJSONObject("state")?.optString("interruptedHostEffectId") == id))) advance(JSONObject(event))
                        }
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
