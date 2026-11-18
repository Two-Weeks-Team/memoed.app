package co.twoweeks.memoed.store

import org.json.JSONObject
import org.json.JSONArray

internal fun tombstoneJournal(result: JSONObject,sourceId: String): Boolean {
    fun source(s: JSONObject?): Boolean = s!=null&&s.optString("id")==sourceId&&removed(s)&&listOf("original","content","correction","sourceDeclaredAt").all { s.isNull(it) }
    fun effect(e: JSONObject?): Boolean {
        if(e==null) return true
        return when(e.optString("kind")) {
            "query_receipt" -> true
            "commit_source" -> source(e.optJSONObject("source"))&&source(JSONObject(e.getString("sourceJson")))&&e.getJSONObject("outbox").getJSONObject("projection").let { it.optString("searchKey")==""&&!it.optBoolean("indexable") }
            "apply_index" -> e.optString("sourceId")==sourceId&&e.optBoolean("removeOriginal")&&e.getJSONObject("projection").let { it.optString("searchKey")==""&&!it.optBoolean("indexable") }
            else -> false
        }
    }
    val s=result.optJSONObject("state") ?: return false
    if(!source(s.optJSONObject("source"))) return false
    if(!listOf(s.optJSONObject("pending"),s.optJSONObject("uncertain"),s.optJSONObject("retry"),result.optJSONObject("effect")).all(::effect)) return false
    val outbox=s.optJSONArray("outbox") ?: JSONArray();val effects=result.optJSONArray("effects") ?: JSONArray()
    return (0 until outbox.length()).all { effect(outbox.getJSONObject(it).optJSONObject("effect")) }&&(0 until effects.length()).all { effect(effects.getJSONObject(it)) }
}
internal fun journalEffects(result: JSONObject): List<JSONObject> {
    val s=result.getJSONObject("state");val outbox=s.optJSONArray("outbox") ?: JSONArray();val effects=result.optJSONArray("effects") ?: JSONArray()
    return listOfNotNull(s.optJSONObject("pending"),s.optJSONObject("uncertain"),s.optJSONObject("retry"),result.optJSONObject("effect"))+(0 until outbox.length()).map { outbox.getJSONObject(it).getJSONObject("effect") }+(0 until effects.length()).map { effects.getJSONObject(it) }
}
internal fun deletionReceipt(e: JSONObject): JSONObject? {
    val receiptId="r:"+hash(e.getString("idempotencyKey").toByteArray())
    return when(e.getString("kind")) {
        "commit_source" -> obj("kind" to "source_committed","sourceSha256" to e.getString("sourceSha256"),"outboxSha256" to e.getString("outboxSha256"),"version" to e.getJSONObject("outbox").getJSONObject("version"),"receiptId" to receiptId)
        "apply_index" -> obj("kind" to "index_applied","projectionSha256" to e.getString("projectionSha256"),"version" to e.getJSONObject("version"),"receiptId" to receiptId,"purgedScopes" to e.getJSONArray("purgeScopes"))
        else -> null
    }
}
internal fun controlOutcome(record: JSONObject,effects: Map<String,JSONObject>,receipts: Map<String,JSONObject>): Boolean {
    val e=record.optJSONObject("effect") ?: return false;val event=record.optJSONObject("event") ?: return false;val id=e.optString("id")
    if(!same(effects[id],e)||event.optString("effectId")!=id) return false
    val query=e.optString("kind")=="query_receipt"
    if(query&&same(event,obj("type" to "receipt_absent","effectId" to id))) return true
    val receipt=receipts[e.optString(if(query) "targetKey" else "idempotencyKey")] ?: return false
    return same(event,obj("type" to (if(query) "receipt_found" else "receipt"),"effectId" to id,"receipt" to receipt))
}
/** Synchronous persistence API. StoreRuntime adapts it to MemoedJournal's
 * suspend signatures; Core owns scheduling and uncertainty reconciliation. */
class SourceJournal internal constructor(private val store: ProtectedStore,private val runId: String,private val sourceId: String,private val generation: Long) {
    fun commit(expectedRevision: Long,result: String) = store.journalOperation("commit",runId,sourceId,generation,obj("expected" to expectedRevision,"result" to JSONObject(result))) as Boolean
    fun load(runId: String): String? { requireStore(runId==this.runId,"FOREIGN_RUN");return store.journalOperation("load",runId,sourceId,generation,JSONObject()) as String? }
    fun claim(effectId: String,expectedRevision: Long) = store.journalOperation("claim",runId,sourceId,generation,obj("effectId" to effectId,"expected" to expectedRevision)) as Boolean
    fun recordOutcome(effect: String,event: String) { store.journalOperation("recordOutcome",runId,sourceId,generation,obj("effect" to JSONObject(effect),"event" to JSONObject(event))) }
    fun loadOutcome(effectId: String,kind: String) = store.journalOperation("loadOutcome",runId,sourceId,generation,obj("effectId" to effectId,"kind" to kind)) as String?
}
