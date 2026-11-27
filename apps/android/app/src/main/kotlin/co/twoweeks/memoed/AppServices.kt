package co.twoweeks.memoed

import android.app.Application
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.SystemClock
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.StoreException
import example.memoed.MemoedCore
import example.memoed.MemoedEngine
import example.memoed.MemoedRuntime
import example.memoed.MemoedSourceStorePorts
import example.memoed.MemoedStoreJournal
import example.memoed.openTextOriginal
import example.memoed.searchSources
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.Closeable
import java.io.OutputStream
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicReference

open class MemoedApplication internal constructor(
    private val questionHost: ((MemoedApplication) -> Questions.Host)?,
) : Application() {
    constructor() : this(null)

    private val storeAccess = Mutex()
    private val localWrites = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val voiceQuestions = AtomicReference<AndroidVoiceQuestions?>()
    private val provisionedVoiceQuestions by lazy { AndroidVoiceProvisioning.connection(this, ::validatedNetwork) }
    internal val cameraOutputs = CameraOutputs(this)
    private var services: AppServices? = null

    private val automaticMediaPreferences by lazy { getSharedPreferences("automatic-media-analysis", MODE_PRIVATE) }
    private val watchAutomaticNetwork by lazy {
        val connectivity = getSystemService(ConnectivityManager::class.java)
        runCatching {
            connectivity?.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                    if (capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) automaticMedia.resume()
                }
            })
        }
    }
    internal val automaticMedia by lazy {
        val preferences = automaticMediaPreferences
        AutomaticMediaAnalysis(localWrites,
            loadChoice = {
                AutomaticMediaAnalysis.Choice.entries.firstOrNull { it.name == preferences.getString("choice", null) }
                    ?: AutomaticMediaAnalysis.Choice.UNDECIDED
            }, saveChoice = { check(preferences.edit().putString("choice", it.name).commit()) },
            loadPending = {
                preferences.getString("pending", "").orEmpty().lineSequence().mapNotNull { line ->
                    val fields = line.split('|', limit = 3)
                    val generation = fields.getOrNull(1)?.toLongOrNull()
                    if (fields.size == 3 && generation != null) AutomaticMediaAnalysis.Item(fields[0], generation, fields[2]) else null
                }.toList()
            }, savePending = { items ->
                val pending = items.joinToString("\n") { "${it.id}|${it.generation}|${it.locale}" }
                val previous = preferences.getString("pending", null)
                if (!preferences.edit().putString("pending", pending).commit()) {
                    // A failed commit can still expose its new value to readers in this process.
                    preferences.edit().putString("pending", previous).apply()
                    error("AUTO_MEDIA_PENDING_NOT_SAVED")
                }
            }) { item, permit ->
            val (record, analysis) = useStore { currentRecord(item.id) to mediaAnalysis }
            if (record == null || record.generation != item.generation) AutomaticMediaAnalysis.Status.FAILED
            else analysis.run(record, item.locale, permit).let { result ->
                when {
                    result.attached -> AutomaticMediaAnalysis.Status.COMPLETE
                    result.status == "waiting_cloud" -> AutomaticMediaAnalysis.Status.WAITING_CLOUD
                    result.status == "waiting_network" -> AutomaticMediaAnalysis.Status.WAITING_NETWORK
                    result.status == "unsupported" -> AutomaticMediaAnalysis.Status.UNSUPPORTED
                    else -> AutomaticMediaAnalysis.Status.FAILED
                }
            }
        }
    }

    internal fun resumeAutomaticMedia() {
        watchAutomaticNetwork
        automaticMedia.resume()
    }

    internal fun automaticMediaAllowed(): Boolean =
        automaticMediaPreferences.getString("choice", null) == AutomaticMediaAnalysis.Choice.ENABLED.name

    private val automaticChoiceAccess = Mutex()

    internal fun chooseAutomaticMedia(allowed: Boolean) = localWrites.async(start = CoroutineStart.UNDISPATCHED) {
        automaticChoiceAccess.withLock {
            val purposes = if (allowed && !useStore { purposeConsent().cloudAi }) changePurposeConsent("cloudAi", true).await() else null
            automaticMedia.choose(if (allowed) AutomaticMediaAnalysis.Choice.ENABLED else AutomaticMediaAnalysis.Choice.DISABLED)
            purposes
        }
    }

    internal suspend fun finishMediaWrite(result: MediaWriteResult): MediaWriteResult {
        val id = result.id ?: return result
        val record = useStore { currentRecord(id) } ?: return result
        if (record.media?.kind in setOf(MediaKind.AUDIO, MediaKind.PHOTO)) {
            automaticMedia.saved(AutomaticMediaAnalysis.Item(id, record.generation, resources.configuration.locales[0].language))
            watchAutomaticNetwork
        }
        return result
    }

    internal fun writeNote(body: String, reference: Boolean, draft: UUID) =
        localWrites.async { saveNote(body, reference, draft) }

    internal open suspend fun saveNote(body: String, reference: Boolean, draft: UUID) =
        useStore { saveNote(body, reference = reference, id = draft) }

    internal open suspend fun correct(evidence: AppServices.Evidence, body: String) =
        useStore { correct(evidence, body) }

    internal open suspend fun correctRecord(record: AppServices.LatestRecord, body: String) =
        useStore { correctRecord(record, body) }

    internal open suspend fun readFeedTextOriginal(record: AppServices.LatestRecord) =
        useStore { openOriginalText(record) }

    internal open suspend fun readEvidenceOriginal(evidence: AppServices.Evidence, allowExcerptWithoutOriginal: Boolean) =
        useStore { readEvidenceOriginal(evidence, allowExcerptWithoutOriginal) }

    internal suspend fun analyzeMedia(record: AppServices.LatestRecord, locale: String) = withContext(Dispatchers.IO) {
        useStore { mediaAnalysis }.run(record, locale)
    }

    internal fun importMedia(uri: Uri) = localWrites.async {
        val kind = CaptureCoordinator.selectionKind(contentResolver, uri)
        finishMediaWrite(useStore {
            val id = saveMedia(kind) { output ->
                checkNotNull(contentResolver.openInputStream(uri)).use { it.copyTo(output) }
            }
            MediaWriteResult(id)
        })
    }

    internal open fun cameraIntent(intent: Intent): Intent = intent

    internal fun saveCameraOutput(capture: CameraOutput): Deferred<MediaWriteResult> {
        val revoked = runCatching { capture.revoke(this) }
        return localWrites.async {
            try {
                revoked.getOrThrow()
                finishMediaWrite(useStore {
                    MediaWriteResult(saveMedia(capture.kind, id = capture.id, ownCapture = true) { output ->
                        capture.copyTo(this@MemoedApplication, output)
                    })
                })
            } finally {
                cameraOutputs.release(capture)
            }
        }
    }

    internal fun record(session: RecordingSession) = localWrites.async {
        finishMediaWrite(captureMicrophone(this@MemoedApplication, session))
    }

    internal suspend fun askText(input: String, locale: String) = withContext(Dispatchers.IO) {
        useStore { questions }.text(input, locale) { generation ->
            useStore { questionOriginals(input, generation) }
        }
    }

    internal open suspend fun captureQuestionAudio(session: VoiceQuestionSession) = captureVoiceQuestion(this, session)

    internal fun configureVoiceQuestions(connection: AndroidVoiceQuestions) {
        check(questionHost == null && voiceQuestions.compareAndSet(null, connection))
    }

    internal suspend fun submitRecordedVoice(audio: ByteArray, locale: String): Questions.Result =
        useStore { questions }.voice(audio, locale)

    internal fun askVoice(locale: String, session: VoiceQuestionSession) = localWrites.async {
        val audio = captureQuestionAudio(session) ?: return@async null
        try {
            if (session.awaitEnd() != VoiceQuestionEnd.SUBMIT) return@async null
            submitRecordedVoice(audio, locale)
        } finally {
            audio.fill(0)
        }
    }

    private class PurposeChange(val purpose: String, val allowed: Boolean) {
        val saved = CompletableDeferred<ProtectedStore.PurposeConsent>()
    }

    private val purposeChanges = ConcurrentLinkedQueue<PurposeChange>()

    /**
     * Saves a Sync, Cloud AI or Share consent change independently of the screen that made it. The change is queued
     * at once in tap order and applied before any Store use that starts after it, so neither a recreated screen nor
     * a destroyed one can drop it, and a screen opened before the write lands already reads the changed consent.
     */
    internal fun changePurposeConsent(purpose: String, allowed: Boolean): Deferred<ProtectedStore.PurposeConsent> {
        if (purpose == "cloudAi" && !allowed) automaticMedia.cloudRevoked()
        val change = PurposeChange(purpose, allowed)
        purposeChanges.add(change)
        localWrites.launch {
            try {
                useStore {}
                if (purpose == "cloudAi") automaticMedia.resume()
            } catch (error: Exception) {
                // The Store did not open: no queued change was applied, so report it instead of waiting.
                generateSequence { purposeChanges.poll() }.forEach { it.saved.completeExceptionally(error) }
            }
        }
        return change.saved
    }

    private fun AppServices.applyPurposeChanges() {
        while (true) {
            val change = purposeChanges.poll() ?: return
            try {
                change.saved.complete(setPurposeConsent(change.purpose, change.allowed))
            } catch (error: Exception) {
                change.saved.completeExceptionally(error)
            }
        }
    }

    internal suspend fun <T> useStore(action: suspend AppServices.() -> T): T =
        withContext(Dispatchers.IO) {
            storeAccess.withLock {
                val local = services ?: AppServices.open(this@MemoedApplication,
                    questionHost?.invoke(this@MemoedApplication) ?: Questions.Host(
                        online = { voiceQuestions.get()?.online?.invoke() ?: validatedNetwork() },
                        localText = { (voiceQuestions.get() ?: provisionedVoiceQuestions).textDevice() },
                        routeFor = { request -> (voiceQuestions.get() ?: provisionedVoiceQuestions).route(request) },
                        completedSnapshot = { request -> (voiceQuestions.get() ?: provisionedVoiceQuestions).completedSnapshot(request) },
                    )).also { opened ->
                    try {
                        opened.recoverCaptures()
                        services = opened
                    } catch (error: Exception) {
                        runCatching { opened.close() }.exceptionOrNull()?.let(error::addSuppressed)
                        throw error
                    }
                }
                local.applyPurposeChanges()
                local.action()
            }
        }

    private fun validatedNetwork(): Boolean {
        val connectivity = getSystemService(ConnectivityManager::class.java) ?: return false
        val capabilities = connectivity.getNetworkCapabilities(connectivity.activeNetwork ?: return false) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }
}

internal class AppServices private constructor(private val store: ProtectedStore, questionHost: Questions.Host) : Closeable {
    val questions = Questions(store, questionHost.online, questionHost.localText,
        lookupForRestore = ::restoreQuestionOriginals, wrapJournal = questionHost.wrapJournal,
        routeFor = questionHost.routeFor, completedSnapshot = questionHost.completedSnapshot)
    val mediaAnalysis = AndroidMediaAnalysis(store, questionHost)
    val excerptShare = ExcerptShare(store)
    fun purposeConsent() = store.purposeConsent()
    fun setPurposeConsent(purpose: String, allowed: Boolean) = store.setPurposeConsent(purpose, allowed)
    class Evidence internal constructor(
        val sourceId: String,
        val excerpt: String,
        val purpose: String,
        internal val card: String,
        internal val access: String,
    ) {
        internal val version get() = JSONObject(card).getJSONObject("version")
    }

    data class EvidenceOriginal(
        val record: LatestRecord,
        val text: String?,
        val media: ProtectedStore.MediaReader? = null,
        val target: String? = null,
    )

    data class Lookup(
        val cards: List<Evidence>,
        val checked: Int,
        val missingText: Int,
        val truncated: Boolean,
    )

    class SavedSearchPending(cause: Throwable) : IllegalStateException("SAVED_SEARCH_PENDING", cause)

    private var searchRecoveryPending = false
    var unresolvedCaptures: Int = 0
        private set
    var recoveredCaptures: Int = 0
        private set

    data class Preparation(
        val sourceId: String,
        val excerpt: String,
        val purpose: String,
        val record: LatestRecord? = null,
    )
    data class PlanEntry(
        val record: LatestRecord,
        val needsReview: Boolean,
    )
    data class Plan(
        val id: String,
        val title: String,
        val goal: String,
        val createdAtMs: Long,
        val entries: List<PlanEntry>,
        val missingCount: Int,
    ) {
        val records: List<LatestRecord> get() = entries.map { it.record }
        val needsReviewCount: Int get() = entries.count { it.needsReview } + missingCount
    }
    data class SavedMedia(val id: String, val kind: MediaKind, val generation: Long, val digest: String, val recordedAtMs: Long)
    data class LatestRecord(
        val id: String,
        val generation: Long,
        val label: Int,
        val recordedAtMs: Long,
        val version: String,
        val media: SavedMedia?,
        val preview: String?,
        val kind: String = "",
        val purpose: String = "own_record",
        val isOwnCapture: Boolean = true,
        val originalBody: String? = null,
        val correctionBody: String? = null,
    ) {
        val isSavedReading: Boolean get() = kind == "web" || purpose == "reference"
        val mediaVersionKey: String get() = "$id:$generation:$version"
    }

    data class FeedPage(
        val records: List<LatestRecord>, val next: ProtectedStore.LocalSourceCursor?, val restarted: Boolean,
    )

    private fun toLatestRecord(source: JSONObject, generation: Long): LatestRecord? {
        val id = source.getString("id")
        val time = source.getLong("recordedAtMs")
        val kind = source.getString("kind")
        val mediaKind = MediaKind.entries.find { it.wire == kind }
        val content = source.optJSONObject("content")
        val correction = source.optJSONObject("correction")
        val purpose = content?.optString("purpose")?.takeIf(String::isNotBlank)
            ?: if (kind == "web") "reference" else "own_record"
        val label = when (kind) {
            "note" -> if (purpose == "reference") R.string.memory_reference else R.string.memory_own_record
            "web" -> R.string.memory_reference
            else -> mediaKind?.label ?: return null
        }
        val version = json(
            "rowRevision" to source.getLong("rowRevision"),
            "contentRevision" to source.getLong("contentRevision"),
            "sourceEpoch" to source.getLong("sourceEpoch"),
        )
        val media = mediaKind?.let {
            SavedMedia(id, it, generation, source.optJSONObject("original")?.optString("sha256").orEmpty(), time)
        }
        val originalBody = content?.optString("body")?.takeIf(String::isNotBlank)
        val correctionBody = correction?.optString("body")?.takeIf(String::isNotBlank)
        val preview = correctionBody ?: originalBody
        val isOwnCapture = source.optString("origin") == "own_capture"
        return LatestRecord(
            id = id,
            generation = generation,
            label = label,
            recordedAtMs = time,
            version = version.toString(),
            media = media,
            preview = preview,
            kind = kind,
            purpose = purpose,
            isOwnCapture = isOwnCapture,
            originalBody = originalBody,
            correctionBody = correctionBody,
        )
    }

    fun feedPage(
        after: ProtectedStore.LocalSourceCursor? = null,
        scope: ProtectedStore.LocalSourceScope = ProtectedStore.LocalSourceScope.ALL,
    ): FeedPage {
        val page = store.localSourcePage(after, scope)
        val records = page.sources.mapNotNull { source -> toLatestRecord(source, page.generation) }
        return FeedPage(records, page.next, page.restarted)
    }

    fun latestRecord(): LatestRecord? = feedPage().records.firstOrNull()

    fun currentRecord(sourceId: String): LatestRecord? {
        val generation = store.generation()
        val raw = store.source(sourceId) ?: return null
        val source = JSONObject(raw)
        if (source.optString("status") !in setOf("active", "origin_missing") ||
            source.optBoolean("isSample", true) ||
            source.optString("origin") == "shared"
        ) return null
        return toLatestRecord(source, generation)
    }

    fun openOriginalText(record: LatestRecord): String {
        check(record.media == null)
        val bytes = verifyOriginal {
            store.openLocalTextOriginal(record.id, record.generation, JSONObject(record.version))
        }
        return try {
            bytes.decodeToString(throwOnInvalidSequence = true)
        } finally {
            bytes.fill(0)
        }
    }

    suspend fun saveMedia(
        kind: MediaKind,
        id: String = UUID.randomUUID().toString(),
        time: Long = System.currentTimeMillis(),
        ownCapture: Boolean = false,
        write: (OutputStream) -> Unit,
    ): String = publishMedia(store.stageCapturedMedia(id, kind.wire, time, ownCapture, write))

    private suspend fun publishMedia(capture: ProtectedStore.CapturedMedia): String {
        val (id, generation, kind, time, size, digest) = capture
        val source = json(
            "schemaVersion" to 1, "id" to id, "ownerId" to OWNER, "kind" to kind,
            "origin" to if (capture.ownCapture) "own_capture" else "unknown_import",
            "isSample" to false, "status" to "active", "uploadStatus" to "pending",
            "rowRevision" to 1, "contentRevision" to 1, "sourceEpoch" to 1,
            "original" to json("sha256" to digest, "bytes" to size, "availability" to "local", "handle" to id),
            "content" to JSONObject.NULL, "correction" to JSONObject.NULL, "sourceDeclaredAt" to JSONObject.NULL,
            "firstObservedAtMs" to time, "recordedAtMs" to time,
        )
        fun committed(): Boolean {
            val saved = store.source(id)?.let(::JSONObject) ?: return false
            check(store.generation() == generation && saved.getString("kind") == kind &&
                saved.getString("status") == "active" &&
                saved.getJSONObject("original").getString("sha256") == digest) { "CAPTURE_CONFLICT" }
            return true
        }
        if (!committed()) {
            try {
                mutate(source, json("type" to "ingest", "source" to source), generation)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                if (!committed()) throw error
            }
        }
        return id
    }

    fun beginRecording(): ProtectedStore.RecordingDraft =
        store.beginRecording(UUID.randomUUID().toString(), store.generation(), System.currentTimeMillis())

    fun appendRecording(draft: ProtectedStore.RecordingDraft, bytes: ByteArray) = store.appendRecording(draft, bytes)

    suspend fun finishRecording(draft: ProtectedStore.RecordingDraft): String? {
        if (store.source(draft.id) != null) {
            store.finishRecording(draft)
            return draft.id
        }
        val saved = store.stageRecording(draft, ::recordingWavHeader)?.let { publishMedia(it) }
        store.finishRecording(draft)
        return saved
    }

    fun savedMedia(): List<SavedMedia> {
        val media = store.localMediaSources()
        return media.ids.mapNotNull { id -> mediaSelection(id, media.generation) }
    }

    private fun mediaSelection(id: String, generation: Long): SavedMedia? {
        val source = store.source(id)?.let(::JSONObject) ?: return null
        if (source.getString("status") != "active" || source.getBoolean("isSample") ||
            source.getString("origin") == "shared") return null
        val kind = MediaKind.entries.find { it.wire == source.getString("kind") } ?: return null
        val original = source.getJSONObject("original")
        if (original.getString("availability") != "local") return null
        return SavedMedia(id, kind, generation, original.getString("sha256"), source.getLong("recordedAtMs"))
    }

    fun openMedia(selection: SavedMedia, expectedVersion: JSONObject? = null): ProtectedStore.MediaReader = verifyOriginal {
        if (store.generation() != selection.generation ||
            mediaSelection(selection.id, selection.generation) != selection
        ) throw StoreException("STALE_ORIGINAL")
        store.openCapturedMedia(selection.id, selection.generation, selection.digest, expectedVersion)
    }

    suspend fun saveNote(
        body: String, reference: Boolean = false, id: UUID = UUID.randomUUID(),
        timestamp: Long = System.currentTimeMillis(),
    ): String {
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

    suspend fun recoverCaptures() {
        unresolvedCaptures = 0
        recoveredCaptures = 0
        val staged = store.stagedIngests()
        for (capture in staged) {
            if (store.source(capture.sourceId) != null) continue
            val text = capture.kind == "note" || capture.kind == "web"
            val saved = try {
                val now = SystemClock.elapsedRealtime()
                if (now !in capture.startedAtMs until capture.stopAtMs) {
                    val source = JSONObject(capture.descriptor)
                    mutate(source, json("type" to "ingest", "source" to source), capture.generation)
                    true
                } else {
                    val view = runSource(
                        capture.sourceId, capture.sourceEpoch, capture.generation, capture.runId,
                    ) { null }
                    view?.optBoolean("saved") == true
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            if (saved) {
                if (!text) recoveredCaptures++
                try {
                    if (text) {
                        ensureSearchable(capture.sourceId, capture.generation)
                    }
                } catch (_: SavedSearchPending) {
                    // Search will retry the index rebuild on the next query.
                }
            } else {
                unresolvedCaptures++
            }
        }
        val journalSources = staged.mapTo(mutableSetOf()) { it.sourceId }
        for (capture in store.pendingCapturedMedia()) {
            if (capture.id in journalSources) continue
            try {
                publishMedia(capture)
                recoveredCaptures++
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                unresolvedCaptures++
            }
        }
        for (draft in store.pendingRecordings()) {
            try {
                if (finishRecording(draft) != null) recoveredCaptures++
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                unresolvedCaptures++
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

    fun search(query: String, scopeFilter: ProtectedStore.LocalSourceScope = ProtectedStore.LocalSourceScope.ALL): Lookup {
        require(query.encodeToByteArray().size <= 1024) { "INVALID_QUERY" }
        recoverSearchIfNeeded()
        val scope = store.localSourceWindow(scopeFilter)
        return searchSources(query, scope.ids, scope.generation, scope.hasMore)
    }

    private fun recoverSearchIfNeeded() {
        if (searchRecoveryPending) {
            store.recover(localAuthority())
            searchRecoveryPending = false
        }
    }

    private fun searchSources(query: String, ids: List<String>, generation: Long, hasMore: Boolean = false): Lookup {
        val spec = json("ownerId" to OWNER, "sourceIds" to JSONArray(ids), "query" to query, "limit" to 8)
        val response = JSONObject(store.searchSources(spec.toString()))
        val result = coreResult(response)
        val access = response.getJSONObject("originalAccess")
        check(access.getLong("generation") == generation) { "STALE_GENERATION" }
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
            checked = ids.size,
            missingText = result.getInt("sourcesWithoutText"),
            truncated = hasMore || result.optBoolean("truncated"),
        )
    }

    fun questionOriginals(input: String, generation: Long): List<Evidence> {
        recoverSearchIfNeeded()
        val scope = store.localSourceWindow()
        if (scope.generation != generation) return emptyList()
        return questionCandidates(input, scope.ids, generation).filter { evidence ->
            evidence.generation == generation && runCatching { readEvidenceOriginal(evidence, false).media?.close() }.isSuccess
        }
    }

    private fun restoreQuestionOriginals(input: String, generation: Long, ids: List<String>): List<Evidence> {
        recoverSearchIfNeeded()
        return questionCandidates(input, ids, generation)
    }

    private fun questionCandidates(input: String, ids: List<String>, generation: Long): List<Evidence> {
        val query = questionSearchText(input)
        val literal = searchSources(query, ids, generation).cards
        if (literal.isNotEmpty() || ids.isEmpty()) return literal
        // Each word uses the same local search scope. A source gets one vote per matching word.
        return QUESTION_WORD.findAll(query).map { it.value.lowercase() }
            .filter { (it.length > 1 || it.first().isDigit()) && it !in QUESTION_STOP_WORDS }
            .distinct().take(8).flatMap { searchSources(it, ids, generation).cards.asSequence() }
            .groupBy(Evidence::sourceId).values.sortedByDescending { it.size }.take(8).map { it.first() }
    }

    private fun questionSearchText(input: String): String {
        val bytes = input.encodeToByteArray()
        var end = minOf(bytes.size, 1024)
        while (end < bytes.size && bytes[end].toInt() and 0xc0 == 0x80) end--
        return bytes.decodeToString(endIndex = end)
    }

    private inline fun <T> verifyOriginal(read: () -> T): T = try {
        read()
    } catch (failure: StoreException) {
        when (failure.code) {
            "FOREIGN_ORIGINAL", "FOREIGN_RECORD", "FOREIGN_SOURCE", "RECORD_BINDING_FAILED",
            "INVALID_GCM_NONCE", "NONCE_LEDGER_MISSING",
            "PAYLOAD_AUTHENTICATION_FAILED" -> throw StoreException("ORIGINAL_INTEGRITY_FAILED").apply {
                initCause(failure)
            }
            else -> throw failure
        }
    }

    private fun resolveOriginalText(evidence: Evidence): JSONObject {
        val response = verifyOriginal { JSONObject(store.openTextOriginal(evidence.access, evidence.card)) }
        return coreResult(response)
    }

    fun openOriginalText(evidence: Evidence): String = readResolvedOriginalText(resolveOriginalText(evidence))

    fun readEvidenceOriginal(evidence: Evidence, allowExcerptWithoutOriginal: Boolean): EvidenceOriginal {
        val record = currentRecord(evidence.sourceId) ?: throw StoreException("ORIGINAL_UNAVAILABLE")
        val selection = record.media ?: return EvidenceOriginal(record,
            if (allowExcerptWithoutOriginal) openOriginalForExcerpt(evidence) else openOriginalText(evidence))
        val (response, bytes) = verifyOriginal {
            when (selection.kind) {
                MediaKind.PHOTO -> store.openPhotoOriginal(evidence.access, evidence.card, ::processCore).let { it.response to it.original }
                MediaKind.AUDIO -> store.openAudioOriginal(evidence.access, evidence.card, ::processCore).let { it.response to it.original }
                MediaKind.VIDEO -> store.openVideoOriginal(evidence.access, evidence.card, ::processCore).let { it.response to it.original }
            }
        }
        try {
            val result = coreResult(JSONObject(response))
            if (allowExcerptWithoutOriginal && result.getString("status") in setOf("missing", "other_device"))
                return EvidenceOriginal(record, null)
            if (result.getString("status") != "local") {
                // Keep the same refusal semantics as text originals.
                readResolvedOriginalText(result)
                error("MEDIA_ORIGINAL_NOT_VERIFIED")
            }
            checkNotNull(bytes) { "MEDIA_ORIGINAL_NOT_VERIFIED" }
            val target = result.getJSONObject("target")
            check(target.getString("kind") == selection.kind.wire) { "FOREIGN_ORIGINAL_TARGET" }
            if (selection.kind == MediaKind.AUDIO) target.put("seekMs", audioEvidenceStart(record, evidence, target.getLong("durationMs")))
            return EvidenceOriginal(record, null, openMedia(selection, evidence.version), target.toString())
        } finally { bytes?.fill(0) }
    }

    /** A checked ASR chunk start, never a word timestamp invented from the model text. */
    private fun audioEvidenceStart(record: LatestRecord, evidence: Evidence, duration: Long): Long {
        if (record.correctionBody != null || JSONObject(evidence.card).getString("matchOrigin") != "extraction") return 0
        val run = store.mediaAnalysisRun(record.id, record.generation) ?: return 0
        val saved = store.mediaAnalysisJournal(run, record.id, record.generation).load()?.let(::JSONObject) ?: return 0
        val transcripts = saved.getJSONObject("state").getJSONObject("artifact").getJSONArray("transcripts")
        if (transcripts.length() == 0) return 0
        val parts = (0 until transcripts.length()).map { transcripts.getJSONObject(it) }
        if (parts.any { it.optString("method") != "capture_asr" } || parts.joinToString("\n") { it.getString("text") } != record.originalBody)
            return 0
        val at = JSONObject(evidence.card).getJSONObject("matchRange").getLong("startByte")
        var offset = 0L
        for (part in parts) {
            val end = offset + part.getString("text").encodeToByteArray().size
            if (at in offset until end) {
                val anchor = part.getJSONObject("anchor")
                return anchor.getLong("startMs").takeIf { it >= 0 && it < anchor.getLong("endMs") && anchor.getLong("endMs") <= duration } ?: 0
            }
            offset = end + 1
        }
        return 0
    }

    fun openOriginalForExcerpt(evidence: Evidence): String? {
        val result = resolveOriginalText(evidence)
        return when (result.getString("status")) {
            "missing", "other_device" -> null
            else -> readResolvedOriginalText(result)
        }
    }

    private fun readResolvedOriginalText(result: JSONObject): String {
        when (result.getString("status")) {
            "stale" -> throw StoreException("STALE_ORIGINAL")
            "denied", "other_device" -> throw StoreException("ORIGINAL_UNAVAILABLE")
            "missing", "unverified_anchor" -> throw StoreException("ORIGINAL_INTEGRITY_FAILED")
            "local" -> Unit
            else -> error("ORIGINAL_NOT_LOCAL")
        }
        return result.getJSONObject("target").getString("quote")
    }

    fun prepare(evidence: Evidence) {
        readEvidenceOriginal(evidence, false).media?.close()
        store.recordLocalPreparation(evidence.sourceId, evidence.generation, evidence.version.toString())
    }

    fun prepareRecord(record: LatestRecord) {
        if (record.media == null) {
            openOriginalText(record)
        } else {
            openMedia(record.media, JSONObject(record.version)).close()
        }
        store.recordLocalPreparation(record.id, record.generation, record.version)
    }

    fun preparations(): List<Preparation> {
        val generation = store.generation()
        return store.localPreparationSources().map { raw ->
            val source = JSONObject(raw)
            val content = source.optJSONObject("content")
            val correction = source.optJSONObject("correction")
            val excerpt = (correction ?: content)?.optString("body").orEmpty()
            val purpose = content?.optString("purpose")?.takeIf(String::isNotBlank)
                ?: if (source.optString("kind") == "web") "reference" else "own_record"
            Preparation(source.getString("id"), excerpt, purpose, toLatestRecord(source, generation))
        }
    }

    fun plans(): List<Plan> {
        val generation = store.generation()
        return store.localPreparationPlans().map { stored ->
            val currentEntries = stored.sourceIds.mapNotNull { id ->
                store.source(id)?.let { toLatestRecord(JSONObject(it), generation) }
                    ?.let { PlanEntry(it, needsReview = false) }
            }
            val changedEntries = stored.changedSourceIds.mapNotNull { id ->
                store.source(id)?.let { toLatestRecord(JSONObject(it), generation) }
                    ?.let { PlanEntry(it, needsReview = true) }
            }
            val unresolved = (stored.sourceIds.size - currentEntries.size) +
                (stored.changedSourceIds.size - changedEntries.size)
            Plan(
                id = stored.id,
                title = stored.title,
                goal = stored.goal,
                createdAtMs = stored.createdAtMs,
                entries = currentEntries + changedEntries,
                missingCount = stored.missingCount + unresolved,
            )
        }
    }

    private fun planSelections(records: List<LatestRecord>, generation: Long): List<ProtectedStore.PreparationSourceSelection> =
        records.map { record ->
            check(record.generation == generation) { "STALE_PREPARATION" }
            ProtectedStore.PreparationSourceSelection(record.id, record.version)
        }

    fun createPlan(
        id: UUID = UUID.randomUUID(),
        title: String,
        goal: String,
        records: List<LatestRecord>,
        createdAtMs: Long = System.currentTimeMillis(),
    ): String {
        val generation = store.generation()
        val planId = id.toString()
        store.createLocalPreparationPlan(planId, title, goal, createdAtMs, planSelections(records, generation), generation)
        return planId
    }

    fun updatePlan(planId: String, title: String, goal: String) {
        store.updateLocalPreparationPlan(planId, title, goal, store.generation())
    }

    fun addRecordsToPlan(planId: String, records: List<LatestRecord>) {
        val generation = store.generation()
        store.addLocalPreparationSources(planSelections(records, generation), planId, generation)
    }

    fun acknowledgePlanRecord(planId: String, record: LatestRecord) {
        val generation = store.generation()
        check(record.generation == generation) { "STALE_PREPARATION" }
        store.acknowledgeLocalPreparationSource(planId, record.id, record.version, generation)
    }

    fun pruneUnavailablePlanRecords(planId: String) {
        store.pruneUnavailableLocalPreparationSources(planId, store.generation())
    }

    fun removeRecordFromPlan(planId: String, sourceId: String) {
        store.removeLocalPreparationSource(sourceId, planId, store.generation())
    }

    fun deletePlan(planId: String) {
        store.deleteLocalPreparationPlan(planId, store.generation())
    }

    suspend fun correct(evidence: Evidence, body: String) {
        correctSource(evidence.sourceId, evidence.generation, evidence.version, body)
    }

    suspend fun correctRecord(record: LatestRecord, body: String) {
        check(record.media == null || !record.originalBody.isNullOrBlank()) { "INVALID_CORRECTION" }
        correctSource(record.id, record.generation, JSONObject(record.version), body)
    }

    private suspend fun correctSource(sourceId: String, generation: Long, expected: JSONObject, body: String) {
        require(validNote(body)) { "INVALID_CORRECTION" }
        val source = store.source(sourceId)?.let(::JSONObject) ?: error("STALE_SOURCE")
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
                val current = store.source(sourceId)?.let(::JSONObject)
                store.generation() == generation && current != null && current.getString("status") == "active" &&
                    current.getLong("rowRevision") == expected.getLong("rowRevision") + 1 &&
                    current.getLong("contentRevision") == expected.getLong("contentRevision") &&
                    current.getLong("sourceEpoch") == expected.getLong("sourceEpoch") &&
                    current.optJSONObject("correction")?.getString("body") == body
            }.getOrDefault(false)
            if (!committed) throw error
        }
        ensureSearchable(sourceId, generation)
    }

    private val Evidence.generation get() = JSONObject(access).getLong("generation")

    private fun coreResult(response: JSONObject): JSONObject {
        check(response.getBoolean("ok")) { response.getJSONObject("error").getString("code") }
        return response.getJSONObject("result")
    }

    private fun processCore(request: String) = MemoedCore.process(request.encodeToByteArray()).decodeToString()

    override fun close() = store.close()

    companion object {
        const val OWNER = "device-local"
        private const val CLOCK_DOMAIN = "android-boot-elapsed-v1"
        private val QUESTION_WORD = Regex("""[\p{L}\p{N}][\p{L}\p{M}\p{N}]*""")
        private val QUESTION_STOP_WORDS = setOf("a", "an", "and", "are", "actually", "can", "could", "did", "do", "does",
            "for", "how", "in", "is", "it", "me", "my", "of", "on", "or", "say", "should", "tell", "that", "the", "this",
            "to", "was", "were", "what", "when", "where", "which", "who", "with", "would", "you")

        fun validNote(body: String, byteCount: Int = body.encodeToByteArray().size): Boolean =
            body.isNotBlank() && byteCount <= 32_768 && body.none { it.isISOControl() && it !in "\t\n\r" }

        fun open(context: Context, questionHost: Questions.Host = Questions.Host()): AppServices {
            val store = ProtectedStore(context.applicationContext, OWNER)
            try {
                store.recover(localAuthority())
                return AppServices(store, questionHost)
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
