package co.twoweeks.memoed

import android.app.Application
import android.content.Context
import android.os.SystemClock
import co.twoweeks.memoed.store.ProtectedStore
import example.memoed.MemoedCore
import example.memoed.MemoedEngine
import example.memoed.MemoedRuntime
import example.memoed.MemoedSourceStorePorts
import example.memoed.MemoedStoreJournal
import example.memoed.openTextOriginal
import example.memoed.searchSources
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.security.MessageDigest
import java.util.UUID

class MemoedApplication : Application() {
    private val storeAccess = Mutex()
    private var services: AppServices? = null

    internal suspend fun <T> useStore(action: suspend AppServices.() -> T): T =
        withContext(Dispatchers.IO) {
            storeAccess.withLock {
                val local = services ?: AppServices.open(this@MemoedApplication).also { services = it }
                local.action()
            }
        }
}

internal class AppServices private constructor(private val store: ProtectedStore) : Closeable {
    class Evidence internal constructor(
        val sourceId: String,
        val excerpt: String,
        val purpose: String,
        internal val card: String,
        internal val access: String,
    )

    data class Lookup(
        val cards: List<Evidence>,
        val checked: Int,
        val missingText: Int,
        val truncated: Boolean,
    )

    suspend fun saveNote(body: String, reference: Boolean = false, id: UUID = UUID.randomUUID()): String {
        val bytes = body.encodeToByteArray()
        require(validNote(body, bytes.size)) { "INVALID_NOTE" }
        val sourceId = id.toString()
        val kind = if (reference) "web" else "note"
        val purpose = if (reference) "reference" else "own_record"
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
        val generation = store.generation()
        if (noteSaved(sourceId, kind, purpose, digest, generation)) return sourceId

        val handle = UUID.randomUUID().toString()
        val timestamp = System.currentTimeMillis()
        val content = json(
            "schemaVersion" to 1, "contentRevision" to 1, "purpose" to purpose,
            "originalSha256" to digest, "body" to body, "method" to "original_text", "methodVersion" to "utf8-v1",
            "anchor" to json("kind" to "text", "startByte" to 0, "endByte" to bytes.size),
        )
        val source = json(
            "schemaVersion" to 1, "id" to sourceId, "ownerId" to OWNER, "kind" to kind,
            "origin" to if (reference) "unknown_import" else "own_capture",
            "isSample" to false, "status" to "active", "uploadStatus" to "pending",
            "rowRevision" to 1, "contentRevision" to 1, "sourceEpoch" to 1,
            "original" to json("sha256" to digest, "bytes" to bytes.size, "availability" to "local", "handle" to handle),
            "content" to content, "correction" to JSONObject.NULL, "sourceDeclaredAt" to JSONObject.NULL,
            "firstObservedAtMs" to timestamp, "recordedAtMs" to timestamp,
        )
        try {
            ingest(source, bytes, handle, generation)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            // A committed Store transaction can outlive the receipt to this caller.
            val committed = runCatching { noteSaved(sourceId, kind, purpose, digest, generation) }.getOrDefault(false)
            if (!committed) throw error
        }
        return sourceId
    }

    private fun noteSaved(id: String, kind: String, purpose: String, digest: String, generation: Long): Boolean {
        check(store.generation() == generation) { "STALE_GENERATION" }
        val source = store.source(id)?.let(::JSONObject) ?: return false
        check(source.getString("status") == "active" && source.getString("kind") == kind &&
            source.getJSONObject("content").getString("purpose") == purpose &&
            source.getJSONObject("original").getString("sha256") == digest) { "DRAFT_CONFLICT" }
        return true
    }

    private suspend fun ingest(source: JSONObject, bytes: ByteArray, handle: String, generation: Long) = coroutineScope {
        val sourceId = source.getString("id")
        val runId = UUID.randomUUID().toString()
        val clock = SystemClock::elapsedRealtime
        val ports = MemoedSourceStorePorts(store, sourceId, generation, source.getLong("sourceEpoch"), clock) { requestedHandle ->
            bytes.takeIf { requestedHandle == handle }
        }
        val runtime = MemoedRuntime(
            core = { request -> MemoedCore.process(request.encodeToByteArray()).decodeToString() },
            ports = ports,
            journal = MemoedStoreJournal(store.journal(runId, sourceId, generation)),
            scope = this,
            engine = MemoedEngine.SOURCE,
            clockDomain = CLOCK_DOMAIN,
            clock = clock,
        )
        val started = clock()
        runtime.start(json(
            "runId" to runId, "clockDomain" to CLOCK_DOMAIN, "startedAtMs" to started, "stopAtMs" to started + 120_000,
            "mutation" to json("type" to "ingest", "source" to source),
        ).toString())
        val view = runtime.run()
        check(view != null && JSONObject(view).getBoolean("saved")) { "SOURCE_NOT_SAVED" }
    }

    fun hasSavedSources(): Boolean = store.localSourceWindow().ids.isNotEmpty()

    fun search(query: String): Lookup {
        require(query.encodeToByteArray().size <= 1024) { "INVALID_QUERY" }
        val scope = store.localSourceWindow()
        val spec = json("ownerId" to OWNER, "sourceIds" to JSONArray(scope.ids), "query" to query, "limit" to 8)
        val response = JSONObject(store.searchSources(spec.toString()))
        val result = coreResult(response)
        val access = response.getJSONObject("originalAccess")
        check(access.getLong("generation") == scope.generation) { "STALE_GENERATION" }
        val cards = result.getJSONArray("cards")
        return Lookup(
            cards = List(cards.length()) { index ->
                val card = cards.getJSONObject(index)
                Evidence(
                    sourceId = card.getString("sourceId"),
                    excerpt = card.getString("excerpt"),
                    purpose = card.getString("purpose"),
                    card = card.toString(),
                    access = access.toString(),
                )
            },
            checked = scope.ids.size,
            missingText = result.getInt("sourcesWithoutText"),
            truncated = scope.hasMore || result.optBoolean("truncated"),
        )
    }

    fun openOriginalText(evidence: Evidence): String {
        val response = JSONObject(store.openTextOriginal(evidence.access, evidence.card))
        val result = coreResult(response)
        check(result.getString("status") == "local") { "ORIGINAL_NOT_LOCAL" }
        return result.getJSONObject("target").getString("quote")
    }

    private fun coreResult(response: JSONObject): JSONObject {
        check(response.getBoolean("ok")) { response.getJSONObject("error").getString("code") }
        return response.getJSONObject("result")
    }

    override fun close() = store.close()

    companion object {
        const val OWNER = "device-local"
        private const val CLOCK_DOMAIN = "android-boot-elapsed-v1"

        fun validNote(body: String, byteCount: Int = body.encodeToByteArray().size): Boolean =
            body.isNotBlank() && byteCount <= 32_768 && body.none { it.isISOControl() && it !in "\t\n\r" }

        fun open(context: Context): AppServices {
            val store = ProtectedStore(context.applicationContext, OWNER)
            try {
                store.recover(json(
                    "schemaVersion" to 1, "policyVersion" to 1, "ownerId" to OWNER, "sequence" to 0,
                    "confirmed" to true, "tombstones" to JSONArray(),
                ).toString())
                return AppServices(store)
            } catch (error: Exception) {
                runCatching { store.close() }.exceptionOrNull()?.let(error::addSuppressed)
                throw error
            }
        }

        private fun json(vararg fields: Pair<String, Any>) = JSONObject().apply {
            for ((key, value) in fields) put(key, value)
        }
    }
}
