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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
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
    private val localWrites = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var services: AppServices? = null

    internal fun writeNote(body: String, reference: Boolean, draft: UUID) =
        localWrites.async { useStore { saveNote(body, reference = reference, id = draft) } }

    internal suspend fun <T> useStore(action: suspend AppServices.() -> T): T =
        withContext(Dispatchers.IO) {
            storeAccess.withLock {
                val local = services ?: AppServices.open(this@MemoedApplication).also { opened ->
                    try {
                        opened.recoverStagedText()
                        services = opened
                    } catch (error: Exception) {
                        runCatching { opened.close() }.exceptionOrNull()?.let(error::addSuppressed)
                        throw error
                    }
                }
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

    class SavedSearchPending(cause: Throwable) : IllegalStateException("SAVED_SEARCH_PENDING", cause)

    private var searchRecoveryPending = false
    var unresolvedTextCaptures: Int = 0
        private set

    data class Preparation(val sourceId: String, val excerpt: String, val purpose: String)

    suspend fun saveNote(body: String, reference: Boolean = false, id: UUID = UUID.randomUUID()): String {
        val bytes = body.encodeToByteArray()
        require(validNote(body, bytes.size)) { "INVALID_NOTE" }
        val sourceId = id.toString()
        val kind = if (reference) "web" else "note"
        val purpose = if (reference) "reference" else "own_record"
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
        val generation = store.generation()
        if (noteSaved(sourceId, kind, purpose, digest, generation)) {
            ensureSearchable(sourceId, generation)
            return sourceId
        }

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
            mutate(source, json("type" to "ingest", "source" to source), generation, bytes, handle)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            // A committed Store transaction can outlive the receipt to this caller.
            val committed = runCatching { noteSaved(sourceId, kind, purpose, digest, generation) }.getOrDefault(false)
            if (!committed) throw error
        }
        ensureSearchable(sourceId, generation)
        return sourceId
    }

    private fun ensureSearchable(id: String, generation: Long) {
        try {
            if (!store.hasCurrentLocalProjection(id, generation)) store.recover(localAuthority())
            check(store.hasCurrentLocalProjection(id, generation)) { "PROJECTION_UNAVAILABLE" }
            searchRecoveryPending = false
        } catch (error: Exception) {
            searchRecoveryPending = true
            throw SavedSearchPending(error)
        }
    }

    private fun noteSaved(id: String, kind: String, purpose: String, digest: String, generation: Long): Boolean {
        check(store.generation() == generation) { "STALE_GENERATION" }
        val source = store.source(id)?.let(::JSONObject) ?: return false
        check(source.getString("status") == "active" && source.getString("kind") == kind &&
            source.getJSONObject("content").getString("purpose") == purpose &&
            source.getJSONObject("original").getString("sha256") == digest) { "DRAFT_CONFLICT" }
        return true
    }

    private suspend fun mutate(
        source: JSONObject,
        mutation: JSONObject,
        generation: Long,
        bytes: ByteArray? = null,
        handle: String? = null,
    ) {
        val view = runSource(
            source.getString("id"), source.getLong("sourceEpoch"), generation,
            UUID.randomUUID().toString(), mutation,
        ) { requested -> bytes?.takeIf { requested == handle } }
        check(view != null && view.getBoolean("saved")) { "SOURCE_NOT_SAVED" }
    }

    suspend fun recoverStagedText() {
        unresolvedTextCaptures = 0
        for (capture in store.stagedTextIngests()) {
            val saved = try {
                val view = runSource(
                    capture.sourceId, capture.sourceEpoch, capture.generation, capture.runId,
                ) { requested -> if (requested == capture.handle) store.stagedOriginal(requested) else null }
                view?.optBoolean("saved") == true
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (saved) {
                try {
                    ensureSearchable(capture.sourceId, capture.generation)
                } catch (_: SavedSearchPending) {
                    // Search will retry the index rebuild on the next query.
                }
            } else {
                unresolvedTextCaptures++
            }
        }
    }

    private suspend fun runSource(
        sourceId: String,
        epoch: Long,
        generation: Long,
        runId: String,
        mutation: JSONObject? = null,
        original: suspend (String) -> ByteArray?,
    ): JSONObject? = coroutineScope {
        val clock = SystemClock::elapsedRealtime
        val ports = MemoedSourceStorePorts(store, sourceId, generation, epoch, clock, original)
        val runtime = MemoedRuntime(
            core = { request -> MemoedCore.process(request.encodeToByteArray()).decodeToString() },
            ports = ports,
            journal = MemoedStoreJournal(store.journal(runId, sourceId, generation)),
            scope = this,
            engine = MemoedEngine.SOURCE,
            clockDomain = CLOCK_DOMAIN,
            clock = clock,
        )
        if (mutation == null) {
            runtime.restore(runId)
        } else {
            val started = clock()
            runtime.start(json(
                "runId" to runId, "clockDomain" to CLOCK_DOMAIN, "startedAtMs" to started, "stopAtMs" to started + 120_000,
                "mutation" to mutation,
            ).toString())
        }
        runtime.run()?.let(::JSONObject)
    }

    fun hasSavedSources(): Boolean = store.localSourceWindow().ids.isNotEmpty()

    fun search(query: String): Lookup {
        require(query.encodeToByteArray().size <= 1024) { "INVALID_QUERY" }
        if (searchRecoveryPending) {
            store.recover(localAuthority())
            searchRecoveryPending = false
        }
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

    fun prepare(evidence: Evidence) {
        openOriginalText(evidence)
        store.recordLocalPreparation(evidence.sourceId, evidence.generation, evidence.version.toString())
    }

    fun preparations(): List<Preparation> = store.localPreparationSources().map { raw ->
        val source = JSONObject(raw)
        val content = source.getJSONObject("content")
        val excerpt = (source.optJSONObject("correction") ?: content).getString("body")
        Preparation(source.getString("id"), excerpt, content.getString("purpose"))
    }

    suspend fun correct(evidence: Evidence, body: String) {
        require(validNote(body)) { "INVALID_CORRECTION" }
        val generation = evidence.generation
        val expected = evidence.version
        val source = store.source(evidence.sourceId)?.let(::JSONObject) ?: error("STALE_SOURCE")
        check(store.generation() == generation && source.getString("status") == "active" &&
            source.getLong("rowRevision") == expected.getLong("rowRevision") &&
            source.getLong("contentRevision") == expected.getLong("contentRevision") &&
            source.getLong("sourceEpoch") == expected.getLong("sourceEpoch")) { "STALE_SOURCE" }
        val time = maxOf(System.currentTimeMillis(), source.getLong("recordedAtMs"))
        val mutation = json("type" to "correct_text", "source" to source, "body" to body, "recordedAtMs" to time)
        try {
            mutate(source, mutation, generation)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            val committed = runCatching {
                val current = store.source(evidence.sourceId)?.let(::JSONObject)
                store.generation() == generation && current != null && current.getString("status") == "active" &&
                    current.getLong("rowRevision") == expected.getLong("rowRevision") + 1 &&
                    current.getLong("contentRevision") == expected.getLong("contentRevision") &&
                    current.getLong("sourceEpoch") == expected.getLong("sourceEpoch") &&
                    current.optJSONObject("correction")?.getString("body") == body
            }.getOrDefault(false)
            if (!committed) throw error
        }
        ensureSearchable(evidence.sourceId, generation)
    }

    private val Evidence.generation get() = JSONObject(access).getLong("generation")
    private val Evidence.version get() = JSONObject(card).getJSONObject("version")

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
                store.recover(localAuthority())
                return AppServices(store)
            } catch (error: Exception) {
                runCatching { store.close() }.exceptionOrNull()?.let(error::addSuppressed)
                throw error
            }
        }

        private fun localAuthority() = json(
            "schemaVersion" to 1, "policyVersion" to 1, "ownerId" to OWNER, "sequence" to 0,
            "confirmed" to true, "tombstones" to JSONArray(),
        ).toString()

        private fun json(vararg fields: Pair<String, Any>) = JSONObject().apply {
            for ((key, value) in fields) put(key, value)
        }
    }
}
