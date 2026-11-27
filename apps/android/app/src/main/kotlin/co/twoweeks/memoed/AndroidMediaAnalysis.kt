package co.twoweeks.memoed

import android.graphics.BitmapFactory
import android.os.SystemClock
import co.twoweeks.memoed.store.ProtectedStore
import dev.memoed.core.firebaseWireDigest
import example.memoed.*
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID

/** One explicitly selected original, one existing bounded Capture job, one canonical attachment. */
internal class AndroidMediaAnalysis(private val store: ProtectedStore, private val host: Questions.Host) {
    data class Result(val runId: String, val status: String, val attached: Boolean)
    private val active = Mutex()

    fun hasRecordedRun(record: AppServices.LatestRecord): Boolean =
        store.mediaAnalysisRun(record.id, record.generation) != null

    suspend fun run(record: AppServices.LatestRecord, locale: String,
        automatic: AutomaticMediaAnalysis.Permit? = null): Result = active.withLock {
        coroutineScope {
            val consent = store.purposeConsent()
            if (automatic != null) {
                automatic.use {}
                val already = store.mediaAnalysisRun(record.id, record.generation)
                val source = current(record)
                if (!source.isNull("content") || !source.isNull("correction"))
                    return@coroutineScope Result(already.orEmpty(), "completed", true)
                if (already != null) return@coroutineScope Result(already, "previous_run", false)
                if (!consent.cloudAi) return@coroutineScope Result("", "waiting_cloud", false)
                if (!host.online()) return@coroutineScope Result("", "waiting_network", false)
                automatic.started()
            }
            check(consent.cloudAi) { "ANALYSIS_SCOPE_DENIED" }
            check(host.online()) { "ANALYSIS_OFFLINE" }
            val source = current(record)
            check(source.isNull("content") && source.isNull("correction")) { "ANALYSIS_ALREADY_ATTACHED" }
            val selected = checkNotNull(record.media)
            val latest = store.mediaAnalysisRun(record.id, record.generation)
            latest?.let { closeExpiredRun(it, record) }
            val retry = latest?.let { store.mediaAnalysisRetry(it, record.id, record.generation) }
            val previous = latest.takeIf { retry == null }
            val id = previous ?: UUID.randomUUID().toString()
            val oldJournal = store.mediaAnalysisJournal(id, record.id, record.generation)
            val saved = if (previous != null) checkNotNull(oldJournal.load()) else null
            val payload = try { inputs(source, id, record) } catch (failure: IllegalStateException) {
                if (automatic != null && failure.message in setOf("ANALYSIS_INPUT_TOO_LARGE", "ANALYSIS_AUDIO_FORMAT_UNSUPPORTED", "ANALYSIS_FORMAT_UNSUPPORTED"))
                    return@coroutineScope Result("", "unsupported", false)
                throw failure
            }
            try {
                val media = saved?.let { JSONObject(it).getJSONObject("state").getJSONObject("spec").getJSONObject("media") }
                    ?: payload.media
                payload.bind(media)
                val digest = hash("${record.id}:${record.generation}:${firebaseWireDigest(JSONObject(record.version))}:${selected.digest}:" +
                    "${consent.cloudAiRevision}:${firebaseWireDigest(media)}")
                val specSaved = saved?.let { JSONObject(it).getJSONObject("state").getJSONObject("spec") }
                check(specSaved == null || specSaved.getJSONObject("scope").getString("digest") == digest) {
                    "ANALYSIS_SOURCE_CHANGED"
                }
                suspend fun authorize() {
                    currentCoroutineContext().ensureActive()
                    automatic?.use {}
                    check(store.purposeConsent().let { it.cloudAi && it.revision == consent.revision }) { "ANALYSIS_SCOPE_DENIED" }
                    current(record)
                }
                // A completed checked artifact needs only its missing local attachment.
                // No expired lease, fresh grant or model dispatch is opened for this recovery.
                val savedView = saved?.let { JSONObject(it).getJSONObject("view") }
                if (savedView?.getString("status") == "completed" && savedView.optJSONObject("artifact") != null) {
                    authorize()
                    attach(record, source, payload.content(source, savedView.getJSONObject("artifact")), consent.revision, automatic)
                    return@coroutineScope Result(id, "completed", true)
                }
                val request = Questions.RouteRequest(digest, id,
                    specSaved?.getLong("deadlineMs") ?: System.currentTimeMillis() + 120_000,
                    null, captureMedia = media.toString(), restoreSpec = specSaved?.toString(), requireCurrentConsent = ::authorize)
                val route = checkNotNull(host.routeFor(request)) { "ANALYSIS_UNCONFIGURED" }
                authorize()
                val authority = checkNotNull(route.cloudAuthority)
                val durable = store.mediaAnalysisJournal(id, record.id, record.generation, authority, retry)
                val journal = object : MemoedJournal {
                    override suspend fun commit(expectedRevision: Long, result: String) = durable.commit(expectedRevision, result,
                        consentRevision = consent.revision, registrationDigest = route.registrationDigest)
                    override suspend fun load(runId: String) = durable.load()
                    override suspend fun claim(effectId: String, expectedRevision: Long): Boolean {
                        authorize()
                        return durable.claim(effectId, expectedRevision)
                    }
                    override suspend fun recordOutcome(effect: String, event: String) = durable.recordOutcome(effect, event, consent.revision)
                    override suspend fun loadOutcome(effectId: String, kind: String) = durable.loadOutcome(effectId, kind)
                }
                val ports = object : MemoedPorts {
                    override suspend fun authority(): String { authorize(); return route.host.authority() }
                    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                        val e = JSONObject(effect)
                        fun event(type: String) = JSONObject().put("type", type).put("effectId", e.getString("id"))
                        return when (e.getString("kind")) {
                            "refresh_authority" -> event("authority_refreshed").toString()
                            "measure_input", "invoke_sdk" -> {
                                authorize()
                                checkNotNull(route.admitCloud).invoke(Questions.CloudAdmission(effect, authority.deadlineMs))
                                authorize()
                                route.transport(effect, { handle -> payload.resolve(JSONObject(handle)) }, ::authorize).also { authorize() }
                            }
                            "reserve_attempts" -> { authorize(); route.host.execute(effect, context) }
                            "release_reservation", "cancel_operation" -> route.host.execute(effect, context)
                            "commit_artifact" -> {
                                authorize()
                                check(durable.matchesPending(effect)) { "FOREIGN_ANALYSIS_ARTIFACT" }
                                event("host_completed").put("success", true).put("records", JSONArray())
                                    .put("receiptId", "android-analysis-" + hash(effect)).toString()
                            }
                            else -> error("UNSUPPORTED_ANALYSIS_EFFECT")
                        }
                    }
                }
                val runtime = MemoedRuntime(::core, ports, journal, this)
                if (saved != null) runtime.restore(id) else {
                    val now = System.currentTimeMillis()
                    val spec = JSONObject().put("runId", id).put("requestKey", id).put("ownerId", authority.ownerId)
                        .put("kind", "capture").put("analysisOnly", true).put("locale", if (locale == "ko") "ko" else "en")
                        .put("scope", route.scope).put("lease", JSONObject().put("generation", authority.leaseGeneration)
                            .put("expiresAtMs", authority.leaseExpiresAtMs))
                        .put("nowMs", now).put("deadlineMs", authority.deadlineMs).put("stopAtMs", authority.deadlineMs)
                        .put("inputRef", id).put("media", media).put("audioChunks", media.getJSONArray("audioSegments").length())
                        .put("includeVision", media.getJSONArray("frames").length() > 0).put("records", JSONArray())
                    runtime.start(spec.toString(), route.configuration.toString())
                }
                val view = try { JSONObject(checkNotNull(runtime.run())) } catch (cancelled: CancellationException) {
                    withContext(NonCancellable) { runCatching { runtime.cancel() } }
                    throw cancelled
                }
                authorize()
                val artifact = view.optJSONObject("artifact") ?: return@coroutineScope Result(id, view.getString("status"), false)
                val content = payload.content(source, artifact)
                attach(record, source, content, consent.revision, automatic)
                Result(id, view.getString("status"), true)
            } finally { payload.close() }
        }
    }

    private suspend fun closeExpiredRun(id: String, record: AppServices.LatestRecord) = coroutineScope {
        val durable = store.mediaAnalysisJournal(id, record.id, record.generation)
        val saved = durable.load()?.let(::JSONObject) ?: return@coroutineScope
        val state = saved.getJSONObject("state")
        val spec = state.getJSONObject("spec")
        val now = System.currentTimeMillis()
        if (!saved.getJSONObject("view").isNull("artifact") ||
            state.getString("status") in setOf("completed", "partial", "failed", "deferred", "expired", "invalidated", "cancelled", "privacy_violation") ||
            now < state.getLong("lastNowMs") ||
            (now < spec.getLong("deadlineMs") && now < spec.getJSONObject("lease").getLong("expiresAtMs"))) return@coroutineScope
        // Let Core close the old outbox with unavailable authority. This path
        // cannot open a scope/lease, measure input or dispatch a model. An old
        // in-flight invocation remains UNKNOWN, and unreleased cleanup stays blocked.
        val ports = object : MemoedPorts {
            override suspend fun authority(): String = error("EXPIRED_ANALYSIS_AUTHORITY_UNAVAILABLE")
            override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                val e = JSONObject(effect)
                val event = JSONObject().put("effectId", e.getString("id"))
                return if (e.getString("kind") == "cancel_operation")
                    event.put("type", "cleanup_finished").put("success", true).toString()
                else event.put("type", "effect_failed").put("error", "unknown").toString()
            }
        }
        val journal = object : MemoedJournal {
            override suspend fun commit(expectedRevision: Long, result: String) = durable.commit(expectedRevision, result)
            override suspend fun load(runId: String) = durable.load()
            override suspend fun claim(effectId: String, expectedRevision: Long) = durable.claim(effectId, expectedRevision)
            override suspend fun recordOutcome(effect: String, event: String) = durable.recordOutcome(effect, event)
            override suspend fun loadOutcome(effectId: String, kind: String) = durable.loadOutcome(effectId, kind)
        }
        val runtime = MemoedRuntime(::core, ports, journal, this)
        runtime.restore(id)
        runtime.run()
    }

    private fun current(record: AppServices.LatestRecord): JSONObject {
        check(store.generation() == record.generation) { "STALE_GENERATION" }
        val source = JSONObject(checkNotNull(store.source(record.id)))
        val version = JSONObject(record.version)
        check(source.getString("status") == "active" && !source.getBoolean("isSample") && source.getString("origin") != "shared" &&
            listOf("rowRevision", "contentRevision", "sourceEpoch").all { source.getLong(it) == version.getLong(it) }) { "ANALYSIS_SOURCE_CHANGED" }
        return source
    }

    private suspend fun attach(record: AppServices.LatestRecord, source: JSONObject, content: JSONObject,
        consentRevision: Long, automatic: AutomaticMediaAnalysis.Permit?) = coroutineScope {
        val runId = UUID.randomUUID().toString()
        val ports = object : MemoedPorts {
            override suspend fun authority() = store.authority(record.id, source.getLong("sourceEpoch"), SystemClock.elapsedRealtime())
            override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                fun commit() = store.execute(effect, record.id, record.generation, expectedCloudConsentRevision = consentRevision)
                return if (automatic != null && JSONObject(effect).getString("kind") == "commit_source") automatic.use(::commit)
                else commit()
            }
        }
        val runtime = MemoedRuntime(::core, ports, MemoedStoreJournal(store.journal(runId, record.id, record.generation)), this,
            engine = MemoedEngine.SOURCE, clockDomain = "android-boot-elapsed-v1", clock = SystemClock::elapsedRealtime)
        val now = SystemClock.elapsedRealtime()
        val mutation = JSONObject().put("type", "attach_derived_content").put("source", source).put("content", content)
            .put("recordedAtMs", maxOf(System.currentTimeMillis(), source.getLong("recordedAtMs")))
        runtime.start(JSONObject().put("runId", runId).put("clockDomain", "android-boot-elapsed-v1")
            .put("startedAtMs", now).put("stopAtMs", now + 120_000).put("mutation", mutation).toString())
        val view = JSONObject(checkNotNull(runtime.run()))
        check(view.getBoolean("saved") && view.getBoolean("indexed")) { "ANALYSIS_INDEX_PENDING" }
    }

    private class Inputs(var media: JSONObject, private val parts: Map<String, ByteArray>, private val audioDuration: Long?) {
        fun matches(other: JSONObject): Boolean {
            val same = JSONObject(other.toString()).put("acquisitionStartMs", media.getLong("acquisitionStartMs"))
                .put("acquisitionEndMs", media.getLong("acquisitionEndMs"))
            val expected = JSONObject(media.toString())
            if (audioDuration == null) {
                val old = same.getJSONArray("frames").getJSONObject(0)
                val frame = expected.getJSONArray("frames").getJSONObject(0)
                old.put("acquiredStartMs", frame.getLong("acquiredStartMs")).put("acquiredEndMs", frame.getLong("acquiredEndMs"))
            }
            return firebaseWireDigest(same) == firebaseWireDigest(expected)
        }
        fun bind(other: JSONObject) {
            check(matches(other)) { "ANALYSIS_SOURCE_CHANGED" }
            media = JSONObject(other.toString())
        }
        fun resolve(handle: JSONObject): ByteArray {
            val bytes = checkNotNull(parts[handle.getString("id")]) { "FOREIGN_ANALYSIS_INPUT" }
            check(hash(bytes) == handle.getString("sha256") && bytes.size.toLong() == handle.getLong("serializedBytes")) { "FOREIGN_ANALYSIS_INPUT" }
            return bytes
        }
        fun content(source: JSONObject, artifact: JSONObject): JSONObject {
            val candidates = artifact.getJSONArray("transcripts")
            val expected = if (audioDuration != null) media.getJSONArray("audioSegments") else media.getJSONArray("frames")
            check(candidates.length() == if (audioDuration != null) expected.length() else 1) { "ANALYSIS_INCOMPLETE" }
            val bodies = (0 until candidates.length()).map { index ->
                val candidate = candidates.getJSONObject(index)
                check(candidate.getLong("sourceRevision") == 1L && candidate.getString("method") ==
                    if (audioDuration != null) "capture_asr" else "vision") { "ANALYSIS_FOREIGN_RESULT" }
                check(candidate.getString("candidateMethod") ==
                    if (audioDuration != null) "speech_transcription" else "visible_text") { "ANALYSIS_RESULT_NOT_EXTRACTED_TEXT" }
                if (audioDuration != null) check(firebaseWireDigest(candidate.getJSONObject("anchor")) ==
                    firebaseWireDigest(expected.getJSONObject(index))) { "ANALYSIS_FOREIGN_ANCHOR" }
                else check(firebaseWireDigest(candidate.getJSONArray("frameRefs").getJSONObject(0)) ==
                    firebaseWireDigest(expected.getJSONObject(0)) && candidate.getJSONArray("frameRefs").length() == 1) { "ANALYSIS_FOREIGN_ANCHOR" }
                candidate.getString("text").also { check(it.isNotBlank()) { "ANALYSIS_EMPTY_RESULT" } }
            }
            val original = source.getJSONObject("original")
            val anchor = if (audioDuration != null) JSONObject().put("kind", "audio").put("startMs", 0).put("endMs", audioDuration)
                else JSONObject().put("kind", "frame").put("atMs", 0).put("frameSha256", original.getString("sha256"))
            return JSONObject().put("schemaVersion", 1).put("contentRevision", source.getLong("contentRevision"))
                .put("purpose", if (source.getString("origin") == "own_capture") "own_record" else "reference")
                .put("originalSha256", original.getString("sha256")).put("body", bodies.joinToString("\n"))
                .put("method", if (audioDuration != null) "asr" else "ocr")
                .put("methodVersion", if (audioDuration != null) "firebase-ai18.2.0:asr-v1" else "firebase-ai18.2.0:ocr-v1")
                .put("anchor", anchor)
        }
        fun close() = parts.values.forEach { it.fill(0) }
    }

    private fun inputs(source: JSONObject, id: String, record: AppServices.LatestRecord): Inputs {
        val original = source.getJSONObject("original")
        val raw = store.openCapturedMedia(record.id, record.generation, original.getString("sha256"), JSONObject(record.version)).use { reader ->
            check(reader.size in 1..10 * 1024 * 1024) { "ANALYSIS_INPUT_TOO_LARGE" }
            ByteArray(reader.size).also { out ->
                var at = 0
                while (at < out.size) { val count = reader.readAt(at.toLong(), out, at, out.size - at); check(count > 0); at += count }
            }
        }
        val parts = linkedMapOf<String, ByteArray>()
        try {
            val audio = JSONArray(); val frames = JSONArray(); var duration: Long? = null
            if (record.kind == "audio") {
                val size = raw.size - 44
                check(size in 2..3_840_000 && size % 2 == 0 && raw.copyOfRange(0, 44).contentEquals(recordingWavHeader(size))) {
                    "ANALYSIS_AUDIO_FORMAT_UNSUPPORTED"
                }
                duration = (size + 31L) / 32L
                for (offset in 0 until size step 320_000) {
                    val count = minOf(320_000, size - offset)
                    val part = ByteArray(44 + count).also {
                        recordingWavHeader(count).copyInto(it)
                        raw.copyInto(it, 44, 44 + offset, 44 + offset + count)
                    }
                    val partId = "$id:audio:${offset / 320_000}"; parts[partId] = part
                    audio.put(JSONObject().put("id", partId).put("sha256", hash(part)).put("mimeType", "audio/wav")
                        .put("startMs", offset / 32L).put("endMs", (offset + count + 31L) / 32L).put("serializedBytes", part.size))
                }
            } else {
                check(record.kind == "photo") { "ANALYSIS_FORMAT_UNSUPPORTED" }
                val mime = when {
                    raw.size >= 8 && raw.copyOfRange(0, 8).contentEquals(byteArrayOf(-119,80,78,71,13,10,26,10)) -> "image/png"
                    raw.size >= 3 && raw[0] == (-1).toByte() && raw[1] == (-40).toByte() && raw[2] == (-1).toByte() -> "image/jpeg"
                    else -> error("ANALYSIS_FORMAT_UNSUPPORTED")
                }
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
                check(bounds.outWidth in 1..4096 && bounds.outHeight in 1..4096) { "ANALYSIS_IMAGE_DIMENSIONS" }
                val partId = "$id:image"; parts[partId] = raw.copyOf()
                val now = SystemClock.elapsedRealtime()
                frames.put(JSONObject().put("id", partId).put("sha256", hash(raw)).put("mimeType", mime)
                    .put("acquiredStartMs", now).put("acquiredEndMs", now).put("serializedBytes", raw.size))
            }
            val start = if (duration != null) 0 else frames.getJSONObject(0).getLong("acquiredStartMs")
            val media = JSONObject().put("contextRef", id).put("clockDomain", if (duration != null) "original-pcm-samples" else "android-analysis-uptime")
                .put("acquisitionStartMs", start).put("acquisitionEndMs", duration ?: start + 1)
                .put("audioSegments", audio).put("frames", frames)
            return Inputs(media, parts, duration)
        } catch (failure: Throwable) { parts.values.forEach { it.fill(0) }; throw failure }
        finally { raw.fill(0) }
    }

    private companion object {
        fun hash(text: String) = hash(text.encodeToByteArray())
        fun hash(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
        fun core(input: String) = MemoedCore.process(input.encodeToByteArray()).decodeToString()
    }
}
