package co.twoweeks.memoed

import android.app.Instrumentation
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.SharedPreferences
import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.StoreException
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.OnDeviceModelStatus
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.PublicPreviewAPI
import dev.memoed.core.MemoedFirebaseSdkPort
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanInput
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanResult
import dev.memoed.core.inferenceReceipt
import dev.memoed.core.firebaseWireDigest
import example.memoed.MemoedCore
import example.memoed.MemoedEngine
import example.memoed.MemoedExecutionContext
import example.memoed.MemoedJournal
import example.memoed.MemoedPorts
import example.memoed.MemoedRuntime
import example.memoed.MemoedSourceStorePorts
import example.memoed.MemoedStoreJournal
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.json.JSONArray
import org.json.JSONObject
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.ByteArrayInputStream
import java.io.File
import java.io.ByteArrayOutputStream
import java.net.URI
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateFactory
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory

@Suppress("DEPRECATION")
class FirstValueJourneyTest : InstrumentationTestCase() {
    fun testProductUsesItsOwnInstallNamespace() {
        val context = instrumentation.targetContext

        assertEquals("co.twoweeks.memoedagent.debug", context.packageName)
        assertNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    }

    fun testNoteSearchAndOriginalSurviveStoreReopen() = runBlocking {
        withStoreFixture { context -> checkStoreReopen(context) }
    }

    fun testMediaAnalysisIndexesPhotoAndAudioWithoutChangingOriginals() = runBlocking {
        for (kind in listOf(MediaKind.PHOTO, MediaKind.AUDIO)) withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("synthetic gate code 8462")
            val raw = if (kind == MediaKind.PHOTO) {
                ByteArrayOutputStream().use { output ->
                    Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).let { bitmap ->
                        try { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) }
                        finally { bitmap.recycle() }
                    }
                    output.toByteArray()
                }
            } else recordingWavHeader(320_002) + ByteArray(320_002)
            val id: String
            var analysisId = ""
            var previousQuestionId = ""
            AppServices.open(context, cloud.host()).use { services ->
                id = services.saveMedia(kind, ownCapture = kind == MediaKind.AUDIO) { it.write(raw) }
                val record = checkNotNull(services.currentRecord(id))
                assertNull(record.originalBody)
                val previousQuestion = services.questions.text("synthetic previous question", "en")
                previousQuestionId = previousQuestion.id
                services.setPurposeConsent("cloudAi", true)
                val result = services.mediaAnalysis.run(record, "en")
                analysisId = result.runId
                val diagnostic = if (result.status == "completed") "completed" else ProtectedStore(context, AppServices.OWNER).use { store ->
                    val state = JSONObject(checkNotNull(store.mediaAnalysisJournal(result.runId, id, record.generation).load()))
                        .getJSONObject("state")
                    "reason=${state.opt("reason")} host=${state.opt("hostFailures")} inference=${state.opt("inferenceError")}"
                }
                assertEquals(diagnostic, "completed", result.status)
                assertTrue(result.attached)
                assertEquals(1, cloud.scopeOpens)
                assertEquals(if (kind == MediaKind.AUDIO) 2 else 1, cloud.generations)
                assertEquals(cloud.generations, cloud.measurements)
                assertEquals(cloud.generations, cloud.resolved.toSet().size)
                val card = services.search("8462").cards.single()
                assertEquals(id, card.sourceId)
                assertEquals(if (kind == MediaKind.AUDIO) "own_record" else "reference", card.purpose)
                val attached = checkNotNull(services.currentRecord(id))
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(attached.media))))
                assertEquals(1, JSONObject(attached.version).getInt("contentRevision"))
                assertEquals(2, JSONObject(attached.version).getInt("rowRevision"))
                val opened = services.readEvidenceOriginal(card, false)
                assertNull("Derived text must not replace the original media", opened.text)
                val openedBytes = checkNotNull(opened.media).use { reader ->
                    ByteArray(reader.size).also { assertEquals(it.size, reader.readAt(0, it, 0, it.size)) }
                }
                assertTrue(raw.contentEquals(openedBytes))
                assertEquals(kind.wire, JSONObject(checkNotNull(opened.target)).getString("kind"))
                services.prepare(card)
                services.correctRecord(attached, "synthetic gate code 9231")
                assertTrue(runCatching { services.readEvidenceOriginal(card, false).media?.close() }.isFailure)
                assertTrue(services.search("8462").cards.isEmpty())
                assertEquals(id, services.search("9231").cards.single().sourceId)
                assertTrue(services.preparations().isEmpty())
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(services.currentRecord(id)?.media))))
                assertTrue(runCatching { services.mediaAnalysis.run(checkNotNull(services.currentRecord(id)), "en") }.isFailure)
                assertEquals(if (kind == MediaKind.AUDIO) 2 else 1, cloud.generations)
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                assertEquals(previousQuestionId, store.latestQuestion(store.generation()))
                assertEquals(analysisId, store.mediaAnalysisRun(id, store.generation()))
            }
            AppServices.open(context).use { services ->
                assertEquals(id, services.search("9231").cards.single().sourceId)
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(services.currentRecord(id)?.media))))
            }
        }
    }

    fun testNewMediaAutomaticallyAnalyzesOnlyAfterItsOwnConsent() = runBlocking {
        withStoreFixture { context ->
            val settings = "synthetic-auto-${UUID.randomUUID()}"
            val rejectPendingWrite = AtomicBoolean()
            val preferences = context.getSharedPreferences(settings, Context.MODE_PRIVATE)
            val settingsContext = object : ContextWrapper(context) {
                override fun getSharedPreferences(name: String, mode: Int): SharedPreferences = object : SharedPreferences by preferences {
                    override fun edit(): SharedPreferences.Editor {
                        val editor = preferences.edit()
                        return object : SharedPreferences.Editor by editor {
                            private var writingPending = false
                            override fun putString(key: String?, value: String?): SharedPreferences.Editor {
                                writingPending = key == "pending"
                                editor.putString(key, value)
                                return this
                            }
                            override fun commit(): Boolean {
                                if (!writingPending || !rejectPendingWrite.compareAndSet(true, false)) return editor.commit()
                                editor.apply()
                                return false
                            }
                        }
                    }
                }
                override fun getSystemService(name: String): Any? =
                    if (name == Context.CONNECTIVITY_SERVICE) null else super.getSystemService(name)
            }
            val cloud = SyntheticMediaCloud("Synthetic automatic analysis 2486")
            val online = AtomicBoolean(true)
            fun application() = (Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, settingsContext)
                as SyntheticQuestionsApplication).apply {
                host = Questions.Host(online = online::get, routeFor = cloud.host().routeFor)
            }
            val audio = recordingWavHeader(320) + ByteArray(320)
            val photo = ByteArrayOutputStream().use { output ->
                Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).let { image ->
                    try { check(image.compress(Bitmap.CompressFormat.PNG, 100, output)) }
                    finally { image.recycle() }
                }
                output.toByteArray()
            }
            suspend fun MemoedApplication.saveNew(kind: MediaKind, raw: ByteArray): String {
                val id = useStore { saveMedia(kind, time = 1, ownCapture = true) { it.write(raw) } }
                finishMediaWrite(MediaWriteResult(id))
                return id
            }
            suspend fun MemoedApplication.awaitAnalysis(id: String, status: AutomaticMediaAnalysis.Status) {
                withTimeout(10_000) { automaticMedia.state.first { it.statusFor(id) == status } }
            }
            try {
                val app = application()
                val (old, saved, failed) = try {
                    val old = app.useStore { saveMedia(MediaKind.PHOTO) { it.write(photo) } }
                    val question = app.useStore { questions.text("Synthetic previous question", "en") }
                    val first = app.saveNew(MediaKind.AUDIO, audio)
                    app.awaitAnalysis(first, AutomaticMediaAnalysis.Status.NEEDS_CONSENT)
                    assertEquals(0, cloud.scopeOpens)
                    assertEquals(0, cloud.generations)
                    app.chooseAutomaticMedia(true).await()
                    app.awaitAnalysis(first, AutomaticMediaAnalysis.Status.WAITING_CLOUD)
                    app.useStore {
                        assertFalse(purposeConsent().cloudAi)
                        assertFalse(purposeConsent().sync)
                        assertFalse(purposeConsent().share)
                    }
                    assertEquals(0, cloud.scopeOpens)
                    assertEquals(0, cloud.generations)
                    app.changePurposeConsent("cloudAi", true).await()
                    app.awaitAnalysis(first, AutomaticMediaAnalysis.Status.COMPLETE)
                    assertEquals(1, cloud.scopeOpens)
                    assertEquals(1, cloud.generations)
                    app.finishMediaWrite(MediaWriteResult(first))
                    val next = app.saveNew(MediaKind.PHOTO, photo)
                    app.awaitAnalysis(next, AutomaticMediaAnalysis.Status.COMPLETE)
                    assertEquals(2, cloud.scopeOpens)
                    assertEquals(2, cloud.generations)
                    app.useStore {
                        assertTrue(purposeConsent().cloudAi)
                        assertFalse(purposeConsent().sync)
                        assertFalse(purposeConsent().share)
                        assertNull(currentRecord(old)?.originalBody)
                        assertEquals(question.id, questions.restore()?.id)
                        assertEquals(setOf(first, next), search("2486").cards.map { it.sourceId }.toSet())
                        assertTrue(audio.contentEquals(readSmallMedia(checkNotNull(currentRecord(first)?.media))))
                        assertTrue(photo.contentEquals(readSmallMedia(checkNotNull(currentRecord(next)?.media))))
                    }
                    rejectPendingWrite.set(true)
                    val originalOnly = app.useStore { saveMedia(MediaKind.PHOTO) { it.write(photo) } }
                    assertEquals(originalOnly, app.finishMediaWrite(MediaWriteResult(originalOnly)).id)
                    app.awaitAnalysis(originalOnly, AutomaticMediaAnalysis.Status.FAILED)
                    assertFalse(preferences.getString("pending", "").orEmpty().contains(originalOnly))
                    app.resumeAutomaticMedia()
                    app.useStore {
                        val record = checkNotNull(currentRecord(originalOnly))
                        assertNull(record.originalBody)
                        assertTrue(photo.contentEquals(readSmallMedia(checkNotNull(record.media))))
                    }
                    assertEquals(2, cloud.scopeOpens)
                    assertEquals(2, cloud.generations)
                    cloud.failMeasurements = 1
                    val failed = app.saveNew(MediaKind.PHOTO, photo)
                    app.awaitAnalysis(failed, AutomaticMediaAnalysis.Status.FAILED)
                    assertEquals(3, cloud.scopeOpens)
                    assertEquals(2, cloud.generations)
                    Triple(old, next, failed)
                } finally { app.useStore { close() } }

                val restarted = application()
                val waiting = try {
                    assertTrue(restarted.automaticMediaAllowed())
                    restarted.finishMediaWrite(MediaWriteResult(saved))
                    restarted.awaitAnalysis(saved, AutomaticMediaAnalysis.Status.COMPLETE)
                    restarted.finishMediaWrite(MediaWriteResult(failed))
                    restarted.awaitAnalysis(failed, AutomaticMediaAnalysis.Status.FAILED)
                    assertEquals(3, cloud.scopeOpens)
                    assertEquals(2, cloud.generations)
                    cloud.beforeReturn = { restarted.automaticMedia.choose(AutomaticMediaAnalysis.Choice.DISABLED) }
                    val revoked = restarted.saveNew(MediaKind.AUDIO, audio)
                    restarted.awaitAnalysis(revoked, AutomaticMediaAnalysis.Status.FAILED)
                    assertFalse(restarted.automaticMediaAllowed())
                    assertEquals(4, cloud.scopeOpens)
                    assertEquals(3, cloud.generations)
                    restarted.useStore {
                        assertNull(currentRecord(old)?.originalBody)
                        assertNull(currentRecord(revoked)?.originalBody)
                        assertTrue(audio.contentEquals(readSmallMedia(checkNotNull(currentRecord(revoked)?.media))))
                    }
                    cloud.beforeReturn = null
                    online.set(false)
                    restarted.chooseAutomaticMedia(true).await()
                    val first = restarted.saveNew(MediaKind.AUDIO, audio)
                    val second = restarted.saveNew(MediaKind.PHOTO, photo)
                    restarted.awaitAnalysis(second, AutomaticMediaAnalysis.Status.WAITING_NETWORK)
                    assertEquals(4, cloud.scopeOpens)
                    first to second
                } finally { restarted.useStore { close() } }

                val recovered = application()
                try {
                    online.set(true)
                    recovered.resumeAutomaticMedia()
                    recovered.awaitAnalysis(waiting.second, AutomaticMediaAnalysis.Status.COMPLETE)
                    recovered.useStore {
                        listOf(waiting.first, waiting.second).forEach { id ->
                            assertEquals("Synthetic automatic analysis 2486", currentRecord(id)?.originalBody)
                        }
                    }
                    assertEquals(6, cloud.scopeOpens)
                    assertEquals(5, cloud.generations)
                } finally { recovered.useStore { close() } }
            } finally { context.deleteSharedPreferences(settings) }
        }
    }

    fun testMediaAnalysisBlocksCloudOffAndRevokedLateResultWithoutFreshDispatch() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("withheld synthetic transcription 8462")
            AppServices.open(context, cloud.host()).use { services ->
                val raw = recordingWavHeader(320) + ByteArray(320)
                val id = services.saveMedia(MediaKind.AUDIO, ownCapture = true) { it.write(raw) }
                val record = checkNotNull(services.currentRecord(id))
                assertTrue(runCatching { services.mediaAnalysis.run(record, "en") }.isFailure)
                assertEquals(0, cloud.scopeOpens)
                assertEquals(0, cloud.measurements)
                assertEquals(0, cloud.generations)
                services.setPurposeConsent("cloudAi", true)
                cloud.beforeReturn = { services.setPurposeConsent("cloudAi", false) }
                runCatching { services.mediaAnalysis.run(record, "en") }
                assertEquals(1, cloud.generations)
                assertNull(services.currentRecord(id)?.originalBody)
                assertTrue(services.search("8462").cards.isEmpty())
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(record.media))))
                services.setPurposeConsent("cloudAi", true)
                cloud.beforeReturn = null
                runCatching { services.mediaAnalysis.run(record, "en") }
                assertEquals("An old request must not become a fresh scope", 1, cloud.scopeOpens)
                assertEquals(1, cloud.generations)
                assertNull(services.currentRecord(id)?.originalBody)
            }
        }
    }

    fun testMediaAttachmentRechecksConsentInsideTheCanonicalCommit() = runBlocking {
        withStoreFixture { context ->
            val raw = recordingWavHeader(320) + ByteArray(320)
            val id = AppServices.open(context).use { services ->
                services.saveMedia(MediaKind.AUDIO, ownCapture = true) { it.write(raw) }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val source = JSONObject(checkNotNull(store.source(id)))
                val generation = store.generation()
                val consent = store.setPurposeConsent("cloudAi", true)
                val content = JSONObject().put("schemaVersion", 1).put("contentRevision", 1).put("purpose", "own_record")
                    .put("originalSha256", source.getJSONObject("original").getString("sha256"))
                    .put("body", "withheld synthetic code 8462").put("method", "asr").put("methodVersion", "fixture-asr-v1")
                    .put("anchor", JSONObject().put("kind", "audio").put("startMs", 0).put("endMs", 10))
                var rejected = false
                val ports = object : MemoedPorts {
                    override suspend fun authority() = store.authority(id, source.getLong("sourceEpoch"), SystemClock.elapsedRealtime())
                    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                        if (JSONObject(effect).getString("kind") == "commit_source") store.setPurposeConsent("cloudAi", false)
                        return try { store.execute(effect, id, generation, expectedCloudConsentRevision = consent.revision) }
                        catch (failure: StoreException) { rejected = failure.code == "ANALYSIS_SCOPE_DENIED"; throw failure }
                    }
                }
                val runId = UUID.randomUUID().toString()
                val runtime = MemoedRuntime({ MemoedCore.process(it.encodeToByteArray()).decodeToString() }, ports,
                    MemoedStoreJournal(store.journal(runId, id, generation)), this, engine = MemoedEngine.SOURCE,
                    clockDomain = "android-boot-elapsed-v1", clock = SystemClock::elapsedRealtime)
                val now = SystemClock.elapsedRealtime()
                runtime.start(JSONObject().put("runId", runId).put("clockDomain", "android-boot-elapsed-v1")
                    .put("startedAtMs", now).put("stopAtMs", now + 120_000).put("mutation", JSONObject()
                        .put("type", "attach_derived_content").put("source", source).put("content", content)
                        .put("recordedAtMs", source.getLong("recordedAtMs"))).toString())
                runtime.run()
                assertTrue("Canonical commit must refuse a consent withdrawal after host authorization", rejected)
                assertTrue(JSONObject(checkNotNull(store.source(id))).isNull("content"))
                assertEquals(1, JSONObject(checkNotNull(store.source(id))).getInt("rowRevision"))
                assertTrue(raw.contentEquals(store.original(id)))
            }
        }
    }

    fun testMediaAnalysisDoesNotPublishVisualDescriptionAsOcr() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("synthetic visual interpretation").apply { visionMethod = "visual_description" }
            val raw = ByteArrayOutputStream().use { output ->
                Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).let { bitmap ->
                    try { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) }
                    finally { bitmap.recycle() }
                }
                output.toByteArray()
            }
            AppServices.open(context, cloud.host()).use { services ->
                val id = services.saveMedia(MediaKind.PHOTO) { it.write(raw) }
                val record = checkNotNull(services.currentRecord(id))
                services.setPurposeConsent("cloudAi", true)
                runCatching { services.mediaAnalysis.run(record, "en") }
                assertEquals(1, cloud.generations)
                assertNull("A visual interpretation is not extracted visible text", services.currentRecord(id)?.originalBody)
                assertTrue(services.search("interpretation").cards.isEmpty())
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(record.media))))
            }
        }
    }

    fun testMediaAnalysisManualRetryStartsANewGrantOnlyAfterKnownUnusedFailure() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("synthetic retry code 8462").apply { failMeasurements = 1 }
            var firstId = ""
            var secondId = ""
            var sourceId = ""
            AppServices.open(context, cloud.host()).use { services ->
                val raw = recordingWavHeader(320) + ByteArray(320)
                sourceId = services.saveMedia(MediaKind.AUDIO, ownCapture = true) { it.write(raw) }
                val record = checkNotNull(services.currentRecord(sourceId))
                services.setPurposeConsent("cloudAi", true)
                val first = services.mediaAnalysis.run(record, "en")
                firstId = first.runId
                assertFalse(first.attached)
                assertEquals(0, cloud.generations)
                val second = services.mediaAnalysis.run(record, "en")
                secondId = second.runId
                assertTrue("An explicit retry after a known-unused terminal failure must work", second.attached)
                assertFalse(firstId == secondId)
                assertEquals(2, cloud.scopeOpens)
                assertEquals(2, cloud.measurements)
                assertEquals(1, cloud.generations)
                assertEquals(sourceId, services.search("8462").cards.single().sourceId)
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(services.currentRecord(sourceId)?.media))))
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val generation = store.generation()
                assertEquals(secondId, store.mediaAnalysisRun(sourceId, generation))
                assertNotNull("The prior run and its original failure stay protected", store.mediaAnalysisJournal(firstId, sourceId, generation).load())
            }
        }
    }

    fun testMediaAnalysisManualRetryCannotFreshenUnknownGeneration() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("synthetic unknown result").apply { unknownGeneration = true }
            AppServices.open(context, cloud.host()).use { services ->
                val id = services.saveMedia(MediaKind.AUDIO, ownCapture = true) { it.write(recordingWavHeader(320) + ByteArray(320)) }
                val record = checkNotNull(services.currentRecord(id))
                services.setPurposeConsent("cloudAi", true)
                val first = services.mediaAnalysis.run(record, "en")
                assertFalse(first.attached)
                cloud.unknownGeneration = false
                runCatching { services.mediaAnalysis.run(record, "en") }.onSuccess { assertFalse(it.attached) }
                assertEquals(1, cloud.scopeOpens)
                assertEquals(1, cloud.generations)
                assertNull(services.currentRecord(id)?.originalBody)
            }
        }
    }

    fun testMediaAnalysisRestartsExpiredPreDispatchRunWithoutReusingItsLease() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("synthetic recovered code 8462")
            val raw = recordingWavHeader(320) + ByteArray(320)
            val sourceId = AppServices.open(context).use { services ->
                services.setPurposeConsent("cloudAi", true)
                services.saveMedia(MediaKind.AUDIO, ownCapture = true) { it.write(raw) }
            }
            val oldId = UUID.randomUUID().toString()
            val started = System.currentTimeMillis() - 125_000
            val deadline = started + 120_000
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val scope = JSONObject().put("digest", "b".repeat(64)).put("epoch", 1).put("sourceRevision", 1)
                    .put("serverSequence", 1).put("cloudAi", true).put("sync", false).put("share", false)
                    .put("sources", JSONArray()).put("sourceVersions", JSONArray())
                val media = JSONObject().put("contextRef", oldId).put("clockDomain", "original-pcm-samples")
                    .put("acquisitionStartMs", 0).put("acquisitionEndMs", 10).put("frames", JSONArray())
                    .put("audioSegments", JSONArray().put(JSONObject().put("id", "$oldId:audio:0")
                        .put("sha256", MessageDigest.getInstance("SHA-256").digest(raw).toHexString())
                        .put("mimeType", "audio/wav").put("startMs", 0).put("endMs", 10).put("serializedBytes", raw.size)))
                val spec = JSONObject().put("runId", oldId).put("requestKey", oldId).put("ownerId", "synthetic-media-owner")
                    .put("kind", "capture").put("analysisOnly", true).put("locale", "en").put("scope", scope)
                    .put("lease", JSONObject().put("generation", 3).put("expiresAtMs", deadline - 1_000))
                    .put("nowMs", started).put("deadlineMs", deadline).put("stopAtMs", deadline)
                    .put("inputRef", oldId).put("media", media).put("audioChunks", 1).put("includeVision", false)
                    .put("records", JSONArray())
                val response = JSONObject(MemoedCore.process(JSONObject().put("schemaVersion", 1).put("operation", "runtime_begin")
                    .put("spec", spec).put("configuration", AndroidVoiceQuestions.captureConfiguration())
                    .toString().encodeToByteArray()).decodeToString())
                assertTrue(response.toString(), response.getBoolean("ok"))
                val authority = ProtectedStore.QuestionAuthority("synthetic-media-owner", 3, deadline - 1_000, deadline, "b".repeat(64))
                assertTrue(store.mediaAnalysisJournal(oldId, sourceId, store.generation(), authority).commit(0,
                    response.getJSONObject("result").toString(), consentRevision = store.purposeConsent().revision,
                    registrationDigest = "b".repeat(64)))
            }
            AppServices.open(context, cloud.host()).use { services ->
                val result = services.mediaAnalysis.run(checkNotNull(services.currentRecord(sourceId)), "en")
                assertTrue(result.attached)
                assertFalse(oldId == result.runId)
                assertEquals(1, cloud.scopeOpens)
                assertEquals(1, cloud.generations)
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val prior = JSONObject(checkNotNull(store.mediaAnalysisJournal(oldId, sourceId, store.generation()).load()))
                    .getJSONObject("state")
                assertEquals(deadline, prior.getJSONObject("spec").getLong("deadlineMs"))
                assertEquals(deadline - 1_000, prior.getJSONObject("spec").getJSONObject("lease").getLong("expiresAtMs"))
                assertEquals(0, prior.getJSONObject("ledger").getInt("unknown"))
            }
        }
    }

    fun testAudioSearchOpensTheCheckedChunkStartAndCorrectionKeepsTheWholeOriginal() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("unused").apply {
                stepTexts[0] = "first section without the code"
                stepTexts[1] = "synthetic booking code 8462"
            }
            val raw = recordingWavHeader(640_000) + ByteArray(640_000)
            AppServices.open(context, cloud.host()).use { services ->
                val id = services.saveMedia(MediaKind.AUDIO, ownCapture = true) { it.write(raw) }
                services.setPurposeConsent("cloudAi", true)
                assertTrue(services.mediaAnalysis.run(checkNotNull(services.currentRecord(id)), "en").attached)
                val evidence = services.search("8462").cards.single()
                val original = services.readEvidenceOriginal(evidence, false)
                val target = JSONObject(checkNotNull(original.target))
                assertEquals(10_000, target.getInt("seekMs"))
                assertEquals(20_000, target.getInt("durationMs"))
                val opened = checkNotNull(original.media).use { reader ->
                    ByteArray(reader.size).also { assertEquals(it.size, reader.readAt(0, it, 0, it.size)) }
                }
                assertTrue(raw.contentEquals(opened))
                services.correctRecord(checkNotNull(services.currentRecord(id)), "synthetic corrected code 9231")
                val corrected = services.readEvidenceOriginal(services.search("9231").cards.single(), false)
                assertEquals("A correction has no invented word-to-audio alignment", 0,
                    JSONObject(checkNotNull(corrected.target)).getInt("seekMs"))
                corrected.media?.close()
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(services.currentRecord(id)?.media))))
                assertEquals(2, cloud.generations)
            }
        }
    }

    fun testAnalyzedMediaAndCorrectionsRemainVerifiedQuestionSources() = runBlocking {
        for (kind in listOf(MediaKind.PHOTO, MediaKind.AUDIO)) withStoreFixture { context ->
            val cloud = SyntheticMediaCloud("synthetic gate code 8462")
            val capture = cloud.host()
            val requested = mutableListOf<List<String>>()
            val host = Questions.Host(online = { true }, routeFor = { request ->
                if (request.captureMedia != null) capture.routeFor(request) else {
                    requested.add(request.sourceVersions)
                    null // Inspect admission only; this fixture never dispatches a question model.
                }
            })
            val raw = if (kind == MediaKind.PHOTO) ByteArrayOutputStream().use { output ->
                Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).let { bitmap ->
                    try { check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) }
                    finally { bitmap.recycle() }
                }
                output.toByteArray()
            } else recordingWavHeader(320) + ByteArray(320)
            val id: String
            val originalCard: AppServices.Evidence
            AppServices.open(context, host).use { services ->
                id = services.saveMedia(kind, ownCapture = kind == MediaKind.AUDIO) { it.write(raw) }
                services.setPurposeConsent("cloudAi", true)
                assertTrue(services.mediaAnalysis.run(checkNotNull(services.currentRecord(id)), "en").attached)
                originalCard = services.search("8462").cards.single()
                assertEquals("Verified analyzed media must be available to normal questions", listOf(id),
                    services.questionOriginals("8462", JSONObject(originalCard.access).getLong("generation")).map { it.sourceId })
                services.questions.text("8462", "en") { services.questionOriginals("8462", it) }
                assertEquals(1, requested.single().size)
            }
            fun projection(card: AppServices.Evidence): JSONObject = ProtectedStore(context, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                val snapshot = checkNotNull(store.questionTextSource(card.access, card.card,
                    { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
                    { request, bytes -> MemoedCore.processOriginal(request.encodeToByteArray(), bytes).decodeToString() }))
                JSONObject(snapshot.record).getJSONObject("content")
            }
            assertEquals(if (kind == MediaKind.PHOTO) "ocr" else "asr", projection(originalCard).getString("method"))
            val corrected: AppServices.Evidence
            AppServices.open(context, host).use { services ->
                services.correctRecord(checkNotNull(services.currentRecord(id)), "synthetic corrected code 9231")
                corrected = services.search("9231").cards.single()
                assertEquals(listOf(id), services.questionOriginals("9231", JSONObject(corrected.access).getLong("generation")).map { it.sourceId })
                services.questions.text("9231", "en") { services.questionOriginals("9231", it) }
                assertEquals(2, requested.size)
                assertEquals(1, requested.last().size)
                assertTrue(raw.contentEquals(services.readSmallMedia(checkNotNull(services.currentRecord(id)?.media))))
                assertTrue(runCatching { services.readEvidenceOriginal(originalCard, false).media?.close() }.isFailure)
                assertEquals(1, cloud.generations)
            }
            val content = projection(corrected)
            assertEquals("user_correction", content.getString("method"))
            assertEquals("synthetic corrected code 9231", content.getString("body"))
            assertEquals("user_correction", content.getJSONObject("anchor").getString("kind"))
            assertTrue(JSONObject(requested.first().single()).getString("contentDigest") !=
                JSONObject(requested.last().single()).getString("contentDigest"))
        }
    }

    private suspend fun checkStoreReopen(context: Context) {
        val token = "memoed" + UUID.randomUUID().toString().take(8)
        val body = "합성 메모 🏖️ é $token"
        val id = UUID.randomUUID()
        AppServices.open(context).use { services ->
            assertEquals(id.toString(), services.saveNote(body, id = id))
        }
        AppServices.open(context).use { services ->
            val found = services.search(token).cards.single()
            assertEquals(id.toString(), found.sourceId)
            assertTrue(services.openOriginalText(found).contains(token))
        }
        ProtectedStore(context, AppServices.OWNER).use { store ->
            assertEquals(body, store.original(id.toString()).decodeToString())
        }
    }

    fun testFeedTextOriginalReportsAuthenticationFailureAsIntegrityFailure() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val id = services.saveNote("Synthetic feed original for the authentication boundary")
                val record = checkNotNull(services.currentRecord(id))
                val original = File(context.filesDir, "MemoedStore/Media").listFiles { file ->
                    file.isFile && file.extension == "blob"
                }!!.single()
                val envelope = original.readText()
                val field = "\"ciphertext\":\""
                val offset = envelope.indexOf(field)
                check(offset >= 0)
                val first = offset + field.length
                val replacement = if (envelope[first] == 'A') 'B' else 'A'
                original.writeText(envelope.replaceRange(first, first + 1, replacement.toString()))
                val result = runCatching { services.openOriginalText(record) }
                assertEquals("Feed original must use the preview invalidation error",
                    "ORIGINAL_INTEGRITY_FAILED", (result.exceptionOrNull() as? StoreException)?.code)
            }
        }
    }

    fun testFeedMediaPreflightReportsAuthenticationFailureAsIntegrityFailure() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val id = services.saveMedia(MediaKind.PHOTO) { it.write(byteArrayOf(1, 2, 3)) }
                val record = checkNotNull(services.currentRecord(id))
                val media = checkNotNull(record.media)
                val database = File(context.filesDir, "MemoedStore/main.sqlite")
                SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
                    val payload = db.rawQuery("SELECT payload FROM records WHERE kind='source' AND id=?", arrayOf(id)).use { rows ->
                        check(rows.moveToFirst())
                        rows.getBlob(0)
                    }
                    val representation = JSONObject(payload.decodeToString())
                    val ciphertext = representation.getString("ciphertext")
                    val replacement = if (ciphertext.first() == 'A') 'B' else 'A'
                    representation.put("ciphertext", replacement + ciphertext.drop(1))
                    db.execSQL("UPDATE records SET payload=? WHERE kind='source' AND id=?",
                        arrayOf(representation.toString().encodeToByteArray(), id))
                }
                val result = runCatching { services.openMedia(media, JSONObject(record.version)).close() }
                assertEquals("Media preflight must use the preview invalidation error",
                    "ORIGINAL_INTEGRITY_FAILED", (result.exceptionOrNull() as? StoreException)?.code)
            }
        }
    }

    fun testCorrectionInvalidatesOnlyDependentPreparation() = runBlocking {
        withStoreFixture { context -> checkCorrection(context) }
    }

    private suspend fun checkCorrection(context: Context) {
        val token = UUID.randomUUID().toString().take(8)
        val recordTerm = "record" + token
        val referenceTerm = "reference" + token
        val correctedTerm = "corrected" + token
        val original = "합성 기록 🏖️ $recordTerm"
        val reference = "합성 참고 e\u0301 $referenceTerm"
        val recordId: String
        val referenceId: String
        AppServices.open(context).use { services ->
            recordId = services.saveNote(original)
            referenceId = services.saveNote(reference, reference = true)
            val record = services.search(recordTerm).cards.single()
            val excerpt = services.search(referenceTerm).cards.single()
            assertEquals("own_record", record.purpose)
            assertEquals("reference", excerpt.purpose)
            services.prepare(record)
            services.prepare(excerpt)
            assertEquals(setOf(recordId, referenceId), services.preparations().map { it.sourceId }.toSet())
            services.correct(record, "합성 정정 $correctedTerm")
            assertTrue(runCatching { services.prepare(record) }.isFailure)
            assertEquals(listOf(referenceId), services.preparations().map { it.sourceId })
            assertEquals(recordId, services.search(correctedTerm).cards.single().sourceId)
        }
        AppServices.open(context).use { services ->
            assertEquals(listOf(referenceId), services.preparations().map { it.sourceId })
            assertTrue(services.search(referenceTerm).cards.single().excerpt.contains(referenceTerm))
        }
        ProtectedStore(context, AppServices.OWNER).use { store ->
            assertEquals(original, store.original(recordId).decodeToString())
            assertEquals(reference, store.original(referenceId).decodeToString())
        }
    }

    fun testDraftSurvivesActivityRecreation() {
        val context = instrumentation.targetContext
        val launch = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        val original = instrumentation.startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
        val body = "합성 초안 🏖️"
        try {
            val endReady = SystemClock.uptimeMillis() + 5_000
            var ready = false
            do {
                instrumentation.runOnMainSync {
                    ready = original.findViewById<View>(R.id.open_note_composer)?.let { it.isShown && it.isEnabled } == true
                }
                if (ready) break
                SystemClock.sleep(25)
            } while (SystemClock.uptimeMillis() < endReady)
            assertTrue("Note composer entry is ready", ready)
            instrumentation.runOnMainSync {
                assertTrue(original.findViewById<View>(R.id.open_note_composer).performClick())
            }
            var input: EditText? = null
            val endSheet = SystemClock.uptimeMillis() + 5_000
            do {
                instrumentation.runOnMainSync {
                    input = android.view.inspector.WindowInspector.getGlobalWindowViews()
                        .firstNotNullOfOrNull { it.findViewById<EditText>(R.id.note_input) }
                }
                if (input != null) break
                SystemClock.sleep(25)
            } while (SystemClock.uptimeMillis() < endSheet)
            val note = checkNotNull(input)
            instrumentation.runOnMainSync {
                note.setText(body)
                original.recreate()
            }
            val recreated = checkNotNull(instrumentation.waitForMonitorWithTimeout(monitor, 5_000))
            assertNotSame(original, recreated)
            var restored = ""
            val endRestore = SystemClock.uptimeMillis() + 5_000
            do {
                instrumentation.runOnMainSync {
                    val reopened = android.view.inspector.WindowInspector.getGlobalWindowViews()
                        .firstNotNullOfOrNull { it.findViewById<EditText>(R.id.note_input) }
                    if (reopened != null) restored = reopened.text.toString()
                }
                if (restored == body) break
                SystemClock.sleep(25)
            } while (SystemClock.uptimeMillis() < endRestore)
            instrumentation.runOnMainSync { recreated.finish() }
            assertEquals(body, restored)
        } finally {
            instrumentation.removeMonitor(monitor)
        }
    }

    fun testStagedTextResumesWithoutReplacingRun() = runBlocking {
        withStoreFixture { context ->
            val body = "memoedstaged" + UUID.randomUUID().toString().take(8)
            val stage = stageCapture(context, body, sourceCommitted = false)
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                assertEquals(0, services.unresolvedCaptures)
                val card = services.search(body).cards.single()
                assertEquals(stage.sourceId, card.sourceId)
                assertEquals(body, services.openOriginalText(card))
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val run = checkNotNull(store.journal(stage.runId, stage.sourceId, stage.generation).load(stage.runId))
                assertTrue(JSONObject(run).getJSONObject("view").getBoolean("saved"))
            }
        }
    }

    fun testCommittedNoteRetryRebuildsMissingProjectionInTheOpenStore() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val body = "memoedindex" + UUID.randomUUID().toString().take(8)
                val stage = stageCapture(context, body, sourceCommitted = true)
                assertTrue(services.search(body).cards.isEmpty())
                assertEquals(stage.sourceId, services.saveNote(body, id = UUID.fromString(stage.sourceId)))
                assertEquals(stage.sourceId, services.search(body).cards.single().sourceId)
            }
        }
    }

    fun testExpiredStagedTextRecoversOnceAcrossTwoRestarts() = runBlocking {
        withStoreFixture { context ->
            val note = "memoedexpirednote"
            val excerpt = "memoedexpiredreference"
            val stagedNote = stageCapture(context, note, sourceCommitted = false, expired = true)
            val stagedExcerpt = stageCapture(context, excerpt, sourceCommitted = false, expired = true, reference = true)
            repeat(2) {
                AppServices.open(context).use { services ->
                    services.recoverCaptures()
                    assertEquals(0, services.unresolvedCaptures)
                    val notes = services.search(note)
                    assertEquals(2, notes.checked)
                    val noteCard = notes.cards.single()
                    assertEquals(stagedNote.sourceId, noteCard.sourceId)
                    assertEquals("own_record", noteCard.purpose)
                    assertEquals(note, services.openOriginalText(noteCard))
                    val excerptCard = services.search(excerpt).cards.single()
                    assertEquals(stagedExcerpt.sourceId, excerptCard.sourceId)
                    assertEquals("reference", excerptCard.purpose)
                    assertEquals(excerpt, services.openOriginalText(excerptCard))
                }
                ProtectedStore(context, AppServices.OWNER).use { store ->
                    for ((stage, kind) in listOf(stagedNote to "note", stagedExcerpt to "web")) {
                        val source = JSONObject(checkNotNull(store.source(stage.sourceId)))
                        assertEquals(kind, source.getString("kind"))
                        assertEquals(stage.handle, source.getJSONObject("original").getString("handle"))
                    }
                }
            }
        }
    }

    fun testStagedPhotoResumesWithoutProviderOrReplacementRun() = runBlocking {
        withStoreFixture { context ->
            val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
            val original = ByteArrayOutputStream().use {
                assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 95, it))
                it.toByteArray()
            }
            bitmap.recycle()
            val stage = stageCapture(context, "", sourceCommitted = false, photo = original)
            repeat(2) {
                AppServices.open(context).use { services ->
                    services.recoverCaptures()
                    assertEquals(0, services.unresolvedCaptures)
                    val item = services.savedMedia().single()
                    assertEquals(stage.sourceId, item.id)
                    assertEquals(MediaKind.PHOTO, item.kind)
                    assertTrue(original.contentEquals(services.readSmallMedia(item)))
                    assertTrue(runCatching { services.openMedia(item.copy(digest = "0".repeat(64))) }.isFailure)
                    assertTrue(services.search("not a transcript").cards.isEmpty())
                }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val run = checkNotNull(store.journal(stage.runId, stage.sourceId, stage.generation).load(stage.runId))
                assertTrue(JSONObject(run).getJSONObject("view").getBoolean("saved"))
            }
        }
    }

    fun testInterruptedRecordingFinalizesOnlyDurablePcmOnReopen() = runBlocking {
        withStoreFixture { context ->
            val first = byteArrayOf(1, 2, 3, 4)
            val last = byteArrayOf(5, 6)
            val id = AppServices.open(context).use { services ->
                val draft = services.beginRecording()
                services.appendRecording(draft, first)
                services.appendRecording(draft, last)
                services.beginRecording()
                draft.id
            }
            repeat(2) {
                AppServices.open(context).use { services ->
                    services.recoverCaptures()
                    assertEquals(0, services.unresolvedCaptures)
                    val item = services.savedMedia().single()
                    assertEquals(id, item.id)
                    assertEquals(MediaKind.AUDIO, item.kind)
                    assertTrue((recordingWavHeader(first.size + last.size) + first + last).contentEquals(services.readSmallMedia(item)))
                }
            }
        }
    }

    fun testRecordingStopsBeforeBlockedCheckpointFinishesAndSavesOnePartialOriginal() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val draft = services.beginRecording()
                val checkpoint = CompletableDeferred<Unit>()
                val proceed = CompletableDeferred<Unit>()
                val session = RecordingSession()
                var recording = false
                var stops = 0
                var reads = 0
                val capture = async {
                    collectRecording(session, start = { recording = true }, stop = { recording = false; stops++ },
                        interrupted = { !recording }, read = { samples, count ->
                            reads++
                            samples.fill(0x1234, 0, count)
                            count
                        }) { bytes ->
                        checkpoint.complete(Unit)
                        proceed.await()
                        services.appendRecording(draft, bytes)
                    }
                }
                try {
                    withTimeout(5_000) { checkpoint.await() }
                    assertTrue(recording)
                    session.stop(interrupted = true)
                    assertFalse(recording)
                    assertFalse(capture.isCompleted)
                } finally {
                    proceed.complete(Unit)
                }
                capture.await()
                assertEquals(1, stops)
                assertEquals(10, reads)
                val result = MediaWriteResult(services.finishRecording(draft), session.wasInterrupted())
                assertEquals(R.string.recording_interrupted_saved, result.status())
                val item = services.savedMedia().single()
                val pcm = ByteArray(RECORDING_SAMPLE_RATE * 2) { if (it % 2 == 0) 0x34 else 0x12 }
                assertEquals(result.id, item.id)
                assertTrue((recordingWavHeader(pcm.size) + pcm).contentEquals(services.readSmallMedia(item)))
            }
        }
    }

    fun testRecordingCutsOffBoundaryReadAndLabelsDeviceInterruptions() = runBlocking {
        for (ending in listOf("user", "foreground", "permission", "silenced", "negative", "stopped-empty")) {
            val session = RecordingSession()
            var interrupted = false
            var reads = 0
            val captured = ByteArrayOutputStream()
            collectRecording(session, start = {}, stop = {}, interrupted = { interrupted }, read = { samples, _ ->
                reads++
                samples[0] = if (reads == 1) 0x1234 else 0x5678
                if (reads == 1) 1 else when (ending) {
                    "user" -> { session.stop(interrupted = false); 1 }
                    "foreground" -> { session.stop(interrupted = true); 1 }
                    "permission" -> throw SecurityException("permission lost")
                    "silenced" -> { interrupted = true; 1 }
                    "negative" -> -1
                    else -> { interrupted = true; 0 }
                }
            }) { captured.write(it) }
            assertTrue(ending, byteArrayOf(0x34, 0x12).contentEquals(captured.toByteArray()))
            assertEquals(ending, if (ending == "user") R.string.media_saved else R.string.recording_interrupted_saved,
                MediaWriteResult("saved", session.wasInterrupted()).status())
        }
        val empty = RecordingSession()
        collectRecording(empty, start = {}, stop = {}, interrupted = { true }, read = { _, _ -> error("unexpected read") }) {
            error("unexpected PCM")
        }
        assertEquals(R.string.recording_interrupted_empty, MediaWriteResult(null, empty.wasInterrupted()).status())
    }

    fun testTransientMicInterruptionStopsRecordingWhileCheckpointIsBlocked() = runBlocking {
        val session = RecordingSession()
        val checkpoint = CompletableDeferred<Unit>()
        val proceed = CompletableDeferred<Unit>()
        var reportInterruption: ((Boolean) -> Unit)? = null
        var silenced = false
        var stopped = 0
        var reads = 0
        val captured = ByteArrayOutputStream()
        val capture = async {
            collectRecording(session, start = {}, stop = { stopped++ }, interrupted = { silenced },
                read = { samples, count ->
                    reads++
                    samples.fill(0x1234, 0, count)
                    count
                }, observeInterruption = { report ->
                    reportInterruption = report
                    ({ reportInterruption = null })
                }) { bytes ->
                checkpoint.complete(Unit)
                proceed.await()
                captured.write(bytes)
            }
        }
        try {
            withTimeout(5_000) { checkpoint.await() }
            silenced = true
            checkNotNull(reportInterruption)(silenced)
            silenced = false
            checkNotNull(reportInterruption)(silenced)
            assertEquals(1, stopped)
            assertTrue(session.wasInterrupted())
            assertFalse(capture.isCompleted)
        } finally {
            proceed.complete(Unit)
        }
        capture.await()
        assertEquals(1, stopped)
        assertEquals(10, reads)
        assertNull(reportInterruption)
        val pcm = ByteArray(RECORDING_SAMPLE_RATE * 2) { if (it % 2 == 0) 0x34 else 0x12 }
        assertTrue(pcm.contentEquals(captured.toByteArray()))
        assertEquals(R.string.recording_interrupted_saved, MediaWriteResult("saved", session.wasInterrupted()).status())
    }

    fun testOlderUnanalyzedOriginalOpensFromMemoryList() = runBlocking {
        withStoreFixture { context ->
            val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
            val original = ByteArrayOutputStream().use {
                assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 95, it))
                it.toByteArray()
            }
            bitmap.recycle()
            val stage = stageCapture(context, "", sourceCommitted = false, photo = original)
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                val sameTime = System.currentTimeMillis() + 1_000
                val ids = (259 downTo 1).map { number ->
                    services.saveNote("Newer synthetic note $number", reference = number == 1,
                        id = UUID(0, number.toLong()), timestamp = sameTime)
                }.sorted()
                val first = services.feedPage()
                assertEquals(ids.take(128), first.records.map { it.id })
                assertTrue(first.records.all { it.recordedAtMs == sameTime })
                assertEquals(R.string.memory_reference, first.records.first().label)
                val second = services.feedPage(checkNotNull(first.next))
                assertFalse(second.restarted)
                assertEquals(ids.drop(128).take(128), second.records.map { it.id })
                assertTrue(second.records.all { it.recordedAtMs == sameTime })
                val last = services.feedPage(checkNotNull(second.next))
                assertFalse(last.restarted)
                assertEquals(ids.drop(256) + stage.sourceId, last.records.map { it.id })
                assertNull(last.next)
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                assertFalse(store.localSourceWindow().ids.contains(stage.sourceId))
            }
            AppServices.open(context).use { services ->
                val items = services.savedMedia()
                val item = items.single()
                assertEquals(stage.sourceId, item.id)
                val second = services.feedPage(checkNotNull(services.feedPage().next))
                val last = services.feedPage(checkNotNull(second.next))
                var clicked: AppServices.LatestRecord? = null
                instrumentation.runOnMainSync {
                    val memory = MemoryFeedView(context, { record, _ -> clicked = record }, {})
                    memory.show(last.records, last.next != null)
                    val date = java.util.Date(item.recordedAtMs)
                    val label = context.getString(R.string.media_original_label, context.getString(item.kind.label),
                        android.text.format.DateFormat.getDateFormat(context).format(date),
                        android.text.format.DateFormat.getTimeFormat(context).format(date))
                    val candidates = ArrayList<View>()
                    memory.findViewsWithText(candidates, label, View.FIND_VIEWS_WITH_TEXT)
                    assertTrue(candidates.single().performClick())
                }
                assertEquals(item, clicked?.media)
                val chosen = checkNotNull(clicked)
                services.openMedia(checkNotNull(chosen.media), JSONObject(chosen.version)).use { reader ->
                    val actual = ByteArray(original.size)
                    assertEquals(actual.size, reader.readAt(0, actual, 0, actual.size))
                    assertTrue(original.contentEquals(actual))
                }
            }
        }
    }

    fun testExpiredMediaRunRetainsSourceIdentityAndOriginal() = runBlocking {
        withStoreFixture { context ->
            val original = byteArrayOf(4, 3, 2, 1)
            val stage = stageCapture(context, "", sourceCommitted = false, photo = original, expired = true)
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                assertEquals(0, services.unresolvedCaptures)
                val item = services.savedMedia().single()
                assertEquals(stage.sourceId, item.id)
                assertTrue(original.contentEquals(services.readSmallMedia(item)))
            }
        }
    }

    fun testNearLimitVideoRecoversAndReadsInBoundedChunks() = runBlocking {
        withStoreFixture { context ->
            val id = UUID.randomUUID().toString()
            val size = MAX_MEDIA_BYTES - 1
            val chunk = ByteArray(48 * 1024)
            val digest = MessageDigest.getInstance("SHA-256")
            ProtectedStore(context, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                val staged = store.stageCapturedMedia(id, "video", 1) { output ->
                    for (offset in 0 until size step chunk.size) {
                        val count = minOf(chunk.size, size - offset)
                        for (i in 0 until count) chunk[i] = ((offset + i) * 31).toByte()
                        output.write(chunk, 0, count)
                        digest.update(chunk, 0, count)
                    }
                }
                assertEquals(size, staged.bytes)
            }
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                assertEquals(0, services.unresolvedCaptures)
                val item = services.savedMedia().single()
                assertEquals(id, item.id)
                assertEquals(MediaKind.VIDEO, item.kind)
                assertEquals(digest.digest().toHexString(), item.digest)
                services.openMedia(item).use { reader ->
                    assertEquals(size, reader.size)
                    assertEquals(8, reader.readAt(65_532, chunk, 5, 8))
                    assertTrue((0 until 8).all { chunk[5 + it] == ((65_532 + it) * 31).toByte() })
                    for (offset in 0 until size step chunk.size) {
                        val count = minOf(chunk.size, size - offset)
                        assertEquals(count, reader.readAt(offset.toLong(), chunk, 0, chunk.size))
                        assertTrue((0 until count).all { chunk[it] == ((offset + it) * 31).toByte() })
                    }
                    assertEquals(-1, reader.readAt(size.toLong(), chunk, 0, 1))
                }
            }
        }
    }

    fun testQuestionsAndConsentRemainLocalAcrossStoreReopen() = runBlocking {
        withStoreFixture { context ->
            val voice = AppServices.open(context).use { services ->
                assertFalse(services.purposeConsent().cloudAi)
                assertEquals("text_goal", services.questions.text("Where is the synthetic lighthouse?", "en").kind)
                for (mask in 0..7) {
                    services.setPurposeConsent("sync", mask and 1 != 0)
                    services.setPurposeConsent("cloudAi", mask and 2 != 0)
                    val state = services.setPurposeConsent("share", mask and 4 != 0)
                    assertEquals(mask and 1 != 0, state.sync)
                    assertEquals(mask and 2 != 0, state.cloudAi)
                    assertEquals(mask and 4 != 0, state.share)
                }
                assertFalse(services.setPurposeConsent("cloudAi", false).cloudAi)
                val pcm = ByteArray(3_200)
                services.questions.voice(recordingWavHeader(pcm.size) + pcm, "ko").also { assertNull(it.artifact) }
            }
            AppServices.open(context).use { services ->
                assertEquals(voice.id, services.questions.restore()?.id)
                assertEquals("ptt_goal", services.questions.restore()?.kind)
                assertTrue(services.purposeConsent().sync)
                assertTrue(services.purposeConsent().share)
                assertFalse(services.purposeConsent().cloudAi)
                assertFalse(services.hasSavedSources())
            }
        }
    }

    fun testShareApprovalRequiresTheCurrentPreviewAndIndependentConsent() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val token = "sharecheck" + UUID.randomUUID().toString().take(8)
                val body = "합성 🏖️ é 반복 문장 ".repeat(40) + token
                val id = services.saveNote(body)
                val evidence = services.search(token).cards.single { it.sourceId == id }
                services.setPurposeConsent("sync", true)
                services.setPurposeConsent("cloudAi", true)
                fun refuse(code: String, action: () -> Unit) {
                    val failure = runCatching(action).exceptionOrNull()
                    assertEquals(code, (failure as? StoreException)?.code)
                }
                refuse("SHARE_CONSENT_REQUIRED") { services.excerptShare.preview(evidence) }

                services.setPurposeConsent("sync", false)
                services.setPurposeConsent("cloudAi", false)
                services.setPurposeConsent("share", true)
                val preview = services.excerptShare.preview(evidence)
                assertEquals(evidence.excerpt, preview.text)
                assertTrue(preview.text.contains("🏖️"))
                assertTrue(body.indexOf(preview.text) > 0)
                assertEquals(preview.text, services.excerptShare.approve(preview))
                assertFalse(services.purposeConsent().sync)
                assertFalse(services.purposeConsent().cloudAi)

                services.setPurposeConsent("share", false)
                refuse("SHARE_CONSENT_REQUIRED") { services.excerptShare.approve(preview) }
                services.setPurposeConsent("share", true)
                refuse("STALE_SHARE") { services.excerptShare.approve(preview) }
                val currentApproval = services.excerptShare.preview(evidence)
                services.correct(evidence, "정정한 합성 메모 $token")
                refuse("STALE_SHARE") { services.excerptShare.approve(currentApproval) }
            }
        }
    }

    fun testQuestionPortRequiresCloudPurposeAndCurrentAuthority() = runBlocking {
        withStoreFixture { context ->
            // A text question opens a Cloud AI route only with a consented original to bind.
            AppServices.open(context).use { it.saveNote("Synthetic consent offline authoritative permitted denial revocation route") }
            suspend fun lookup(input: String, generation: Long) =
                AppServices.open(context).use { it.questionOriginals(input, generation) }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                var online = true
                var revoked = false
                var routes = 0
                var measured = 0
                val questions = Questions(store, { online }) { request ->
                    val scopeDigest = request.scopeDigest
                    routes++
                    val scope = boundQuestionScope(request)
                    val config = syntheticQuestionConfiguration()
                    val host = object : MemoedPorts {
                        override suspend fun authority() = JSONObject(scope.toString()).apply {
                            remove("digest")
                            remove("sources")
                            put("scopeDigest", scopeDigest)
                            put("ownerId", AppServices.OWNER)
                            put("leaseGeneration", store.generation())
                            put("deleted", false)
                            put("observedAtMs", System.currentTimeMillis())
                            put("cloudAi", !revoked)
                        }.toString()
                        override suspend fun execute(effect: String, context: MemoedExecutionContext) = error("UNEXPECTED_HOST_EFFECT")
                    }
                    val lease = ProtectedStore.QuestionAuthority(AppServices.OWNER, store.generation(),
                        request.deadlineMs, request.deadlineMs, scopeDigest)
                    Questions.Route(scope, config, host, admitCloud = {}, cloudAuthority = lease) { effect, _, authorize ->
                        authorize()
                        measured++
                        val command = JSONObject(effect)
                        assertEquals("measure_input", command.getString("kind"))
                        JSONObject().put("type", "input_measurement_failed").put("effectId", command.getString("id"))
                            .put("error", "unknown").toString()
                    }
                }
                store.setPurposeConsent("sync", true)
                store.setPurposeConsent("share", true)
                questions.text("Synthetic consent denial", "en") { lookup("Synthetic consent denial", it) }
                assertEquals(0, routes)
                assertEquals(0, measured)
                store.setPurposeConsent("cloudAi", true)
                online = false
                questions.text("Synthetic offline denial", "en") { lookup("Synthetic offline denial", it) }
                assertEquals(0, routes)
                online = true
                revoked = true
                questions.text("Synthetic authoritative revocation", "en") { lookup("Synthetic authoritative revocation", it) }
                assertEquals(1, routes)
                assertEquals(0, measured)
                revoked = false
                questions.text("Synthetic permitted route", "en") { lookup("Synthetic permitted route", it) }
                assertEquals(2, routes)
                assertEquals(1, measured)
                questions.restore()
                assertEquals(2, routes)
                assertEquals(1, measured)
            }
        }
    }

    fun testVoiceQuestionRejectsPartialCaptureAfterSystemInterruption() = runBlocking {
        for (readError in listOf(false, true)) {
            var reads = 0
            val result = runCatching {
                collectVoiceQuestion(VoiceQuestionSession(hold = true), interrupted = { !readError && reads == 1 }) { samples, _ ->
                    if (++reads == 1) {
                        samples[0] = 0x1234
                        1
                    } else {
                        -6
                    }
                }
            }
            assertTrue(result.exceptionOrNull() is VoiceQuestionInterrupted)
            assertEquals(if (readError) 2 else 1, reads)
        }
        val session = VoiceQuestionSession(hold = true)
        var hasSamples = false
        val completed = collectVoiceQuestion(session, interrupted = { false }) { samples, _ ->
            if (hasSamples) {
                check(session.finish(VoiceQuestionEnd.SUBMIT))
                0
            } else {
                samples[0] = 0x1234
                hasSamples = true
                1
            }
        }
        assertTrue((recordingWavHeader(2) + byteArrayOf(0x34, 0x12)).contentEquals(checkNotNull(completed)))
        val limited = collectVoiceQuestion(VoiceQuestionSession(hold = true), interrupted = { false }) { _, limit -> limit }
        assertEquals(960_044, checkNotNull(limited).size)
    }

    fun testVoiceQuestionIgnoresPcmReturnedAfterSubmit() = runBlocking {
        val session = VoiceQuestionSession(hold = true)
        var reads = 0
        val audio = collectVoiceQuestion(session, interrupted = { false }) { samples, _ ->
            if (++reads == 1) {
                samples[0] = 0x1234
            } else {
                check(session.finish(VoiceQuestionEnd.SUBMIT))
                samples[0] = 0x5678
            }
            1
        }
        assertEquals(2, reads)
        assertEquals(VoiceQuestionEnd.SUBMIT, session.awaitEnd())
        assertFalse(session.whileRecording { fail("An ended session cannot start the recorder") })
        assertTrue("PCM returned after submit must be discarded",
            (recordingWavHeader(2) + byteArrayOf(0x34, 0x12)).contentEquals(checkNotNull(audio)))
    }

    fun testVoiceQuestionDecidesTheCapBeforeUnlockingTheAcceptedSamples() = runBlocking {
        val session = VoiceQuestionSession(hold = false)
        val audio = collectVoiceQuestion(session, interrupted = { false }, onLimit = {
            assertTrue("The cap decision must share the PCM acceptance lock", Thread.holdsLock(session))
            session.limitReached()
        }) { _, count -> count }
        assertEquals(VoiceQuestionEnd.SUBMIT, session.awaitEnd())
        assertFalse(session.finish(VoiceQuestionEnd.CANCELLED))
        assertEquals(960_044, checkNotNull(audio).size)
    }

    fun testVoiceQuestionCancelAfterPcmAndReopenNormalFinish() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(PartialPcmApplication::class.java, context) as PartialPcmApplication
            val database = File(context.filesDir, "MemoedStore/main.sqlite")
            val media = File(context.filesDir, "MemoedStore/Media")
            fun snapshot(): Pair<Map<String, Int>, Set<String>> {
                val counts = SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                    listOf("question_journal", "question_audio").associateWith { kind ->
                        db.rawQuery("SELECT count(*) FROM records WHERE kind=?", arrayOf(kind)).use { rows ->
                            check(rows.moveToFirst())
                            rows.getInt(0)
                        }
                    }
                }
                return counts to media.walkTopDown().filter(File::isFile).map { it.relativeTo(media).path }.toSet()
            }
            suspend fun capture(end: VoiceQuestionEnd): Questions.Result? {
                val delivered = CompletableDeferred<Int>()
                app.delivered = delivered
                val session = VoiceQuestionSession(hold = false)
                val write = app.askVoice("en", session)
                try {
                    val bytes = withTimeout(10_000) { delivered.await() }
                    assertTrue("Collector accepted non-empty PCM before $end", bytes > 0)
                    assertEquals(2, bytes)
                    Log.i("VoiceInterruptProbe", "$end after collector accepted $bytes PCM bytes")
                    assertTrue(session.finish(end))
                    return withTimeout(15_000) { write.await() }
                } finally {
                    session.finish(VoiceQuestionEnd.CANCELLED)
                    withContext(NonCancellable) { write.cancelAndJoin() }
                }
            }

            val submitted = try {
                assertNull(app.useStore { questions.restore() })
                val before = snapshot()
                assertEquals(mapOf("question_journal" to 0, "question_audio" to 0) to emptySet<String>(), before)
                assertNull(capture(VoiceQuestionEnd.CANCELLED))
                val cancelled = snapshot()
                assertEquals(before, cancelled)
                assertNull(app.useStore { questions.restore() })
                Log.i("VoiceInterruptProbe", "cancel before=$before after=$cancelled restored=null")

                val result = checkNotNull(capture(VoiceQuestionEnd.SUBMIT)) { "Normal submit returned no question" }
                assertEquals("ptt_goal", result.kind)
                val finished = snapshot()
                assertEquals(mapOf("question_journal" to 1, "question_audio" to 1) to emptySet<String>(), finished)
                Log.i("VoiceInterruptProbe", "submit after=$finished")
                result
            } finally {
                withContext(NonCancellable) { app.useStore { close() } }
            }

            AppServices.open(context).use { reopened ->
                val question = checkNotNull(reopened.questions.restore()) { "No saved question after Store reopen" }
                assertEquals(submitted.id, question.id)
                val wav = checkNotNull(reopened.questions.openVoiceAudio(question)) {
                    "Questions.openVoiceAudio returned no WAV for restored voice question"
                }
                try {
                    assertTrue("Reopened WAV differs from normal-finish capture",
                        (recordingWavHeader(2) + byteArrayOf(0x34, 0x12)).contentEquals(wav))
                    Log.i("VoiceInterruptProbe", "reopened original WAV: ${wav.size} bytes, PCM=3412")
                } finally {
                    wav.fill(0)
                }
            }
        }
    }

    class PartialPcmApplication : MemoedApplication({
        Questions.Host(online = { false }, routeFor = { error("Unexpected remote route") })
    }) {
        lateinit var delivered: CompletableDeferred<Int>

        override suspend fun captureQuestionAudio(session: VoiceQuestionSession): ByteArray? {
            var samplesRead = 0
            return collectVoiceQuestion(session, interrupted = { false }) { samples, _ ->
                if (samplesRead == 0) {
                    samples[0] = 0x1234
                    samplesRead = 1
                    1
                } else {
                    delivered.complete(samplesRead * 2)
                    0
                }
            }
        }
    }

    fun testInFlightQuestionRevocationDropsLateSdkWork() = runBlocking {
        val question = "Synthetic in-flight question"
        val privateText = "Exclusive local note body"
        for ((phase, kind, beforeDispatch) in listOf(
            Triple("before measurement", "measure_input", true),
            Triple("after measurement", "measure_input", false),
            Triple("after generation", "invoke_sdk", false),
        )) {
            withStoreFixture { context ->
                val localSourceId = AppServices.open(context).use { it.saveNote("$question. $privateText") }
                ProtectedStore(context, AppServices.OWNER).use { store ->
                    store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                    val consent = store.setPurposeConsent("cloudAi", true)
                    val entered = CompletableDeferred<String>()
                    val resume = CompletableDeferred<Unit>()
                    val dispatched = mutableListOf<String>()
                    val questions = Questions(store, { true }) { request ->
                        val digest = request.scopeDigest
                        val scope = boundQuestionScope(request, epoch = consent.revision)
                        val host = object : MemoedPorts {
                            override suspend fun authority() = JSONObject(scope.toString()).apply {
                                remove("digest")
                                remove("sources")
                                put("scopeDigest", digest)
                                put("ownerId", AppServices.OWNER)
                                put("leaseGeneration", store.generation())
                                put("deleted", false)
                                put("observedAtMs", System.currentTimeMillis())
                            }.toString()
                            override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                                val command = JSONObject(effect)
                                val event = JSONObject().put("effectId", command.getString("id"))
                                return when (command.getString("kind")) {
                                    "reserve_attempts" -> event.put("type", "reservation_committed")
                                        .put("receiptId", "synthetic-question-reservation").toString()
                                    "release_reservation", "cancel_operation" -> event.put("type", "cleanup_finished")
                                        .put("success", true).toString()
                                    else -> error("UNEXPECTED_HOST_EFFECT")
                                }
                            }
                        }
                        val lease = ProtectedStore.QuestionAuthority(AppServices.OWNER, store.generation(),
                            request.deadlineMs, request.deadlineMs, digest)
                        Questions.Route(scope, syntheticQuestionConfiguration(), host, admitCloud = {}, cloudAuthority = lease) { effect, _, authorize ->
                            val command = JSONObject(effect)
                            val effectKind = command.getString("kind")
                            if (effectKind == kind && beforeDispatch) {
                                entered.complete(command.getString("id"))
                                resume.await()
                            }
                            authorize()
                            dispatched += effectKind
                            if (effectKind == kind && !beforeDispatch) {
                                entered.complete(command.getString("id"))
                                resume.await()
                            }
                            val request = command.getJSONObject("request")
                            val bound = request.getJSONArray("sourceVersions")
                            assertEquals("Only the matching original is bound", listOf(localSourceId),
                                (0 until bound.length()).map { bound.getJSONObject(it).getString("sourceId") })
                            assertFalse(request.getJSONObject("payload").toString().contains(privateText))
                            val event = JSONObject().put("effectId", command.getString("id"))
                            if (effectKind == "measure_input") {
                                val profile = request.getJSONObject("modelProfile")
                                val time = System.currentTimeMillis()
                                val measure = JSONObject().put("method", "firebase_cloud_count_tokens")
                                    .put("sdkVersion", request.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                                    .put("modelConfigDigest", profile.getString("configDigest"))
                                    .put("payloadSha256", request.getJSONObject("payload").getString("sha256"))
                                    .put("mediaSha256", JSONObject.NULL).put("totalTokens", 120)
                                    .put("startedAtMs", time).put("finishedAtMs", time)
                                    .put("completeEnvelope", true).put("responseSha256", "f".repeat(64))
                                event.put("type", "input_measured").put("measurements", JSONArray().put(measure)).toString()
                            } else {
                                event.put("type", "sdk_returned").put("rawOutput", "Synthetic late response").toString()
                            }
                        }
                    }
                    withTimeout(10_000) {
                        val pending = async {
                            questions.text(question, "en") { generation ->
                                AppServices.open(context).use { it.questionOriginals(question, generation) }
                            }
                        }
                        val effect = entered.await()
                        store.setPurposeConsent("cloudAi", false)
                        resume.complete(Unit)
                        val result = pending.await()
                        val expected = when {
                            beforeDispatch -> emptyList()
                            kind == "measure_input" -> listOf("measure_input")
                            else -> listOf("measure_input", "invoke_sdk")
                        }
                        assertEquals(phase, expected, dispatched)
                        assertNull(phase, result.artifact)
                        assertEquals(result.id, result.localOriginals.single().runId)
                        assertEquals(localSourceId, result.localOriginals.single().evidence.sourceId)
                        val stored = store.questionJournal(result.id, store.generation()).loadOutcome(effect, kind)
                        assertEquals(phase, "effect_failed", JSONObject(checkNotNull(stored)).getString("type"))
                        assertNull(phase, questions.restore()?.artifact)
                    }
                }
            }
        }
    }

    fun testUnconfiguredProductAppSavesQuestionLocally() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            try {
                app.useStore { setPurposeConsent("cloudAi", true) }
                val saved = app.askText("Synthetic unconfigured question", "en")
                assertNull(saved.artifact)
                assertEquals(saved.id, app.useStore { questions.restore()?.id })
            } finally {
                app.useStore { close() }
            }
            AppServices.open(context).use { assertNotNull(it.questions.restore()) }
        }
    }

    fun testProductFirebaseConfigurationBoundary() = runBlocking {
        val configured = (instrumentation as NavigationTestRunner).expectFirebaseDefault
        assertEquals(configured, MemoedFirebaseSdkPort.hasDefaultApp())
        if (configured) return@runBlocking

        withStoreFixture { context ->
            val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            val token = "localquestion" + UUID.randomUUID().toString().replace("-", "")
            val saved = try {
                val source = app.saveNote("Synthetic note $token", false, UUID.randomUUID())
                app.useStore { setPurposeConsent("cloudAi", true) }
                app.askText(token, "en").also {
                    assertEquals(listOf(source), it.localOriginals.map { match -> match.evidence.sourceId })
                    assertNull(it.artifact)
                    assertEquals("deferred", it.status)
                }
            } finally {
                app.useStore { close() }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val state = JSONObject(checkNotNull(store.questionJournal(saved.id, saved.generation).load()))
                    .getJSONObject("state")
                assertEquals("cloud_not_allowed", state.getString("reason"))
                assertEquals("cloud measure", 0, state.optJSONArray("inputMeasurements")?.length() ?: 0)
                assertEquals("cloud invoke", 0, state.getJSONObject("ledger").getInt("logicalCalls"))
            }
        }
    }

    fun testProductQuestionEntryGatesSyntheticSdkAndRechecksInFlightConsent() = runBlocking {
        withStoreFixture { context ->
            var online = true
            var configured = false
            var admissionConfigured = true
            var admissionAllowed = true
            val admissionKinds = mutableListOf<String>()
            var authorityTime: (() -> Long)? = null
            var authorityOwner = AppServices.OWNER
            var leaseOwner = AppServices.OWNER
            var issuedGeneration = 1L
            var bindingConfigured = true
            var expiredLease = false
            var leaseGeneration = 1L
            var revoked = false
            var routes = 0
            var authorities = 0
            var dispatched = 0
            var beforeDispatch: suspend () -> Unit = {}
            val app = Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication
            app.host = Questions.Host(online = { online }) { question ->
                val digest = question.scopeDigest
                routes++
                val config = syntheticQuestionConfiguration()
                config.getJSONObject("host").put("appCheckReady", configured)
                val scope = boundQuestionScope(question)
                val authority = M103QuestionAuthority { path, body ->
                    assertEquals("/v0/authority", path)
                    val request = JSONObject(body)
                    assertEquals(setOf("operation", "workspaceId", "scopeId", "runId"), request.keys().asSequence().toSet())
                    assertEquals("snapshot", request.getString("operation"))
                    assertEquals("workspace-fixture", request.getString("workspaceId"))
                    assertEquals("scope-fixture", request.getString("scopeId"))
                    assertEquals(question.runId, request.getString("runId"))
                    authorities++
                    val time = authorityTime?.invoke()
                    if (time == null) {
                        JSONObject().put("error", "authority_denied").toString()
                    } else {
                        val result = JSONObject(scope.toString()).apply {
                            remove("digest")
                            remove("sources")
                            put("scopeDigest", digest)
                            put("ownerId", authorityOwner)
                            put("leaseGeneration", leaseGeneration)
                            put("cloudAi", !revoked)
                            put("deleted", revoked)
                            put("observedAtMs", time)
                        }
                        JSONObject().put("result", result).toString()
                    }
                }
                val host = object : MemoedPorts {
                    override suspend fun authority() = authority.snapshot("workspace-fixture", "scope-fixture", question)

                    override suspend fun execute(effect: String, context: MemoedExecutionContext): String =
                        error("UNEXPECTED_HOST_EFFECT")
                }
                val admit: (suspend (Questions.CloudAdmission) -> Unit)? = if (admissionConfigured) { admission ->
                    admissionKinds += JSONObject(admission.effect).getString("kind")
                    check(admissionAllowed) { "SYNTHETIC_ADMISSION_DENIED" }
                } else null
                val lease = if (bindingConfigured) ProtectedStore.QuestionAuthority(
                    leaseOwner, issuedGeneration, if (expiredLease) System.currentTimeMillis() - 1 else question.deadlineMs,
                    question.deadlineMs, digest,
                ) else null
                Questions.Route(scope, config, host, admitCloud = admit, cloudAuthority = lease) { effect, _, authorize ->
                    beforeDispatch()
                    authorize()
                    dispatched++
                    val command = JSONObject(effect)
                    assertEquals("measure_input", command.getString("kind"))
                    JSONObject().put("type", "input_measurement_failed").put("effectId", command.getString("id"))
                        .put("error", "unknown").toString()
                }
            }
            val gateToken = "gatequestion" + UUID.randomUUID().toString().replace("-", "").take(10)
            lateinit var bound: Questions.Result
            app.useStore { saveNote("Synthetic consented original $gateToken") }
            suspend fun askAndCheckSaved(label: String): Questions.Result {
                val saved = app.askText(gateToken, "en")
                assertNull(label, saved.artifact)
                assertEquals(label, saved.id, app.useStore { questions.restore()?.id })
                return saved
            }
            try {
                askAndCheckSaved("no consent")
                assertEquals(0, routes)

                app.useStore { setPurposeConsent("cloudAi", true) }
                online = false
                askAndCheckSaved("offline")
                assertEquals(0, routes)

                online = true
                askAndCheckSaved("App Check not configured")
                assertEquals(1, routes)
                assertEquals(0, authorities)

                configured = true
                askAndCheckSaved("missing authority")
                assertTrue(authorities > 0)
                authorityTime = { System.currentTimeMillis() - 31_000 }
                askAndCheckSaved("stale authority")
                assertEquals(0, dispatched)

                authorityTime = System::currentTimeMillis
                authorityOwner = "foreign-emulator-uid"
                askAndCheckSaved("wrong authority owner")
                authorityOwner = AppServices.OWNER
                leaseGeneration = 0
                askAndCheckSaved("scope snapshot without active lease")
                leaseGeneration = 1
                revoked = true
                askAndCheckSaved("server revoked scope")
                revoked = false
                assertEquals(0, dispatched)

                admissionConfigured = false
                askAndCheckSaved("fresh snapshot without dispatch admission")
                assertEquals("No dispatch without a claim provider", 0, dispatched)
                assertTrue(admissionKinds.isEmpty())

                admissionConfigured = true
                admissionAllowed = false
                askAndCheckSaved("server denied measurement")
                assertEquals(0, dispatched)
                assertEquals(listOf("measure_input"), admissionKinds)

                admissionAllowed = true
                askAndCheckSaved("fresh authority and admitted measurement")
                assertEquals(listOf("measure_input", "measure_input"), admissionKinds)
                assertEquals(1, dispatched)

                leaseOwner = "bound-firebase-question-user"
                authorityOwner = leaseOwner
                issuedGeneration = 7
                leaseGeneration = issuedGeneration
                bound = askAndCheckSaved("server lease differs from local Store")
                assertEquals("Bound Firebase owner and server lease can dispatch", 2, dispatched)
                assertEquals(1L, bound.generation)

                bindingConfigured = false
                askAndCheckSaved("missing bound server lease")
                bindingConfigured = true
                expiredLease = true
                askAndCheckSaved("expired bound server lease")
                expiredLease = false
                assertEquals(2, dispatched)

                val entered = CompletableDeferred<Unit>()
                val resume = CompletableDeferred<Unit>()
                beforeDispatch = { entered.complete(Unit); resume.await() }
                withTimeout(10_000) {
                    val pending = async { askAndCheckSaved("revoked during run") }
                    entered.await()
                    val readsBeforeRevoke = authorities
                    app.useStore { setPurposeConsent("cloudAi", false) }
                    resume.complete(Unit)
                    pending.await()
                    assertEquals(readsBeforeRevoke, authorities)
                }
                assertEquals(2, dispatched)
            } finally {
                app.useStore { close() }
            }
            // A second Store instance resets the open app's search, so the journal check runs after the app closes.
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val journal = store.questionJournal(bound.id, bound.generation)
                val saved = JSONObject(checkNotNull(journal.load()))
                val state = saved.getJSONObject("state")
                val spec = state.getJSONObject("spec")
                assertEquals(leaseOwner, spec.getString("ownerId"))
                assertEquals(issuedGeneration, spec.getJSONObject("lease").getLong("generation"))
                val revision = state.getLong("revision")
                spec.put("ownerId", "unrelated-firebase-user")
                state.put("revision", revision + 1)
                val failure = runCatching { journal.commit(revision, saved.toString()) }.exceptionOrNull()
                assertEquals("INVALID_JOURNAL_STATE", (failure as? StoreException)?.code)
            }
        }
    }

    fun testDefaultVoiceReadsBoundRegistrationWithoutCreatingAnAccount() = runBlocking {
        withStoreFixture { context ->
            val raw = """{
              "schemaVersion":1,"authorityOrigin":"https://fixture.invalid",
              "firebaseAppId":"1:123456:android:deadbeef",
              "ownerId":"fixture-owner","workspaceId":"fixture-workspace",
              "requesterId":"fixture-requester","sessionId":"fixture-session",
              "policies":{
                "ptt_asr":{"id":"asr-policy","digest":"${"1".repeat(64)}"},
                "plan":{"id":"plan-policy","digest":"${"2".repeat(64)}"},
                "explain":{"id":"explain-policy","digest":"${"3".repeat(64)}"}
              }
            }""".trimIndent()
            val file = java.io.File(context.noBackupFilesDir, AndroidVoiceProvisioning.REGISTRATION_FILE)
            assertNull(AndroidVoiceProvisioning.readRegistration(context))
            checkNotNull(file.parentFile).mkdirs()
            file.writeText(raw.replace("https://fixture.invalid", "http://fixture.invalid"))
            assertNull(AndroidVoiceProvisioning.readRegistration(context))
            file.writeText(raw.replace("\"schemaVersion\":1", "\"schemaVersion\":1,\"idToken\":\"synthetic\""))
            assertNull(AndroidVoiceProvisioning.readRegistration(context))
            file.writeText(raw)
            val read = checkNotNull(AndroidVoiceProvisioning.readRegistration(context))
            assertEquals("fixture-owner", read.ownerId)
            assertEquals("memoed.voice.requester.fixture-session", read.keyAlias)
            assertEquals(setOf("ptt_asr", "plan", "explain"), read.policies.keys)
            assertNull(FirebaseVoiceSession.open(read.firebaseAppId, read.ownerId))

            val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            try {
                app.useStore { setPurposeConsent("cloudAi", true) }
                val wav = recordingWavHeader(3_200) + ByteArray(3_200)
                val protected = app.submitRecordedVoice(wav, "en")
                assertEquals("deferred", protected.status)
                assertNull(protected.artifact)
                assertTrue(wav.contentEquals(app.useStore { questions.openVoiceAudio(protected) }))
            } finally {
                app.useStore { close() }
            }
        }
    }

    fun testSignedVoiceTransportBindsTheCurrentChallengeAndExactBody() = runBlocking {
        val key = java.security.KeyPairGenerator.getInstance("EC").apply {
            initialize(java.security.spec.ECGenParameterSpec("secp256r1"))
        }.generateKeyPair()
        val encoder = java.util.Base64.getUrlEncoder().withoutPadding()
        val decoder = java.util.Base64.getUrlDecoder()
        fun sha(text: String) = MessageDigest.getInstance("SHA-256").digest(text.encodeToByteArray()).toHexString()
        val keyId = sha(JSONObject.quote(encoder.encodeToString(key.public.encoded)))
        val now = System.currentTimeMillis()
        var body = """{"operation":"register_scope","workspaceId":"workspace-fixture","scopeId":"run-fixture","opaque":"한글"}"""
        val challengeFields = JSONObject().put("generation", 1L).put("keyId", keyId)
            .put("nonce", encoder.encodeToString(ByteArray(32) { it.toByte() }))
            .put("issuedAtMs", now - 1).put("expiresAtMs", now + 2_000)
        var expired = false
        var requests = 0
        var tokenLoads = 0
        var registered = true
        var consented = true
        val credentials = AndroidVoiceAuthority.Credentials("id.fixture", "check.fixture")
        val connection = AndroidVoiceAuthority("owner-fixture", "workspace-fixture", "session-fixture",
            key.public, key.private, requireRegistration = { check(registered) }, consent = { check(consented) },
            tokens = { tokenLoads++; credentials }, clock = { now }) { path, payload, used, proof ->
            assertEquals("/v0/authority", path)
            assertEquals(credentials, used)
            requests++
            if (proof == null) {
                val command = JSONObject(payload)
                assertEquals("issue_device_challenge", command.getString("operation"))
                assertEquals("android_requester", command.getString("role"))
                assertEquals("session-fixture", command.getString("sessionId"))
                assertEquals("workspace-fixture", command.getString("workspaceId"))
                val result = JSONObject(challengeFields.toString())
                if (expired) result.put("expiresAtMs", now)
                JSONObject().put("result", result).toString()
            } else {
                assertEquals(body, payload)
                val signed = JSONObject(decoder.decode(proof).decodeToString())
                assertEquals(sha(body), signed.getString("bodySha256"))
                assertEquals(keyId, signed.getString("keyId"))
                assertEquals("android_requester", signed.getString("role"))
                val wire = JSONArray(listOf("memoed-pair-proof@1", "owner-fixture", "workspace-fixture", "android_requester",
                    "session-fixture", 1L, keyId, challengeFields.getString("nonce"), sha(body),
                    challengeFields.getLong("issuedAtMs"), challengeFields.getLong("expiresAtMs"),
                    JSONObject(body).getString("operation") == "register_scope"))
                val signature = decoder.decode(signed.getString("signature"))
                assertEquals(64, signature.size)
                val der = java.io.ByteArrayOutputStream()
                for (offset in listOf(0, 32)) {
                    val integer = java.math.BigInteger(1, signature.copyOfRange(offset, offset + 32)).toByteArray()
                    der.write(2)
                    der.write(integer.size)
                    der.write(integer)
                }
                val verifier = java.security.Signature.getInstance("SHA256withECDSA").apply {
                    initVerify(key.public)
                    update(wire.toString().encodeToByteArray())
                }
                assertTrue(verifier.verify(byteArrayOf(0x30, der.size().toByte()) + der.toByteArray()))
                """{"result":{"accepted":true}}"""
            }
        }
        assertTrue(JSONObject(connection.post("/v0/authority", body)).getJSONObject("result").getBoolean("accepted"))
        assertEquals(2, requests)
        expired = true
        assertTrue(runCatching { connection.post("/v0/authority", body) }.isFailure)
        assertEquals(3, requests)
        expired = false
        consented = false
        body = """{"operation":"release","workspaceId":"workspace-fixture","scopeId":"run-fixture"}"""
        assertTrue(JSONObject(connection.post("/v0/authority", body)).getJSONObject("result").getBoolean("accepted"))
        registered = false
        assertTrue(runCatching { connection.post("/v0/authority", body) }.isFailure)
        assertEquals(5, requests)
        assertEquals(3, tokenLoads)

        registered = true
        challengeFields.put("issuedAtMs", now + 1_000).put("expiresAtMs", now + 2_000)
        assertTrue(JSONObject(connection.post("/v0/authority", body)).getJSONObject("result").getBoolean("accepted"))
        assertFalse(connection.beforeExpiry(now + 500))
        challengeFields.put("issuedAtMs", now + 5_001).put("expiresAtMs", now + 10_000)
        assertTrue(runCatching { connection.post("/v0/authority", body) }.isFailure)
        assertEquals(8, requests)
    }

    fun testProductVoiceRegistersTranscriptBeforePlan() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            fun canonical(input: Any?): String = when (input) {
                is JSONObject -> input.keys().asSequence().sorted().joinToString(",", "{", "}") {
                    JSONObject.quote(it) + ":" + canonical(input.get(it))
                }
                is JSONArray -> (0 until input.length()).joinToString(",", "[", "]") { canonical(input.get(it)) }
                is String -> JSONObject.quote(input).replace("\\/", "/")
                null, JSONObject.NULL -> "null"
                else -> input.toString()
            }
            fun sha(input: String) = MessageDigest.getInstance("SHA-256").digest(input.encodeToByteArray()).toHexString()
            val transcript = "Find my saved beach references."
            val owner = "synthetic-ptt-owner"
            val pcm = ByteArray(3_200)
            val audio = recordingWavHeader(pcm.size) + pcm
            val expectedAudioDigest = MessageDigest.getInstance("SHA-256").digest(audio).toHexString()
            val calls = mutableListOf<String>()
            var registered = false
            var serverSequence = 1L
            var openedSteps = 0
            app.configureVoiceQuestions(AndroidVoiceQuestions(online = { true }) { request ->
                val manifest = JSONObject(checkNotNull(request.pttAudio))
                assertEquals(request.runId, manifest.getString("contextRef"))
                assertEquals(100L, manifest.getLong("acquisitionEndMs"))
                assertEquals(0, manifest.getJSONArray("frames").length())
                val segment = manifest.getJSONArray("audioSegments").getJSONObject(0)
                assertEquals(expectedAudioDigest, segment.getString("sha256"))
                assertEquals(audio.size, segment.getInt("serializedBytes"))
                assertEquals("audio/wav", segment.getString("mimeType"))
                val scope = JSONObject("""{"digest":"${request.scopeDigest}","epoch":1,"sourceRevision":1,
                    "serverSequence":1,"cloudAi":true,"sync":false,"share":false,"sources":[],"sourceVersions":[]}""")
                val workspace = "ptt-workspace-fixture"
                val scopeId = request.runId
                val policies = mapOf("ptt_asr" to "android-asr", "plan" to "android-plan", "explain" to "android-explain")
                    .mapValues { (_, id) -> M103VoiceHost.Policy(id, sha(id)) }
                val policyIds = policies.values.map { it.id }
                val claimed = mutableSetOf<String>()
                val settled = mutableSetOf<String>()
                val permits = mutableMapOf<String, String>()
                fun snapshot(leaseGeneration: Int) = JSONObject(scope.toString()).apply {
                    remove("sources")
                    put("scopeDigest", remove("digest"))
                    put("ownerId", owner).put("leaseGeneration", leaseGeneration).put("deleted", false)
                    put("observedAtMs", System.currentTimeMillis()).put("serverSequence", serverSequence)
                }
                val authority = M103QuestionAuthority { path, body ->
                    check(path == "/v0/authority")
                    val command = JSONObject(body)
                    val commandScope = command.optString("scopeId").ifEmpty {
                        command.getJSONObject("binding").getString("scopeId")
                    }
                    check(command.getString("workspaceId") == workspace &&
                        commandScope == scopeId)
                    val commandKeys = setOf("operation", "workspaceId", "scopeId", "runId")
                    fun checkBinding(binding: JSONObject) {
                        check(binding.getString("runId") == request.runId && binding.getString("requestKey") == request.runId &&
                            binding.getLong("deadlineMs") == request.deadlineMs && binding.getLong("leaseGeneration") == 3L &&
                            binding.getString("scopeDigest") == request.scopeDigest && binding.getLong("serverSequence") == serverSequence &&
                            binding.getString("requesterId") == "ptt-registered-device")
                        val asr = binding.getInt("stepIndex") == 0
                        if (asr) {
                            check(command.getString("mediaSha256") == sha(canonical(manifest)) && !binding.has("queryDigest"))
                        } else {
                            check(!command.has("mediaSha256") && binding.getString("queryDigest") == sha(transcript))
                        }
                    }
                    val result = when (command.getString("operation")) {
                        "register_scope" -> {
                            check(++openedSteps == 1)
                            check(command.keys().asSequence().toSet() == (commandKeys - "runId") + setOf(
                                "scopeDigest", "sourceRevision", "sourceVersions", "cloudAi", "sync", "share", "pttAudio", "policyIds"))
                            check(command.getString("scopeDigest") == request.scopeDigest &&
                                command.getLong("sourceRevision") == 1L && command.getJSONArray("sourceVersions").length() == 0 &&
                                command.getBoolean("cloudAi") && !command.getBoolean("sync") && !command.getBoolean("share") &&
                                canonical(command.getJSONObject("pttAudio")) == canonical(manifest) &&
                                command.getJSONArray("policyIds").toString() == JSONArray(policyIds).toString())
                            snapshot(0)
                        }
                        "acquire_lease" -> {
                            check(++openedSteps == 2)
                            check(command.keys().asSequence().toSet() == commandKeys + setOf(
                                "requestKey", "goalId", "workflow", "deadlineMs"))
                            check(command.getString("runId") == request.runId &&
                                command.getString("requestKey") == request.runId && command.getString("goalId") == request.runId &&
                                command.getString("workflow") == "ptt_goal" && command.getLong("deadlineMs") == request.deadlineMs)
                            JSONObject().put("runId", request.runId).put("generation", 3)
                                .put("deadlineMs", request.deadlineMs).put("expiresAtMs", request.deadlineMs - 1_000)
                        }
                        "snapshot" -> {
                            check(command.keys().asSequence().toSet() == commandKeys && command.getString("runId") == request.runId)
                            if (openedSteps == 2) {
                                openedSteps++
                            }
                            snapshot(3)
                        }
                        "register_ptt_query" -> {
                            check(command.keys().asSequence().toSet() == commandKeys + setOf(
                                "leaseGeneration", "serverSequence", "priorQueryDigest", "queryDigest"))
                            check(command.getString("runId") == request.runId && command.getLong("leaseGeneration") == 3L &&
                                command.getLong("serverSequence") == serverSequence && command.isNull("priorQueryDigest"))
                            check(command.getString("queryDigest") == sha(transcript))
                            if (serverSequence == 1L) {
                                serverSequence++
                                calls.add("stale_sequence")
                                return@M103QuestionAuthority JSONObject().put("error", "stale_sequence").toString()
                            }
                            calls.add("register")
                            registered = true
                            serverSequence++
                            JSONObject().put("queryDigest", sha(transcript)).put("queryGeneration", 1)
                                .put("serverSequence", serverSequence)
                        }
                        "claim_measurement" -> {
                            val binding = command.getJSONObject("binding")
                            checkBinding(binding)
                            check(claimed.add(binding.getString("effectId")))
                            JSONObject().put("dispatch", true).put("status", "claimed")
                                .put("expiresAtMs", request.deadlineMs - 1_000)
                        }
                        "reserve" -> {
                            val binding = command.getJSONObject("binding")
                            checkBinding(binding)
                            check(settled.size % 2 == 1)
                            val id = command.getString("coreReservationId")
                            check(binding.getString("effectId") == id)
                            val receipt = "ptt-fixture-$id"
                            permits[id] = receipt
                            JSONObject().put("ownerId", owner).put("binding", binding).put("reservationId", id)
                                .put("receiptId", receipt).put("issuedAtMs", System.currentTimeMillis())
                                .put("expiresAtMs", minOf(request.deadlineMs - 1_000, command.getLong("permitExpiresAtMs")))
                        }
                        "claim_dispatch" -> {
                            check(command.getString("receiptId") == permits[command.getString("reservationId")])
                            check(claimed.add(command.getString("effectId")))
                            JSONObject().put("dispatch", true).put("status", "claimed")
                                .put("expiresAtMs", request.deadlineMs - 1_000)
                        }
                        "release" -> JSONObject().put("status", "unknown_consumption").put("refunded", 0)
                        else -> error("UNEXPECTED_AUTHORITY_OPERATION")
                    }
                    JSONObject().put("result", result).toString()
                }
                AndroidVoiceQuestions.Registration(authority, owner, workspace, "ptt-registered-device", policies,
                    syntheticQuestionConfiguration(), verify = { operation, effect, _ ->
                    val id = JSONObject(effect).getString("id")
                    check(operation in setOf("claim_measurement", "claim_dispatch") && id in claimed)
                    check(settled.add(id))
                }) { effect, resolveMedia, authorize ->
                    authorize()
                    val command = JSONObject(effect)
                    val req = command.getJSONObject("request")
                    val event = JSONObject().put("effectId", command.getString("id"))
                    check(command.getString("id") in claimed && command.getString("id") !in settled)
                    val task = req.getString("task")
                    val profile = req.getJSONObject("modelProfile")
                    val sdkManifest = req.optJSONObject("media")
                    val now = System.currentTimeMillis()
                    if (sdkManifest != null) {
                        check(task == "ptt_asr")
                        check(canonical(sdkManifest) == canonical(manifest))
                        val handle = sdkManifest.getJSONArray("audioSegments").getJSONObject(0)
                        check(resolveMedia(handle.toString()).contentEquals(audio))
                    }
                    if (task != "ptt_asr") check(registered)
                    val kind = command.getString("kind")
                    calls.add("$kind:$task")
                    if (kind == "measure_input") {
                        val measurement = JSONObject().put("method", "firebase_cloud_count_tokens")
                            .put("payloadSha256", req.getJSONObject("payload").getString("sha256"))
                            .put("mediaSha256", sdkManifest?.let { sha(canonical(it)) } ?: JSONObject.NULL)
                            .put("sdkVersion", req.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                            .put("modelConfigDigest", profile.getString("configDigest")).put("totalTokens", 20)
                            .put("startedAtMs", now).put("finishedAtMs", now).put("completeEnvelope", true)
                            .put("responseSha256", "a".repeat(64))
                        event.put("type", "input_measured").put("measurements", JSONArray().put(measurement)).toString()
                    } else {
                        check(kind == "invoke_sdk")
                        val raw = when (task) {
                            "ptt_asr" -> JSONObject().put("type", "transcript").put("inputRef", request.runId)
                                .put("text", transcript).put("uncertainty", "low").put("method", "speech_transcription").toString()
                            "plan" -> """{"type":"plan","steps":[]}"""
                            "explain" -> """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
                            else -> error("UNEXPECTED_PTT_TASK")
                        }
                        event.put("type", "sdk_returned").put("request", req).put("provenance", "in_cloud")
                            .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0)
                            .put("finishReason", "stop").put("rawOutput", raw).put("observation", JSONObject()
                                .put("sdkVersion", req.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                                .put("startedAtMs", now).put("finishedAtMs", now).put("traceId", command.getString("id"))
                                .put("usage", JSONObject.NULL)).toString()
                    }
                }
            })
            try {
                val localOnly = app.submitRecordedVoice(audio, "en")
                assertEquals("deferred", localOnly.status)
                assertNull(localOnly.artifact)
                assertFalse("A locally saved voice question is outside Cloud AI", localOnly.cloudAi)
                assertEquals(0, openedSteps)
                assertTrue(audio.contentEquals(app.useStore { questions.openVoiceAudio(localOnly) }))
                app.useStore { setPurposeConsent("cloudAi", true) }
                val result = app.submitRecordedVoice(audio, "en")
                assertEquals(3, openedSteps)
                assertEquals("The product PTT route must register after ASR and before Plan",
                    listOf("measure_input:ptt_asr", "invoke_sdk:ptt_asr", "stale_sequence", "register", "measure_input:plan", "invoke_sdk:plan",
                        "measure_input:explain", "invoke_sdk:explain"), calls)
                assertEquals("completed", result.status)
                assertTrue("The transcript and answer depend on Cloud AI consent", result.cloudAi)
                val artifact = JSONObject(checkNotNull(result.artifact))
                assertEquals(transcript, artifact.getJSONArray("transcripts").getJSONObject(0).getString("text"))
                assertTrue(audio.contentEquals(app.useStore { questions.openVoiceAudio(result) }))
            } finally {
                app.useStore { close() }
            }
        }
    }

    fun testVoiceOriginalReopensWhenAuthorityStartupIsInterrupted() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            val waiting = CompletableDeferred<String>()
            app.configureVoiceQuestions(AndroidVoiceQuestions(online = { true }) { request ->
                waiting.complete(request.runId)
                awaitCancellation()
            })
            val audio = recordingWavHeader(3_200) + ByteArray(3_200) { 87 }
            app.useStore { setPurposeConsent("cloudAi", true) }
            val submission = async { app.submitRecordedVoice(audio, "en") }
            try {
                val runId = withTimeout(10_000) { waiting.await() }
                submission.cancelAndJoin()
                app.useStore { close() }
                AppServices.open(context).use { reopened ->
                    val restored = reopened.questions.restore()
                    assertNotNull("The original must be recoverable after interruption during authority startup", restored)
                    checkNotNull(restored)
                    assertEquals(runId, restored.id)
                    assertEquals("deferred", restored.status)
                    assertNull(restored.artifact)
                    assertEquals(100L, restored.durationMs)
                    assertTrue(audio.contentEquals(reopened.questions.openVoiceAudio(restored)))
                }
            } finally {
                submission.cancelAndJoin()
                app.useStore { close() }
            }
        }
    }

    fun testRegisteredProductVoiceUsesAuthorityOverHttps() = runBlocking {
        val encoded = (instrumentation as NavigationTestRunner).voiceIntegration ?: return@runBlocking
        val fixture = JSONObject(Base64.getUrlDecoder().decode(encoded).decodeToString())
        val origin = URI(fixture.getString("origin"))
        check(origin.host in setOf("10.0.2.2", "127.0.0.1") && AndroidVoiceAuthority.isHttpsOrigin(origin))
        val sessionId = fixture.getString("sessionId")
        check(sessionId.matches(Regex("voice-integration-[A-Za-z0-9-]+")))
        val restartPhase = fixture.optString("restartPhase")
        check(restartPhase in setOf("", "save", "restore"))
        val alias = "memoed.voice.requester.$sessionId"
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        check(keyStore.containsAlias(alias) == (restartPhase == "restore"))
        val credentials = AndroidVoiceAuthority.Credentials(fixture.getString("idToken"), fixture.getString("appCheck"))
        val certificate = CertificateFactory.getInstance("X.509").generateCertificate(ByteArrayInputStream(
            Base64.getDecoder().decode(fixture.getString("certificate"))))
        val trust = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
            load(null)
            setCertificateEntry("synthetic-authority", certificate)
        }
        val managers = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(trust) }
        val originalSockets = HttpsURLConnection.getDefaultSSLSocketFactory()
        HttpsURLConnection.setDefaultSSLSocketFactory(SSLContext.getInstance("TLS").apply {
            init(null, managers.trustManagers, null)
        }.socketFactory)
        try {
            if (restartPhase == "restore") {
                verifyVoiceAfterProcessRestart(sessionId, credentials)
                return@runBlocking
            }
            withStoreFixture(sessionId.takeIf { restartPhase == "save" }) { context ->
                val pair = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                    initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                        .setDigests(KeyProperties.DIGEST_SHA256).build())
                }.generateKeyPair()
                val selection = JSONObject().put("workspaceId", fixture.getString("workspaceId"))
                    .put("sessionId", sessionId).put("firebaseAppId", fixture.getString("firebaseAppId"))
                    .put("enrollmentProof", fixture.getString("enrollmentProof"))
                    .put("publicKey", Base64.getUrlEncoder().withoutPadding().encodeToString(pair.public.encoded))
                val response = JSONObject(AndroidVoiceAuthority.https(origin)(AndroidVoiceAuthority.CONTROL_PATH,
                    JSONObject().put("operation", "register_android_device").put("selection", selection).toString(), credentials, null))
                check(response.has("result")) { response.optString("error", "TEST_ENROLLMENT_FAILED") }
                val enrollment = response.getJSONObject("result")
                context.noBackupFilesDir.mkdirs()
                val registrationFile = File(context.noBackupFilesDir, AndroidVoiceProvisioning.REGISTRATION_FILE)
                val registration = JSONObject().put("schemaVersion", 1).put("authorityOrigin", origin.toString())
                        .put("firebaseAppId", enrollment.getString("firebaseAppId")).put("ownerId", fixture.getString("ownerId"))
                        .put("workspaceId", enrollment.getString("workspaceId")).put("sessionId", enrollment.getString("sessionId"))
                        .put("requesterId", enrollment.getString("requesterId")).put("policies", fixture.getJSONObject("policies"))
                registrationFile.writeText(registration.toString())
                val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
                val pcm = ByteArray(3_200)
                val audio = recordingWavHeader(pcm.size) + pcm
                val calls = mutableListOf<String>()
                var credentialReads = 0
                var removeKeyBeforeCredentialRead = false
                val transcript = "Find my saved beach references."
                val configured = AndroidVoiceProvisioning.connection(context, { true }) { binding ->
                    check(binding.requesterId == enrollment.getString("requesterId"))
                    if (removeKeyBeforeCredentialRead) keyStore.deleteEntry(alias)
                    AndroidVoiceProvisioning.Session({ credentialReads++; credentials }) { raw, resolveMedia, authorize ->
                        authorize()
                        val effect = JSONObject(raw)
                        val request = effect.getJSONObject("request")
                        val task = request.getString("task")
                        val kind = effect.getString("kind")
                        val media = request.optJSONObject("media")
                        if (media != null) {
                            check(task == "ptt_asr")
                            check(resolveMedia(media.getJSONArray("audioSegments").getJSONObject(0).toString()).contentEquals(audio))
                        }
                        calls.add("$kind:$task")
                        val effectId = effect.getString("id")
                        val event = JSONObject().put("effectId", effectId)
                        val now = System.currentTimeMillis()
                        val profile = request.getJSONObject("modelProfile")
                        if (kind == "measure_input") {
                            val measurement = JSONObject().put("method", "firebase_cloud_count_tokens")
                                .put("payloadSha256", request.getJSONObject("payload").getString("sha256"))
                                .put("mediaSha256", media?.let(::firebaseWireDigest) ?: JSONObject.NULL)
                                .put("sdkVersion", request.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                                .put("modelConfigDigest", profile.getString("configDigest")).put("totalTokens", 20)
                                .put("startedAtMs", now).put("finishedAtMs", now).put("completeEnvelope", true)
                                .put("responseSha256", "a".repeat(64))
                            event.put("type", "input_measured").put("measurements", JSONArray().put(measurement))
                        } else {
                            check(kind == "invoke_sdk")
                            val output = when (task) {
                                "ptt_asr" -> JSONObject().put("type", "transcript").put("inputRef", request.getString("runId"))
                                    .put("text", transcript).put("uncertainty", "low").put("method", "speech_transcription").toString()
                                "plan" -> """{"type":"plan","steps":[]}"""
                                "explain" -> """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
                                else -> error("UNEXPECTED_PTT_TASK")
                            }
                            event.put("type", "sdk_returned").put("request", request).put("provenance", "in_cloud")
                                .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0)
                                .put("finishReason", "stop").put("rawOutput", output).put("observation", JSONObject()
                                    .put("sdkVersion", request.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                                    .put("startedAtMs", now).put("finishedAtMs", now).put("traceId", effectId).put("usage", JSONObject.NULL))
                        }
                        event.toString()
                    }
                }
                app.configureVoiceQuestions(configured)
                try {
                    val local = app.submitRecordedVoice(audio, "en")
                    assertEquals("deferred", local.status)
                    assertTrue(calls.isEmpty())
                    assertTrue(audio.contentEquals(app.useStore { questions.openVoiceAudio(local) }))
                    app.useStore { setPurposeConsent("cloudAi", true) }
                    val result = app.submitRecordedVoice(audio, "en")
                    assertEquals("Provisioned HTTPS question ($calls)", "completed", result.status)
                    assertEquals(listOf("measure_input:ptt_asr", "invoke_sdk:ptt_asr", "measure_input:plan", "invoke_sdk:plan",
                        "measure_input:explain", "invoke_sdk:explain"), calls)
                    val artifact = JSONObject(checkNotNull(result.artifact))
                    assertEquals(transcript, artifact.getJSONArray("transcripts").getJSONObject(0).getString("text"))
                    assertTrue(audio.contentEquals(app.useStore { questions.openVoiceAudio(result) }))
                    if (restartPhase == "save") {
                        File(context.filesDir, "voice-restart-receipt.json").writeText(JSONObject()
                            .put("pid", android.os.Process.myPid()).put("runId", result.id)
                            .put("artifactSha256", firebaseWireDigest(artifact))
                            .put("audioSha256", MessageDigest.getInstance("SHA-256").digest(audio).toHexString())
                            .toString())
                        // The host stops this process with its Store and SQLite connection still open.
                        withTimeout(90_000) { awaitCancellation() }
                    }
                    app.useStore { close() }
                    val reopened = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
                    reopened.configureVoiceQuestions(configured)
                    try {
                        val restored = checkNotNull(reopened.useStore { questions.restore() })
                        assertEquals("Completed question must restore using its read-only authority", "completed", restored.status)
                        assertEquals(result.id, restored.id)
                        assertEquals(artifact.toString(), restored.artifact)
                        assertTrue(audio.contentEquals(reopened.useStore { questions.openVoiceAudio(restored) }))
                        assertEquals(6, calls.size)
                        reopened.useStore {
                            setPurposeConsent("share", true)
                            setPurposeConsent("sync", true)
                            assertEquals("Changing other purposes preserves the approved Cloud AI result", artifact.toString(), questions.restore()?.artifact)
                        }
                        val credentialsBeforeChange = credentialReads
                        registrationFile.writeText(JSONObject(registration.toString()).put("workspaceId", "unrelated-workspace-fixture").toString())
                        assertNull(reopened.useStore { questions.restore()?.artifact })
                        assertEquals("A replacement registration must not receive a previous question's scope", credentialsBeforeChange, credentialReads)
                        registrationFile.writeText(registration.toString())
                        assertEquals(artifact.toString(), reopened.useStore { questions.restore()?.artifact })
                        reopened.useStore {
                            setPurposeConsent("cloudAi", false)
                            assertNull(questions.restore()?.artifact)
                            setPurposeConsent("cloudAi", true)
                            assertNull(questions.restore()?.artifact)
                        }
                        assertEquals(6, calls.size)
                        val second = reopened.submitRecordedVoice(audio, "en")
                        assertEquals("completed", second.status)
                        val credentialsBeforeKeyRemoval = credentialReads
                        removeKeyBeforeCredentialRead = true
                        assertNull(reopened.useStore { questions.restore()?.artifact })
                        assertEquals("The registered key must still exist before reading credentials",
                            credentialsBeforeKeyRemoval, credentialReads)
                    } finally {
                        reopened.useStore { close() }
                    }
                } finally {
                    app.useStore { close() }
                }
            }
        } finally {
            HttpsURLConnection.setDefaultSSLSocketFactory(originalSockets)
            if (keyStore.containsAlias(alias)) keyStore.deleteEntry(alias)
        }
    }

    private suspend fun verifyVoiceAfterProcessRestart(
        sessionId: String,
        credentials: AndroidVoiceAuthority.Credentials,
    ) = withStoreFixture(sessionId) { context ->
        val receipt = JSONObject(File(context.filesDir, "voice-restart-receipt.json").readText())
        assertTrue("Restore must run in a new app process", receipt.getInt("pid") != android.os.Process.myPid())
        var credentialReads = 0
        val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
        val connection = AndroidVoiceProvisioning.connection(context, { true }) {
            AndroidVoiceProvisioning.Session({ credentialReads++; credentials }) { _, _, _ ->
                error("RESTORE_MUST_NOT_INVOKE_MODEL")
            }
        }
        app.configureVoiceQuestions(connection)
        try {
            val result = checkNotNull(app.useStore { questions.restore() })
            assertEquals("completed", result.status)
            assertEquals(receipt.getString("runId"), result.id)
            assertEquals(receipt.getString("artifactSha256"), firebaseWireDigest(JSONObject(checkNotNull(result.artifact))))
            val audio = checkNotNull(app.useStore { questions.openVoiceAudio(result) })
            try {
                assertEquals(receipt.getString("audioSha256"), MessageDigest.getInstance("SHA-256").digest(audio).toHexString())
            } finally {
                audio.fill(0)
            }
            assertEquals("Only the read-only completed authority request may read credentials", 1, credentialReads)
        } finally {
            app.useStore { close() }
        }
    }

    fun testProductTextQuestionLocalAndGuardedHybrid() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication
            val token = "localquestion" + UUID.randomUUID().toString().replace("-", "")
            val expectedTraces = mutableListOf<Triple<Questions.Result, Int, String>>()
            var localMeasures = 0
            var cloudMeasures = 0
            var cloudInvokes = 0
            var allowHybrid = true
            var appCheck = true
            var authority = true
            var budget = true
            var revokeAtAdmission = false
            var localUnavailable = false
            val serverOwner = "bound-hybrid-firebase-user"
            val serverGeneration = 13L
            fun dispatch(command: JSONObject, cloud: Boolean, localMeasure: Boolean = true): String {
                val request = command.getJSONObject("request")
                val effectId = command.getString("id")
                val profile = request.getJSONObject("modelProfile")
                val time = System.currentTimeMillis()
                val event = JSONObject().put("effectId", effectId)
                fun model(local: Boolean) = profile.getString(if (local) "localModel" else "cloudModel")
                if (command.getString("kind") == "measure_input") {
                    if (localMeasure) localMeasures++
                    if (cloud) cloudMeasures++
                    val measures = JSONArray()
                    for (local in listOfNotNull(true.takeIf { localMeasure }, false.takeIf { cloud })) {
                        measures.put(JSONObject().put("method", if (local) "firebase_android_on_device_count_tokens"
                            else "firebase_cloud_count_tokens").put("sdkVersion", request.getString("sdkVersion"))
                            .put("modelId", model(local)).put("modelConfigDigest", profile.getString("configDigest"))
                            .put("payloadSha256", request.getJSONObject("payload").getString("sha256"))
                            .put("mediaSha256", JSONObject.NULL).put("totalTokens", 120)
                            .put("startedAtMs", time).put("finishedAtMs", time)
                            .put("completeEnvelope", true).put("responseSha256", "f".repeat(64)))
                    }
                    return event.put("type", "input_measured").put("measurements", measures).toString()
                }
                assertEquals("invoke_sdk", command.getString("kind"))
                if (cloud) cloudInvokes++
                val output = when (request.getString("task")) {
                    "plan" -> """{"type":"plan","steps":[]}"""
                    "explain" -> """{"type":"explain","claim":{"placeId":"gangmun","visited":false,"sources":[]}}"""
                    else -> error("UNEXPECTED_QUESTION_TASK")
                }
                return event.put("type", "sdk_returned").put("request", request)
                    .put("provenance", if (cloud) "in_cloud" else "on_device")
                    .put("observedLocal", if (cloud) 0 else 1).put("observedCloud", if (cloud) 1 else 0)
                    .put("verifiedUnused", 0).put("finishReason", "stop").put("rawOutput", output)
                    .put("observation", JSONObject().put("sdkVersion", request.getString("sdkVersion"))
                        .put("modelId", model(!cloud)).put("startedAtMs", time).put("finishedAtMs", time)
                        .put("traceId", effectId).put("usage", JSONObject().put("inputTokens", 120).put("outputTokens", 18)))
                    .toString()
            }
            app.host = Questions.Host(online = { true }, localText = {
                Questions.TextDevice("gemini-nano") { effect, authorize ->
                    authorize()
                    val command = JSONObject(effect)
                    assertEquals("only_on_device", command.getJSONObject("request").getString("mode"))
                    dispatch(command, false)
                }
            }) { request ->
                if (!allowHybrid) return@Host null
                val config = syntheticQuestionConfiguration().apply {
                    put("mode", "prefer_on_device").put("localAllowed", true)
                    getJSONObject("host").put("localApi", true).put("localReady", true)
                        .put("noCloudGuardVerified", true).put("appCheckReady", appCheck)
                    getJSONObject("modelProfile").put("localModel", "gemini-nano")
                        .put("thinkingLevel", JSONObject.NULL).put("modalities", JSONArray(listOf("text")))
                    getJSONArray("bounds").getJSONObject(0).put("mode", "prefer_on_device").put("maximum", 2)
                }
                val scope = boundQuestionScope(request)
                val host = object : MemoedPorts {
                    override suspend fun authority() = JSONObject(scope.toString()).apply {
                        remove("sources")
                        put("scopeDigest", remove("digest"))
                        put("ownerId", if (authority) serverOwner else "foreign-owner")
                        put("leaseGeneration", serverGeneration).put("deleted", false).put("observedAtMs", System.currentTimeMillis())
                    }.toString()

                    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                        val command = JSONObject(effect)
                        val result = JSONObject().put("effectId", command.getString("id"))
                        return when (command.getString("kind")) {
                            "reserve_attempts" -> result.put("type", "reservation_committed")
                                .put("receiptId", "fixture-${command.getString("id")}")
                            "release_reservation", "cancel_operation" -> result.put("type", "cleanup_finished").put("success", true)
                            else -> error("UNEXPECTED_QUESTION_EFFECT")
                        }.toString()
                    }
                }
                val lease = ProtectedStore.QuestionAuthority(
                    serverOwner, serverGeneration, request.deadlineMs - 1_000, request.deadlineMs, request.scopeDigest,
                )
                Questions.Route(scope, config, host, admitCloud = { admission ->
                    assertEquals("Server run binding needs the original request deadline", request.deadlineMs, admission.runDeadlineMs)
                    val sdkDeadline = JSONObject(admission.effect).getJSONObject("request").getLong("deadlineMs")
                    assertEquals("SDK execution stops when the lease expires", lease.leaseExpiresAtMs, sdkDeadline)
                    check(budget)
                    if (revokeAtAdmission) app.useStore { setPurposeConsent("cloudAi", false) }
                }, cloudAuthority = lease) { effect, _, authorize ->
                    authorize()
                    val command = JSONObject(effect)
                    val mode = command.getJSONObject("request").getString("mode")
                    if (localUnavailable && mode == "prefer_on_device") {
                        assertEquals("measure_input", command.getString("kind"))
                        JSONObject().put("effectId", command.getString("id"))
                            .put("type", "input_measurement_failed").put("error", "unsupported")
                            .put("localUnavailable", true).toString()
                    } else {
                        assertEquals(if (localUnavailable) "only_in_cloud" else "prefer_on_device", mode)
                        dispatch(command, true, localMeasure = !localUnavailable)
                    }
                }
            }
            try {
                val source = app.saveNote("Synthetic local note $token", false, UUID.randomUUID())
                suspend fun ask(label: String, cloud: Int, provenance: String?, complete: Boolean = provenance != null,
                    traces: Int = if (complete) 2 else 1) {
                    localMeasures = 0
                    cloudMeasures = 0
                    cloudInvokes = 0
                    val saved = app.askText(token, "en")
                    assertEquals("$label cloud measure", cloud, cloudMeasures)
                    assertEquals("$label cloud invoke", cloud, cloudInvokes)
                    // These synthetic answers cite nothing, so every result keeps listing the local match.
                    assertEquals(label, listOf(source), saved.localOriginals.map { it.evidence.sourceId })
                    if (complete) {
                        assertEquals(label, "completed", saved.status)
                        assertNotNull(label, saved.artifact)
                    } else if (provenance != null) {
                        assertEquals(label, "partial", saved.status)
                        val omission = JSONObject(checkNotNull(saved.artifact)).getJSONArray("omissions").getJSONObject(0)
                        assertEquals("explain_attempt_budget_exhausted", omission.getString("reason"))
                    } else {
                        assertNull(label, saved.artifact)
                    }
                    if (provenance != null) {
                        assertEquals(label, if (localUnavailable) 0 else traces, localMeasures)
                        expectedTraces += Triple(saved, traces, provenance)
                    }
                }
                ask("no consent", 0, "on_device")
                app.useStore { setPurposeConsent("cloudAi", true) }
                allowHybrid = false
                ask("only on device", 0, "on_device")
                allowHybrid = true
                appCheck = false
                ask("no App Check", 0, "on_device")
                appCheck = true
                authority = false
                ask("no authority", 0, null)
                authority = true
                budget = false
                ask("no budget", 0, null)
                budget = true
                // The pinned SDK's two-attempt hybrid bound consumes the text goal budget on plan. The plan read
                // nothing, so Core renders the explanation without a model step on either Cloud AI route.
                ask("SDK cloud fallback", 1, "in_cloud", traces = 1)
                localUnavailable = true
                ask("Core-selected cloud preflight route", 1, "in_cloud", traces = 1)
                val savedCloud = expectedTraces.last().first
                val restored = app.useStore { questions.restore() }
                assertEquals(savedCloud.id, restored?.id)
                assertEquals("invalidated", restored?.status)
                assertNull(restored?.artifact)
                assertEquals(1, cloudInvokes)
                localUnavailable = false
                revokeAtAdmission = true
                ask("revoked", 0, null)
            } finally {
                app.useStore { close() }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                for ((saved, count, provenance) in expectedTraces) {
                    val state = JSONObject(checkNotNull(store.questionJournal(saved.id, saved.generation).load()))
                        .getJSONObject("state")
                    val traces = state.getJSONArray("traces")
                    assertEquals(count, traces.length())
                    for (index in 0 until traces.length()) {
                        assertEquals(provenance, traces.getJSONObject(index).getString("provenance"))
                    }
                }
            }
        }
    }

    /** A synthetic server-bound Cloud AI text route and its read-only completed snapshot. */
    private class SyntheticCloudText(private val registrationDigest: String? = null) {
        val owner = "synthetic-text-cloud-owner"
        private val leaseGeneration = 7L
        var dispatches = 0
        var snapshotReads = 0
        private val bound = mutableMapOf<String, JSONArray>()

        private fun snapshot(scopeDigest: String) = JSONObject().put("ownerId", owner).put("scopeDigest", scopeDigest)
            .put("epoch", 1).put("sourceRevision", 1).put("serverSequence", 1).put("cloudAi", true)
            .put("sync", false).put("share", false).put("deleted", false).put("leaseGeneration", leaseGeneration)
            .put("observedAtMs", System.currentTimeMillis()).put("sourceVersions", bound[scopeDigest] ?: JSONArray())

        fun completed(request: Questions.RestoreRequest): String? {
            snapshotReads++
            if (request.ownerId != owner || request.registrationDigest != registrationDigest) return null
            return snapshot(request.scopeDigest).toString()
        }

        fun route(request: Questions.RouteRequest, configuration: JSONObject): Questions.Route {
            val scope = boundQuestionScope(request)
            bound[request.scopeDigest] = scope.getJSONArray("sourceVersions")
            val host = object : MemoedPorts {
                override suspend fun authority() = snapshot(request.scopeDigest).toString()

                override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                    val command = JSONObject(effect)
                    val result = JSONObject().put("effectId", command.getString("id"))
                    return when (command.getString("kind")) {
                        "reserve_attempts" -> result.put("type", "reservation_committed")
                            .put("receiptId", "text-cloud-${command.getString("id")}")
                        "release_reservation", "cancel_operation" -> result.put("type", "cleanup_finished").put("success", true)
                        else -> error("UNEXPECTED_QUESTION_EFFECT")
                    }.toString()
                }
            }
            val lease = ProtectedStore.QuestionAuthority(owner, leaseGeneration, request.deadlineMs - 1_000,
                request.deadlineMs, request.scopeDigest)
            return Questions.Route(scope, configuration, host, admitCloud = {}, cloudAuthority = lease,
                registrationDigest = registrationDigest) { raw, _, authorize ->
                authorize()
                dispatches++
                val effect = JSONObject(raw)
                val sdk = effect.getJSONObject("request")
                check(sdk.getString("mode") == "only_in_cloud" && sdk.isNull("media"))
                val profile = sdk.getJSONObject("modelProfile")
                val now = System.currentTimeMillis()
                val event = JSONObject().put("effectId", effect.getString("id"))
                if (effect.getString("kind") == "measure_input") {
                    event.put("type", "input_measured").put("measurements", JSONArray().put(JSONObject()
                        .put("method", "firebase_cloud_count_tokens").put("sdkVersion", sdk.getString("sdkVersion"))
                        .put("modelId", profile.getString("cloudModel")).put("modelConfigDigest", profile.getString("configDigest"))
                        .put("payloadSha256", sdk.getJSONObject("payload").getString("sha256"))
                        .put("mediaSha256", JSONObject.NULL).put("totalTokens", 40).put("startedAtMs", now)
                        .put("finishedAtMs", now).put("completeEnvelope", true).put("responseSha256", "d".repeat(64))))
                } else {
                    val output = when (sdk.getString("task")) {
                        "plan" -> """{"type":"plan","steps":[]}"""
                        "explain" -> """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
                        else -> error("UNEXPECTED_QUESTION_TASK")
                    }
                    event.put("type", "sdk_returned").put("request", sdk).put("provenance", "in_cloud")
                        .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0)
                        .put("finishReason", "stop").put("rawOutput", output).put("observation", JSONObject()
                            .put("sdkVersion", sdk.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                            .put("startedAtMs", now).put("finishedAtMs", now).put("traceId", effect.getString("id"))
                            .put("usage", JSONObject.NULL))
                }
                event.toString()
            }
        }
    }

    fun testLateCloudTextResultAfterRevocationIsWithdrawn() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication
            val cloud = SyntheticCloudText()
            var revokeAfterFinalSave = false
            var finalSaves = 0
            app.host = Questions.Host(online = { true }, wrapJournal = { journal ->
                object : MemoedJournal by journal {
                    override suspend fun commit(expectedRevision: Long, result: String): Boolean {
                        val saved = journal.commit(expectedRevision, result)
                        if (saved && JSONObject(result).getJSONObject("view").optJSONObject("artifact") != null) {
                            finalSaves++
                            // Revocation lands after the answer is durably saved and before the run returns.
                            if (revokeAfterFinalSave) app.useStore { setPurposeConsent("cloudAi", false) }
                        }
                        return saved
                    }
                }
            }) { request -> cloud.route(request, syntheticQuestionConfiguration()) }
            val late = try {
                app.useStore { setPurposeConsent("cloudAi", true) }
                app.useStore { saveNote("Synthetic late Cloud AI question original") }
                val shown = app.askText("Synthetic late Cloud AI question", "en")
                assertEquals("completed", shown.status)
                assertNotNull(shown.artifact)
                assertTrue(shown.cloudAi)
                revokeAfterFinalSave = true
                app.askText("Synthetic late Cloud AI question", "en").also { late ->
                    assertEquals("Both answers were saved while Cloud AI was allowed", 2, finalSaves)
                    assertTrue(late.cloudAi)
                    assertEquals("A Cloud AI result returned after revocation needs revalidation", "invalidated", late.status)
                    assertNull(late.artifact)
                    assertTrue(late.localOriginals.isEmpty())
                    assertFalse(app.useStore { purposeConsent().cloudAi })
                }
            } finally {
                app.useStore { close() }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val durable = JSONObject(checkNotNull(store.questionJournal(late.id, late.generation).load()))
                assertEquals("The late answer reached the journal before it was withheld", "completed",
                    durable.getJSONObject("state").getString("status"))
                assertNotNull(durable.getJSONObject("view").optJSONObject("artifact"))
            }
            assertEquals("Each plan read nothing, so no explanation was sent", 4, cloud.dispatches)
        }
    }

    fun testCloudTextAnswerRestoresOnlyUnderItsConsentRevision() = runBlocking {
        withStoreFixture { context ->
            val cloud = SyntheticCloudText(registrationDigest = "c".repeat(64))
            fun open() = (Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication).apply {
                host = Questions.Host(online = { true }, completedSnapshot = cloud::completed) { request ->
                    cloud.route(request, syntheticQuestionConfiguration())
                }
            }
            suspend fun <T> restarted(action: suspend AppServices.() -> T): T {
                val app = open()
                try {
                    return app.useStore(action)
                } finally {
                    app.useStore { close() }
                }
            }
            val first = open()
            val saved = try {
                first.useStore { setPurposeConsent("cloudAi", true) }
                first.useStore { saveNote("Synthetic restored Cloud AI question original") }
                first.askText("Synthetic restored Cloud AI question", "en")
            } finally {
                first.useStore { close() }
            }
            assertEquals("completed", saved.status)
            val artifact = checkNotNull(saved.artifact)
            val restored = checkNotNull(restarted { questions.restore() })
            assertEquals(saved.id, restored.id)
            assertEquals("A Cloud AI text answer restores under its unchanged consent", "completed", restored.status)
            assertEquals(artifact, restored.artifact)
            assertTrue(restored.cloudAi)
            assertEquals(1, cloud.snapshotReads)

            restarted { setPurposeConsent("cloudAi", false) }
            val revoked = checkNotNull(restarted { questions.restore() })
            assertEquals(saved.id, revoked.id)
            assertNull("Revocation withholds the restored text answer", revoked.artifact)
            assertEquals("invalidated", revoked.status)
            restarted { setPurposeConsent("cloudAi", true) }
            val reallowed = checkNotNull(restarted { questions.restore() })
            assertNull("Allowing Cloud AI again does not restore the withdrawn answer", reallowed.artifact)
            assertEquals("invalidated", reallowed.status)
            assertEquals("A withdrawn answer reads no completed authority", 1, cloud.snapshotReads)
            assertEquals("The plan read nothing, so no explanation was sent", 2, cloud.dispatches)
        }
    }

    fun testDefaultTextQuestionRoutesByDeviceReadinessAtStart() = runBlocking {
        withStoreFixture { context ->
            val token = "beachnote" + UUID.randomUUID().toString().replace("-", "").take(12)
            // Search needs every word of the question in a note, so the question is the unique token.
            val question = token
            val cloud = SyntheticTextCloud(question)
            var deviceReady = false
            var revokeAtRegistration = false
            val device = mutableListOf<String>()
            lateinit var app: MemoedApplication
            val connection = cloud.connection(textDevice = {
                if (!deviceReady) null else Questions.TextDevice("synthetic-device-model") { raw, authorize ->
                    authorize()
                    val effect = JSONObject(raw)
                    val request = effect.getJSONObject("request")
                    assertEquals("only_on_device", request.getString("mode"))
                    device.add("${effect.getString("kind")}:${request.getString("task")}")
                    cloud.event(effect, local = true)
                }
            }) { request ->
                assertFalse("A ready device model never asks for a server route", request.deviceTextReady)
                if (revokeAtRegistration) app.useStore { setPurposeConsent("cloudAi", false) }
            }
            app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            app.configureVoiceQuestions(connection)
            val local = listOf("measure_input:plan", "invoke_sdk:plan", "measure_input:explain", "invoke_sdk:explain")
            val ids = mutableMapOf<String, Questions.Result>()
            try {
                suspend fun ask(label: String, ready: Boolean): Questions.Result {
                    deviceReady = ready
                    cloud.clear()
                    device.clear()
                    return app.askText(question, "en").also { ids[label] = it }
                }
                val refused = ask("no consent", ready = false)
                assertEquals("Without Cloud AI consent an unready device saves the question locally", "deferred", refused.status)
                assertNull(refused.artifact)
                assertFalse(refused.cloudAi)
                assertEquals(emptyList<String>(), cloud.operations() + cloud.sdk + device)

                val offline = ask("no consent device", ready = true)
                assertEquals("completed", offline.status)
                assertFalse(offline.cloudAi)
                assertEquals(local, device)
                assertEquals("A device answer needs no authority or cloud call", emptyList<String>(), cloud.operations() + cloud.sdk)

                app.useStore { setPurposeConsent("cloudAi", true) }
                val preferred = ask("consented device", ready = true)
                assertEquals("completed", preferred.status)
                assertFalse("A model ready when the question starts answers without Cloud AI", preferred.cloudAi)
                assertEquals(local, device)
                assertEquals(emptyList<String>(), cloud.operations() + cloud.sdk)

                val ungrounded = ask("consented without original", ready = false)
                assertEquals("A question with no consented original opens no Cloud AI scope", "deferred", ungrounded.status)
                assertNull(ungrounded.artifact)
                assertFalse(ungrounded.cloudAi)
                assertEquals("No paid call can only report missing evidence", emptyList<String>(),
                    cloud.operations() + cloud.sdk + device)

                app.useStore { saveNote("Synthetic $token saved under the blue umbrella") }
                revokeAtRegistration = true
                val withdrawn = ask("revoked before grant", ready = false)
                revokeAtRegistration = false
                assertEquals("deferred", withdrawn.status)
                assertNull(withdrawn.artifact)
                assertEquals("Revocation before the server grant opens no scope", emptyList<String>(),
                    cloud.operations() + cloud.sdk + device)
                assertFalse(app.useStore { purposeConsent().cloudAi })

                app.useStore { setPurposeConsent("cloudAi", true) }
                val cloudSubset = ask("cloud subset", ready = false)
                assertEquals("An unready model at start selects the consented cloud subset", "completed", cloudSubset.status)
                assertTrue(cloudSubset.cloudAi)
                assertNotNull(cloudSubset.artifact)
                assertEquals("The plan reads the bound original, so the explanation needs no model step",
                    listOf("measure_input:plan:only_in_cloud", "invoke_sdk:plan:only_in_cloud"), cloud.sdk)
                assertEquals(emptyList<String>(), device)
                assertEquals(listOf("register_scope", "acquire_lease", "snapshot"), cloud.operations().take(3))
            } finally {
                app.useStore { close() }
            }

            ProtectedStore(context, AppServices.OWNER).use { store ->
                for ((label, saved) in ids) {
                    val state = JSONObject(checkNotNull(store.questionJournal(saved.id, saved.generation).load()))
                        .getJSONObject("state")
                    val spec = state.getJSONObject("spec")
                    val policies = spec.getJSONArray("policies")
                    val traces = state.optJSONArray("traces") ?: JSONArray()
                    val modes = (0 until traces.length()).map { traces.getJSONObject(it).getJSONObject("request").getString("mode") }
                    val provenance = (0 until traces.length()).map { traces.getJSONObject(it).getString("provenance") }
                    when (label) {
                        "cloud subset" -> {
                            assertTrue(spec.getJSONObject("scope").getBoolean("cloudAi"))
                            for (index in 0 until policies.length()) {
                                val policy = policies.getJSONObject(index)
                                assertEquals("The route is configured as PREFER_ON_DEVICE", "prefer_on_device", policy.getString("mode"))
                                assertTrue(policy.getBoolean("localAllowed"))
                                assertFalse(policy.getJSONObject("host").getBoolean("localReady"))
                                assertEquals(AndroidVoiceQuestions.TEXT_TRANSPORT, policy.getString("transportId"))
                            }
                            assertEquals("Core dispatched its ONLY_IN_CLOUD subset, not an SDK fallback", listOf("only_in_cloud"), modes)
                            assertEquals(listOf("in_cloud"), provenance)
                        }
                        "no consent device", "consented device" -> {
                            assertFalse(spec.getJSONObject("scope").getBoolean("cloudAi"))
                            assertEquals(listOf("only_on_device", "only_on_device"), modes)
                            assertEquals(listOf("on_device", "on_device"), provenance)
                        }
                        else -> {
                            assertFalse(spec.getJSONObject("scope").getBoolean("cloudAi"))
                            assertEquals(0, traces.length())
                        }
                    }
                }
            }
        }
    }

    fun testDefaultCloudTextAnswerCitesOnlyBoundConsentedOriginals() = runBlocking {
        withStoreFixture { context ->
            val token = "harborledger" + UUID.randomUUID().toString().replace("-", "").take(12)
            val question = token
            val boundBody = "The synthetic $token stays in the blue drawer."
            val withdrawnBody = "An older synthetic $token went to the attic."
            val unrelatedBody = "Synthetic unrelated memo about a mountain cabin."
            val (boundId, withdrawnId, unrelatedId) = AppServices.open(context).use { services ->
                Triple(services.saveNote(boundBody), services.saveNote(withdrawnBody), services.saveNote(unrelatedBody))
            }
            withdrawPublishedOriginal(context, withdrawnId)
            val cloud = SyntheticTextCloud(question)
            val connection = cloud.connection()
            fun open() = (Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication)
                .also { it.configureVoiceQuestions(connection) }
            val first = open()
            val saved = try {
                val refused = first.askText(question, "en")
                assertEquals("Without Cloud AI consent no original leaves the device", "deferred", refused.status)
                assertNull(refused.artifact)
                assertFalse(refused.cloudAi)
                assertEquals(emptyList<String>(), cloud.operations() + cloud.sdk)

                first.useStore { setPurposeConsent("cloudAi", true) }
                first.askText(question, "en")
            } finally {
                first.useStore { close() }
            }
            val sha = SyntheticTextCloud.sha(question)
            val registration = cloud.commands.single { it.getString("operation") == "register_scope" }
            val versions = registration.getJSONArray("sourceVersions")
            assertEquals("The scope binds only the active matching original", listOf(boundId),
                (0 until versions.length()).map { versions.getJSONObject(it).getString("sourceId") })
            assertEquals("completed", saved.status)
            assertTrue(saved.cloudAi)
            assertEquals(listOf("measure_input:plan:only_in_cloud", "invoke_sdk:plan:only_in_cloud"), cloud.sdk)
            for (request in cloud.requests) {
                val input = cloud.promptInput(request)
                val allowed = input.getJSONArray("allowedSources")
                val records = input.getJSONArray("userCorrectionsAndRecords")
                assertEquals(listOf(boundId), (0 until allowed.length()).map { allowed.getJSONObject(it).getString("originalId") })
                assertEquals(listOf(boundId), (0 until records.length()).map {
                    records.getJSONObject(it).getJSONObject("original").getString("id")
                })
                val wire = request.toString()
                assertFalse("A withdrawn original is never sent", wire.contains(withdrawnId))
                assertFalse("An original outside the question is never sent", wire.contains(unrelatedId))
                assertFalse("Cloud AI receives references, not the original body", wire.contains("blue drawer"))
            }
            // The grant's input digest repeats on every claim, as voice repeats its audio digest.
            val claims = cloud.commands.filter { it.getString("operation") in setOf("claim_measurement", "reserve", "claim_dispatch") }
            assertEquals(3, claims.size)
            for (claim in claims) assertEquals(claim.getString("operation"), sha, claim.getString("textInputSha256"))

            val artifact = JSONObject(checkNotNull(saved.artifact))
            val answer = artifact.getJSONObject("answer")
            val refs = answer.getJSONArray("sources")
            assertEquals("The answer cites the read original", 1, refs.length())
            assertEquals(boundId, refs.getJSONObject(0).getString("originalId"))
            assertEquals("deterministic_template", answer.getString("origin"))
            assertEquals("The read original concludes the answer, as on the device", "grounded_evidence", answer.getString("status"))
            assertTrue(answer.getString("message").contains("blue drawer"))
            assertTrue(answer.isNull("reason") || !answer.has("reason"))
            assertEquals("The saved answer needs no explanation step, so the device settles the run",
                1, cloud.operations().count { it == "settle_question" })
            assertEquals(boundId, artifact.getJSONArray("readResults").getJSONObject(0).getJSONArray("records")
                .getJSONObject(0).getJSONObject("original").getString("id"))
            val explanations = artifact.getJSONArray("explanations")
            assertTrue("The explanation quotes the cited original", (0 until explanations.length()).any {
                explanations.getJSONObject(it).toString().contains("blue drawer")
            })
            val cited = saved.localOriginals.single().evidence
            assertEquals(boundId, cited.sourceId)
            assertEquals(cited.version.getLong("rowRevision"), refs.getJSONObject(0).getLong("revision"))

            val reopened = open()
            try {
                val quote = reopened.useStore { openOriginalText(cited) }
                assertTrue(quote.isNotBlank() && boundBody.contains(quote))
                val restored = checkNotNull(reopened.useStore { questions.restore() })
                assertEquals(saved.id, restored.id)
                assertEquals("The grounded Cloud AI answer restores through the completed authority", "completed", restored.status)
                assertEquals(saved.artifact, restored.artifact)
                assertEquals(listOf(boundId), restored.localOriginals.map { it.evidence.sourceId })
                assertEquals(1, cloud.snapshotReads)
                reopened.useStore { setPurposeConsent("cloudAi", false) }
                assertNull("Revocation withholds the restored answer", reopened.useStore { questions.restore()?.artifact })
            } finally {
                reopened.useStore { close() }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                assertTrue("The cited original reopens byte for byte", store.openLocalTextOriginal(cited.sourceId,
                    saved.generation, cited.version).contentEquals(boundBody.encodeToByteArray()))
            }
            Log.i("MemoedCloudText", "bound=1 withdrawn=0 unrelated=0 cloudCalls=1 cited=1 originalBytesMatch=true " +
                "answer=${answer.getString("status")}/${answer.optString("reason")}")
        }
    }

    fun testCloudTextAnswerThatReadsNothingKeepsLocalMatchesAndOneCall() = runBlocking {
        withStoreFixture { context ->
            val token = "unreadledger" + UUID.randomUUID().toString().replace("-", "").take(12)
            val body = "The synthetic $token waits on the kitchen shelf."
            val sourceId = AppServices.open(context).use { it.saveNote(body) }
            val cloud = SyntheticTextCloud(token).apply { planReads = false }
            val app = (Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication)
                .also { it.configureVoiceQuestions(cloud.connection()) }
            val saved = try {
                app.useStore { setPurposeConsent("cloudAi", true) }
                app.askText(token, "en")
            } finally {
                app.useStore { close() }
            }
            assertEquals("completed", saved.status)
            assertTrue(saved.cloudAi)
            assertEquals("An explanation with no read original is not sent to the model",
                listOf("measure_input:plan:only_in_cloud", "invoke_sdk:plan:only_in_cloud"), cloud.sdk)
            val answer = JSONObject(checkNotNull(saved.artifact)).getJSONObject("answer")
            assertEquals("insufficient_evidence", answer.getString("status"))
            assertEquals("no_read_sources", answer.getString("reason"))
            assertEquals(0, answer.getJSONArray("sources").length())
            assertEquals("An answer that cites nothing still lists the local match", listOf(sourceId),
                saved.localOriginals.map { it.evidence.sourceId })
            assertEquals(1, cloud.operations().count { it == "settle_question" })
        }
    }

    fun testDefaultTextReadsRegisteredTextPoliciesWithoutCreatingAnAccount() = runBlocking {
        withStoreFixture { context ->
            val raw = """{
              "schemaVersion":2,"authorityOrigin":"https://fixture.invalid",
              "firebaseAppId":"1:123456:android:deadbeef",
              "ownerId":"fixture-owner","workspaceId":"fixture-workspace",
              "requesterId":"fixture-requester","sessionId":"fixture-session",
              "policies":{
                "ptt_asr":{"id":"asr-policy","digest":"${"1".repeat(64)}"},
                "plan":{"id":"plan-policy","digest":"${"2".repeat(64)}"},
                "explain":{"id":"explain-policy","digest":"${"3".repeat(64)}"}
              },
              "textPolicies":{
                "plan":{"id":"text-plan-policy","digest":"${"4".repeat(64)}"},
                "explain":{"id":"text-explain-policy","digest":"${"5".repeat(64)}"}
              }
            }""".trimIndent()
            val file = java.io.File(context.noBackupFilesDir, AndroidVoiceProvisioning.REGISTRATION_FILE)
            checkNotNull(file.parentFile).mkdirs()
            for (invalid in listOf(
                raw.replace("\"schemaVersion\":2", "\"schemaVersion\":1"),
                raw.replace("\"schemaVersion\":2", "\"schemaVersion\":3"),
                raw.replace("\"text-plan-policy\"", "\"plan-policy\""),
                raw.replace("\"plan\":{\"id\":\"text-plan-policy\"", "\"ptt_asr\":{\"id\":\"text-plan-policy\""),
            )) {
                file.writeText(invalid)
                assertNull(invalid, AndroidVoiceProvisioning.readRegistration(context))
            }
            file.writeText(JSONObject(raw).apply { remove("textPolicies") }.toString())
            assertNull("Version 2 requires its text policies", AndroidVoiceProvisioning.readRegistration(context))
            file.writeText(JSONObject(raw).apply { remove("textPolicies"); put("schemaVersion", 1) }.toString())
            assertEquals("A version 1 registration stays voice-only", emptyMap<String, M103VoiceHost.Policy>(),
                checkNotNull(AndroidVoiceProvisioning.readRegistration(context)).textPolicies)
            file.writeText(raw)
            val read = checkNotNull(AndroidVoiceProvisioning.readRegistration(context))
            assertEquals(setOf("ptt_asr", "plan", "explain"), read.policies.keys)
            assertEquals(mapOf("plan" to "text-plan-policy", "explain" to "text-explain-policy"),
                read.textPolicies.mapValues { it.value.id })

            // The default text device is the real on-device model: absent on an emulator, present on a ready phone.
            val modelReady = firebaseTextDevice() != null
            val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
            try {
                app.useStore { setPurposeConsent("cloudAi", true) }
                val saved = app.askText("Synthetic registered text question", "en")
                // With no saved original the Cloud AI route stays closed even with consent and a v2 registration:
                // no account is created and nothing reaches the cloud.
                assertFalse("A question without an original opens no Cloud AI scope", saved.cloudAi)
                ProtectedStore(context, AppServices.OWNER).use { store ->
                    val state = JSONObject(checkNotNull(store.questionJournal(saved.id, saved.generation).load()))
                        .getJSONObject("state")
                    assertFalse(state.getJSONObject("spec").getJSONObject("scope").getBoolean("cloudAi"))
                    assertEquals("No cloud call", 0, state.getJSONObject("ledger").getInt("observedCloud"))
                    if (modelReady) {
                        assertEquals("A ready on-device model answers locally", "completed", saved.status)
                        val policies = state.getJSONObject("spec").getJSONArray("policies")
                        assertTrue((0 until policies.length()).all { policies.getJSONObject(it).getString("mode") == "only_on_device" })
                        assertEquals("deterministic_template",
                            JSONObject(checkNotNull(saved.artifact)).getJSONObject("answer").getString("origin"))
                    } else {
                        assertEquals("Without an on-device model the question is saved for later analysis", "deferred", saved.status)
                        assertNull(saved.artifact)
                    }
                    Log.i("MemoedTextRoute", "modelReady=$modelReady status=${saved.status} cloudAi=${saved.cloudAi} " +
                        "observedCloud=${state.getJSONObject("ledger").getInt("observedCloud")}")
                }
            } finally {
                app.useStore { close() }
            }
        }
    }

    fun testTypedDevicePlanValidPublishes() = typedDevicePlan("""{"type":"plan","steps":[]}""", 0, 1, "completed",
        expectVerdict = "none/none")

    fun testTypedDevicePlanWithSavedOriginalPublishesAndRetainsLocalMatch() =
        typedDevicePlan(null, 0, 1, "completed", expectVerdict = "none/none", tool = "search_sources")

    fun testTypedDevicePlanReadSavedSource() =
        typedDevicePlan(null, 0, 1, "completed", expectVerdict = "none/none", tool = "read_saved_source")

    fun testTypedDevicePlanFindsAndRestoresNaturalLanguageSources() {
        val cases = listOf(
            "Airbnb gate code?" to "Gate code #4829*. The keypad is on the left post.",
            "Which beach did I actually visit, and what should I prepare for Carmel this weekend?" to
                "I went to Carmel River State Beach on August 17. Next time I need real parking.",
            "What does Milo's October vet receipt say?" to "Veterinary receipt. Patient Milo. Prescribed Oct 14.",
        )
        for ((question, original) in cases) {
            typedDevicePlan(null, 0, 1, "completed", expectVerdict = "none/none", tool = "read_saved_source",
                question = question, originalBody = original, locale = "en")
        }
    }

    fun testTypedDevicePlanRestoresCitationAndWithholdsCorrectedAnswer() =
        typedDevicePlan(null, 0, 1, "completed", expectVerdict = "none/none", tool = "read_saved_source",
            publishedMutation = "correct")

    fun testTypedDevicePlanRestoresCitationAndWithholdsWithdrawnAnswer() =
        typedDevicePlan(null, 0, 1, "completed", expectVerdict = "none/none", tool = "read_saved_source",
            publishedMutation = "withdraw")

    fun testTypedDevicePlanWithholdsAnswerWhenOriginalVerificationFails() =
        typedDevicePlan(null, 0, 1, "completed", expectVerdict = "none/none", tool = "read_saved_source",
            publishedMutation = "missing")

    fun testTypedDevicePlanInvalidatesWhenFinalSaveRejectsStaleSources() =
        typedDevicePlan(null, 0, 1, "invalidated", tool = "read_saved_source", correctAtFinalSave = true)

    fun testTypedDevicePlanWithoutSourceIsInsufficientEvidence() =
        typedDevicePlan("""{"type":"plan","steps":[{"tool":"search_sources","sources":[{"originalId":"unknown-source","revision":1}]}]}""",
            0, 1, "completed", expectVerdict = "none/none", noSource = true)

    fun testTypedDevicePlanRejectsCorrectionBeforeRead() =
        typedDevicePlan(null, 0, 1, "invalidated", tool = "search_sources", mutation = "correct")

    fun testTypedDevicePlanRejectsWithdrawalBeforeRead() =
        typedDevicePlan(null, 0, 1, "invalidated", tool = "read_saved_source", mutation = "withdraw")

    fun testTypedDevicePlanWrongShapeFails() = typedDevicePlan("""{"type":"plan","steps":{}}""", 0, 1, "failed",
        expectVerdict = "shape/schema_violation")

    fun testTypedDevicePlanNonemptyReferenceFreeStepFailsShape() = typedDevicePlan(
        """{"type":"plan","steps":[{"tool":"search_sources","sources":[]}]}""",
        0, 1, "failed", expectVerdict = "shape/schema_violation",
    )

    fun testTypedDevicePlanOutOfScopeSourceFails() = typedDevicePlan(
        """{"type":"plan","steps":[{"tool":"read_saved_source","sources":[{"originalId":"unknown-source","revision":1}]}]}""",
        0, 1, "failed", expectVerdict = "source_scope/grounding_violation",
    )

    fun testTypedDevicePlanNonStopFails() = typedDevicePlan("""{"type":"plan","steps":[]}""", 1, 1, "failed")

    fun testTypedDevicePlanMissingFinishFails() = typedDevicePlan("""{"type":"plan","steps":[]}""", null, 1, "failed")

    fun testTypedDevicePlanMultipleCandidatesFail() = typedDevicePlan(null, null, 2, "failed")

    fun testTypedDevicePlanNullObjectFails() = typedDevicePlan(null, 0, 1, "failed")

    fun testTypedDevicePlanOverLimitSkipsInvocation() = typedDevicePlan(null, null, 0, "failed", overLimit = true)

    /**
     * AICore refuses the on-device count while the app is in the background ([ErrorCode 30], as observed on Fold8). The
     * question is saved for later analysis with nothing reserved or dispatched, restores that way, and the same
     * question asked again in the foreground is answered from the original it reads.
     */
    fun testTypedDevicePlanRefusedInTheBackgroundIsDeferredAndCanBeAskedAgain() = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication
            val question = "합성 배경 질문 기록이 있나요?"
            val originalId = UUID.randomUUID()
            var foreground = false
            var refusals = 0
            var counts = 0
            var invokes = 0
            var cloudRoutes = 0
            val synthetic = object : MemoedFirebaseSdkPort.TypedPlanDevice {
                override suspend fun count(request: TypedPlanInput, authorize: suspend () -> Unit): Int = foregroundOnly {
                    authorize()
                    if (!foreground) {
                        refusals++
                        // Firebase AI Logic On-Device wraps AICore's refusal; its cause keeps AICore's message.
                        throw IllegalStateException("Unknown exception", RuntimeException("[ErrorCode 30] Background " +
                            "usage is blocked. Please use the API when your app is in the foreground instead."))
                    }
                    counts++
                    120
                }

                override suspend fun generate(request: TypedPlanInput, authorize: suspend () -> Unit): TypedPlanResult {
                    authorize()
                    invokes++
                    return TypedPlanResult(1, 0, JSONObject("""{"type":"plan","steps":[{"tool":"read_saved_source",""" +
                        """"sources":[{"originalId":"$originalId","revision":1}]}]}"""))
                }
            }
            val port = MemoedFirebaseSdkPort.localTypedPlanPort(synthetic, localGuard = { true })
            app.host = Questions.Host(online = { true }, localText = {
                Questions.TextDevice("synthetic-nano", typedPlan = true) { effect, authorize ->
                    if (JSONObject(effect).getString("kind") == "measure_input") port.measure(effect, authorize)
                    else port.invoke(effect, authorizeDispatch = authorize)
                }
            }) {
                cloudRoutes++
                error("UNEXPECTED_CLOUD_AUTHORITY")
            }
            val deferred = try {
                assertEquals(originalId.toString(), app.useStore { saveNote(question, id = originalId) })
                val deferred = app.askText(question, "ko")
                assertEquals("deferred", deferred.status)
                assertNull(deferred.artifact)
                assertTrue(deferred.localOriginals.isEmpty())
                assertEquals(1, refusals)
                assertEquals(0, counts)
                assertEquals(0, invokes)
                val restored = checkNotNull(app.useStore { questions.restore() })
                assertEquals(deferred.id, restored.id)
                assertEquals("deferred", restored.status)
                assertNull(restored.artifact)

                foreground = true
                val answered = app.askText(question, "ko")
                assertEquals("completed", answered.status)
                assertTrue(answered.id != deferred.id)
                reopenGroundedCitation(app, answered, originalId, question)
                assertEquals(1, refusals)
                assertEquals(1, counts)
                assertEquals(1, invokes)
                assertEquals(0, cloudRoutes)
                deferred
            } finally {
                app.useStore { close() }
            }
            // The refused run saved nothing measured, reserved or dispatched. Read once the app closed its Store.
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val state = JSONObject(checkNotNull(store.questionJournal(deferred.id, deferred.generation).load()))
                    .getJSONObject("state")
                assertEquals("deferred", state.getString("status"))
                assertEquals("sdk_input_measurement_unavailable", state.getString("reason"))
                val ledger = state.getJSONObject("ledger")
                assertEquals(0, ledger.getInt("logicalCalls"))
                assertEquals(0, ledger.getInt("reserved"))
                assertEquals(0, ledger.getInt("unknown"))
                assertEquals(0, state.getJSONArray("inputMeasurements").length())
                assertEquals(0, state.getJSONArray("traces").length())
            }
            Log.i("MemoedTypedPlan", "background=deferred reason=sdk_input_measurement_unavailable invoke=0 " +
                "foreground=completed answer=grounded_evidence invoke=1 cloud=0")
        }
    }

    fun testInterruptedLocalQuestionRestoresWithoutReplayingOrRefundingTheSdkCall() = runBlocking {
        withStoreFixture { context ->
            val question = "합성 재시작 기록 2486이 있나요?"
            val original = UUID.randomUUID()
            val generating = CompletableDeferred<Unit>()
            var interrupt = true
            var probes = 0
            var counts = 0
            var generations = 0
            val sdk = MemoedFirebaseSdkPort.localTypedPlanPort(object : MemoedFirebaseSdkPort.TypedPlanDevice {
                override suspend fun count(request: TypedPlanInput, authorize: suspend () -> Unit): Int {
                    authorize()
                    counts++
                    return 120
                }

                override suspend fun generate(request: TypedPlanInput, authorize: suspend () -> Unit): TypedPlanResult {
                    authorize()
                    generations++
                    if (interrupt) {
                        generating.complete(Unit)
                        awaitCancellation()
                    }
                    val source = JSONObject().put("originalId", original.toString()).put("revision", 1)
                    val step = JSONObject().put("tool", "read_saved_source").put("sources", JSONArray().put(source))
                    return TypedPlanResult(1, 0, JSONObject().put("type", "plan").put("steps", JSONArray().put(step)))
                }
            }, localGuard = { true })

            fun application() = (Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication).apply {
                host = Questions.Host(online = { false }, localText = {
                    probes++
                    Questions.TextDevice("synthetic-nano", typedPlan = true) { effect, authorize ->
                        if (JSONObject(effect).getString("kind") == "measure_input") sdk.measure(effect, authorize)
                        else sdk.invoke(effect, authorizeDispatch = authorize)
                    }
                }, wrapJournal = { journal ->
                    object : MemoedJournal by journal {
                        override suspend fun recordOutcome(effect: String, event: String) {
                            // Drop the in-memory SDK return at the same durable boundary as a process kill.
                            if (interrupt && JSONObject(effect).getString("kind") == "invoke_sdk") {
                                throw CancellationException("SIMULATED_PROCESS_EXIT")
                            }
                            journal.recordOutcome(effect, event)
                        }
                    }
                }, completedSnapshot = { error("UNEXPECTED_CLOUD_SNAPSHOT") },
                    routeFor = { error("UNEXPECTED_CLOUD_ROUTE") })
            }

            val app = application()
            val active = try {
                assertEquals(original.toString(), app.useStore { saveNote(question, id = original) })
                val sending = async { app.askText(question, "ko") }
                try {
                    withTimeout(10_000) { generating.await() }
                    val restored = checkNotNull(app.useStore { questions.restore() })
                    assertEquals("in_flight", restored.status)
                    assertEquals(question, restored.inputText)
                    assertNull(restored.artifact)
                    assertTrue(sending.isActive)
                    restored
                } finally {
                    sending.cancelAndJoin()
                }
            } finally {
                app.useStore { close() }
            }

            fun savedRun() = ProtectedStore(context, AppServices.OWNER).use { store ->
                assertEquals(active.id, store.latestQuestion(active.generation))
                val journal = store.questionJournal(active.id, active.generation)
                checkNotNull(journal.load())
            }
            val before = JSONObject(savedRun())
            val beforeState = before.getJSONObject("state")
            val beforeLedger = beforeState.getJSONObject("ledger")
            assertEquals("in_flight", beforeState.getString("status"))
            assertEquals("invoke_sdk", beforeState.getJSONObject("pending").getString("kind"))
            assertEquals(1, beforeLedger.getInt("reserved"))
            assertEquals(0, beforeLedger.getInt("unknown"))

            val restarted = application()
            try {
                val restored = checkNotNull(restarted.useStore { questions.restore() })
                assertEquals("cancelled", restored.status)
                assertEquals(active.id, restored.id)
                assertEquals(active.inputText, restored.inputText)
                assertEquals(active.createdAtMs, restored.createdAtMs)
                assertEquals(active.generation, restored.generation)
                assertNull(restored.artifact)
                val afterCleanup = savedRun()
                val after = JSONObject(afterCleanup)
                val afterState = after.getJSONObject("state")
                val afterLedger = afterState.getJSONObject("ledger")
                assertEquals(beforeState.getJSONObject("spec").toString(), afterState.getJSONObject("spec").toString())
                assertEquals(before.getJSONObject("view").getInt("remainingAttempts"),
                    after.getJSONObject("view").getInt("remainingAttempts"))
                assertEquals(0, afterLedger.getInt("reserved"))
                assertEquals(1, afterLedger.getInt("unknown"))
                assertEquals(1, afterLedger.getInt("logicalCalls"))
                assertEquals(0, afterLedger.getInt("observedLocal"))
                assertEquals(0, afterLedger.getInt("observedCloud"))
                assertTrue(afterState.isNull("pending"))
                assertFalse(after.getJSONObject("view").getBoolean("cleanupRequired"))
                assertEquals(restored, restarted.useStore { questions.restore() })
                assertEquals(afterCleanup, savedRun())
                assertEquals(1, probes)
                assertEquals(1, counts)
                assertEquals(1, generations)

                interrupt = false
                val completed = restarted.askText(question, "ko")
                assertEquals("completed", completed.status)
                assertTrue(active.id != completed.id)
                val cached = checkNotNull(restarted.useStore { questions.restore() })
                assertEquals(completed.id, cached.id)
                assertEquals("completed", cached.status)
                assertEquals(completed.artifact, cached.artifact)
                reopenGroundedCitation(restarted, cached, original, question)
                assertEquals(2, probes)
                assertEquals(2, counts)
                assertEquals(2, generations)

                // Drive each terminal release through Core and the real journal, with past time for expiry.
                for ((status, claimed) in listOf("failed" to false, "invalidated" to false, "expired" to false,
                    "failed" to true, "expired" to true)) {
                    val id = UUID.randomUUID().toString()
                    val pastDeadline = status == "expired"
                    val started = System.currentTimeMillis() - if (pastDeadline) 60_000 else 1_000
                    val deadline = started + 45_000
                    val spec = JSONObject(beforeState.getJSONObject("spec").toString())
                        .put("runId", id).put("requestKey", id).put("inputRef", id)
                        .put("nowMs", started).put("deadlineMs", deadline).put("stopAtMs", started + 90_000)
                    spec.getJSONObject("lease").put("expiresAtMs", started + 90_000)
                    val scope = spec.getJSONObject("scope")
                    val authority = JSONObject(scope.toString()).apply {
                        remove("digest")
                        remove("sources")
                        put("scopeDigest", scope.getString("digest"))
                        put("ownerId", AppServices.OWNER)
                        put("leaseGeneration", active.generation)
                    }
                    fun core(operation: String, fields: JSONObject.() -> Unit): JSONObject {
                        val request = JSONObject().put("schemaVersion", 1).put("operation", operation).apply(fields)
                        val reply = JSONObject(MemoedCore.process(request.toString().encodeToByteArray()).decodeToString())
                        assertTrue("$status $operation: $reply", reply.getBoolean("ok"))
                        return reply.getJSONObject("result")
                    }
                    val releaseId = ProtectedStore(context, AppServices.OWNER).use { store ->
                        val journal = store.questionJournal(id, active.generation)
                        var snapshot = core("runtime_start") { put("spec", spec) }
                        assertTrue(journal.commit(0, snapshot.toString()))
                        fun advance(type: String, now: Long, eventFields: JSONObject.() -> Unit = {}) {
                            val state = snapshot.getJSONObject("state")
                            val effect = state.getJSONObject("pending")
                            val effectId = effect.getString("id")
                            val revision = state.getLong("revision")
                            val event = JSONObject().put("type", type).put("effectId", effectId).apply(eventFields)
                            assertTrue(journal.claim(effectId, revision))
                            journal.recordOutcome(effect.toString(), event.toString())
                            snapshot = core("runtime_advance") {
                                put("state", state).put("expectedRevision", revision).put("nowMs", now).put("event", event)
                                put("authority", authority.put("observedAtMs", now)
                                    .put("deleted", type == "sdk_failed" && status == "invalidated"))
                            }
                            assertTrue(journal.commit(revision, snapshot.toString()))
                        }
                        advance("authority_refreshed", started + 1)
                        val payload = snapshot.getJSONObject("effect").getJSONObject("request").getJSONObject("payload")
                        val measurement = JSONObject(beforeState.getJSONArray("inputMeasurements").getJSONObject(0).toString())
                            .put("payloadSha256", payload.getString("sha256"))
                            .put("startedAtMs", started + 1).put("finishedAtMs", started + 2)
                        advance("input_measured", started + 2) { put("measurements", JSONArray().put(measurement)) }
                        advance("reservation_committed", started + 3) { put("receiptId", "synthetic-local-reservation") }
                        advance("sdk_failed", if (pastDeadline) deadline else started + 4) {
                            put("error", "unknown").put("noDispatchVerified", true)
                        }
                        val view = snapshot.getJSONObject("view")
                        val state = snapshot.getJSONObject("state")
                        assertEquals(status, view.getString("status"))
                        assertTrue(view.getBoolean("cleanupRequired"))
                        val release = state.getJSONObject("pending")
                        assertEquals("release_reservation", release.getString("kind"))
                        release.getString("id").also {
                            if (claimed) assertTrue(journal.claim(it, state.getLong("revision")))
                        }
                    }
                    val terminal = checkNotNull(restarted.useStore { questions.restore() })
                    assertEquals(id, terminal.id)
                    assertEquals(status, terminal.status)
                    assertNull(terminal.artifact)
                    ProtectedStore(context, AppServices.OWNER).use { store ->
                        val journal = store.questionJournal(id, active.generation)
                        val snapshot = JSONObject(checkNotNull(journal.load()))
                        val state = snapshot.getJSONObject("state")
                        val strandedBeforeDeadline = claimed && !pastDeadline
                        assertEquals(strandedBeforeDeadline, snapshot.getJSONObject("view").getBoolean("cleanupRequired"))
                        assertEquals(deadline, state.getJSONObject("spec").getLong("deadlineMs"))
                        if (strandedBeforeDeadline) assertEquals(releaseId, state.getJSONObject("pending").getString("id"))
                        else assertTrue(state.isNull("pending"))
                        val outcome = journal.loadOutcome(releaseId, "release_reservation")
                        if (claimed) assertNull(outcome)
                        else assertEquals("cleanup_finished", JSONObject(checkNotNull(outcome)).getString("type"))
                    }
                }
                assertEquals(2, probes)
                assertEquals(2, counts)
                assertEquals(2, generations)
            } finally {
                restarted.useStore { close() }
            }
        }
    }

    fun testOptInOfflineRealTypedDevicePlan() = runBlocking {
        if (!(instrumentation as NavigationTestRunner).fold8TypedPlanReal) return@runBlocking
        // AICore refuses background use ([ErrorCode 30] Background usage is blocked), so the app stays in the foreground.
        val activity = instrumentation.startActivitySync(
            Intent(instrumentation.targetContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        instrumentation.waitForIdleSync()
        try {
            withStoreFixture { context ->
                assertEquals(android.content.pm.PackageManager.PERMISSION_DENIED,
                    context.packageManager.checkPermission(android.Manifest.permission.INTERNET, context.packageName))
                assertTrue(MemoedFirebaseSdkPort.hasDefaultApp())
                val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
                try {
                    val input = "저장한 바닷가 기록이 있나요?"
                    val id = UUID.randomUUID()
                    assertEquals(id.toString(), app.useStore { saveNote(input, id = id) })
                    val saved = app.askText(input, "ko")
                    val reopened = if (saved.status == "completed") reopenGroundedCitation(app, saved, id, input) else null
                    ProtectedStore(context, AppServices.OWNER).use { store ->
                        val journal = store.questionJournal(saved.id, saved.generation)
                        val state = JSONObject(checkNotNull(journal.load())).getJSONObject("state")
                        Log.i("MemoedTypedPlan", "journal status=${state.optString("status")} reason=${state.opt("reason")} " +
                            "inferenceError=${state.opt("inferenceError")}")
                        probeTypedPlan(journal, state)
                        val ledger = state.getJSONObject("ledger")
                        val measurements = state.getJSONArray("inputMeasurements")
                        val traces = state.getJSONArray("traces")
                        val trace = traces.optJSONObject(0)
                        val receipt = trace?.optJSONObject("typedPlanReceiptV1")
                        Log.i("MemoedTypedPlan", "status=${saved.status} artifact=${saved.artifact != null} " +
                            "invoke=${ledger.getInt("logicalCalls")} cloudInvoke=${ledger.getInt("observedCloud")} " +
                            "cloudMeasure=${(0 until measurements.length()).count { measurements.getJSONObject(it).getString("method") == "firebase_cloud_count_tokens" }} " +
                            "provenance=${trace?.optString("provenance")} sdkFinish=${receipt?.opt("sdkFinish")}")
                        assertEquals("completed", saved.status)
                        assertNotNull(saved.artifact)
                        assertEquals(1, ledger.getInt("logicalCalls"))
                        assertEquals(0, ledger.getInt("observedCloud"))
                        assertEquals(1, measurements.length())
                        assertEquals("ml_kit_android_typed_plan_count_tokens_v1", measurements.getJSONObject(0).getString("method"))
                        assertEquals(1, traces.length())
                        assertEquals("on_device", checkNotNull(trace).getString("provenance"))
                        assertEquals(1, trace.getInt("observedLocal"))
                        assertTrue(trace.getJSONObject("observation").isNull("rawSha256"))
                        assertEquals(0, checkNotNull(receipt).getInt("sdkFinish"))
                        assertEquals(1, receipt.getInt("candidateCount"))
                        assertEquals(64, receipt.getString("typedObjectSha256").length)
                        checkGroundedOriginalBytes(store, saved, checkNotNull(reopened), input)
                    }
                } finally {
                    app.useStore { close() }
                }
            }
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

    /**
     * Opt-in (`-e firebaseOnDeviceProbe true`) probe on an owned phone. It asks Firebase AI Logic for the on-device model
     * status in the configuration the app uses for typed plans (`ONLY_ON_DEVICE`) and asks one synthetic text question
     * in an isolated Store without Cloud AI consent. With a ready model the question is answered on the device
     * (provenance `on_device`); without one it is saved for later analysis. Either way nothing reaches the cloud.
     * Without a configured default Firebase app the probe uses synthetic options: the status check is local.
     */
    @OptIn(PublicPreviewAPI::class)
    fun testOptInFirebaseOnDeviceStatus() = runBlocking {
        if (!(instrumentation as NavigationTestRunner).firebaseOnDeviceProbe) return@runBlocking
        val target = instrumentation.targetContext
        val configured = MemoedFirebaseSdkPort.hasDefaultApp()
        if (!configured) {
            FirebaseApp.initializeApp(target, FirebaseOptions.Builder().setProjectId("demo-memoed-hy-probe")
                .setApplicationId("1:000000000000:android:0000000000000000").setApiKey("synthetic-probe").build())
        }
        val local = FirebaseAI.getInstance(FirebaseApp.getInstance(), GenerativeBackend.googleAI()).generativeModel(
            modelName = "gemini-3.5-flash-lite",
            onDeviceConfig = MemoedFirebaseSdkPort.onDeviceConfiguration(InferenceMode.ONLY_ON_DEVICE),
        ).onDeviceExtension
        val status = local?.checkStatus()
        val modelName = if (status == OnDeviceModelStatus.AVAILABLE) local.getModelName() else null
        Log.i("MemoedFirebaseOnDevice", "device=${android.os.Build.MODEL} api=${android.os.Build.VERSION.SDK_INT} " +
            "firebaseConfigured=$configured extension=${local != null} status=$status modelName=$modelName")
        val ready = firebaseTextDevice() != null
        assertEquals(status == OnDeviceModelStatus.AVAILABLE, ready)
        // Firebase On-Device structured output looks up `<class>_MlKitCompanion` and the schema provider that the
        // Firebase KSP processor registers for the runtime's ServiceLoader. Check that wiring in this APK.
        val providerType = Class.forName("com.google.mlkit.genai.schema.guided.GenerableProvider")
        val targets = java.util.ServiceLoader.load(providerType, providerType.classLoader).map { provider ->
            (provider.javaClass.getMethod("getTargetClass").invoke(provider) as kotlin.reflect.KClass<*>).java.name
        }.toSet()
        Log.i("MemoedFirebaseOnDevice", "schemaProviders=${targets.sorted()}")
        assertTrue(Class.forName(TypedQuestionPlan::class.java.name + "_MlKitCompanion").name in targets)
        // AICore refuses background use, so the app stays in the foreground while the question runs.
        val activity = instrumentation.startActivitySync(
            Intent(target, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        instrumentation.waitForIdleSync()
        try {
            withStoreFixture { context ->
                val app = Instrumentation.newApplication(MemoedApplication::class.java, context) as MemoedApplication
                try {
                    val input = "저장한 바닷가 기록이 있나요?"
                    val id = UUID.randomUUID()
                    assertEquals(id.toString(), app.useStore { saveNote(input, id = id) })
                    val saved = app.askText(input, "ko")
                    ProtectedStore(context, AppServices.OWNER).use { store ->
                        val state = JSONObject(checkNotNull(store.questionJournal(saved.id, saved.generation).load()))
                            .getJSONObject("state")
                        val ledger = state.getJSONObject("ledger")
                        val measurements = state.optJSONArray("inputMeasurements") ?: JSONArray()
                        val trace = state.optJSONArray("traces")?.optJSONObject(0)
                        Log.i("MemoedFirebaseOnDevice", "question status=${saved.status} reason=${state.opt("reason")} " +
                            "cloudAi=${saved.cloudAi} invoke=${ledger.getInt("logicalCalls")} " +
                            "observedCloud=${ledger.getInt("observedCloud")} measurements=${measurements.length()} " +
                            "provenance=${trace?.optString("provenance")} " +
                            "sdkFinish=${trace?.optJSONObject("typedPlanReceiptV1")?.opt("sdkFinish")}")
                        assertFalse(saved.cloudAi)
                        assertEquals("No cloud call", 0, ledger.getInt("observedCloud"))
                        if (ready) {
                            assertEquals("completed", saved.status)
                            assertEquals("on_device", checkNotNull(trace).getString("provenance"))
                            assertEquals(1, trace.getInt("observedLocal"))
                        } else {
                            assertEquals("deferred", saved.status)
                            assertEquals(0, ledger.getInt("logicalCalls"))
                            assertEquals(0, measurements.length())
                        }
                    }
                } finally {
                    app.useStore { close() }
                }
            }
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }

    private fun typedDevicePlan(body: String?, finish: Int?, candidateCount: Int, status: String, overLimit: Boolean = false,
        expectVerdict: String? = null, noSource: Boolean = false, tool: String? = null, mutation: String? = null,
        publishedMutation: String? = null, correctAtFinalSave: Boolean = false,
        question: String = "합성 질문 기록이 있나요?", originalBody: String = question, locale: String = "ko") = runBlocking {
        withStoreFixture { context ->
            val app = Instrumentation.newApplication(SyntheticQuestionsApplication::class.java, context)
                as SyntheticQuestionsApplication
            val originalId = UUID.randomUUID()
            val typedObject = if (tool != null) {
                JSONObject("""{"type":"plan","steps":[{"tool":"$tool","sources":[{"originalId":"$originalId","revision":1}]}]}""")
            } else body?.let(::JSONObject)
            var measured: TypedPlanInput? = null
            var plannedCount = 120
            var measurementPayload: String? = null
            var invocationPayload: String? = null
            var invokes = 0
            var cloudMeasure = 0
            var cloudInvoke = 0
            var cloudRoute = 0
            var typedReceipt: JSONObject? = null
            var finalSaveRejections = 0
            val synthetic = object : MemoedFirebaseSdkPort.TypedPlanDevice {
                override suspend fun count(request: TypedPlanInput, authorize: suspend () -> Unit): Int {
                    authorize()
                    assertNull(measured)
                    measured = request
                    return plannedCount
                }

                override suspend fun generate(request: TypedPlanInput, authorize: suspend () -> Unit): TypedPlanResult {
                    authorize()
                    assertEquals(measured, request)
                    val counted = firebasePlanRequest(checkNotNull(measured))
                    val generated = firebasePlanRequest(request)
                    assertEquals(counted.prompt, generated.prompt)
                    assertEquals(counted.maxOutputTokens, generated.maxOutputTokens)
                    assertEquals(counted.candidateCount, generated.candidateCount)
                    assertEquals(1, generated.candidateCount)
                    assertEquals("ONLY_ON_DEVICE", counted.mode)
                    assertEquals("ONLY_ON_DEVICE", generated.mode)
                    assertEquals(TypedQuestionPlan::class, generated.schema.clazz)
                    assertEquals(counted.schema.clazz, generated.schema.clazz)
                    invokes++
                    when (mutation) {
                        "correct" -> app.useStore { correct(search(question).cards.single(), "합성 정정") }
                        "withdraw" -> ProtectedStore(context, AppServices.OWNER).use { store ->
                            store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":1,
                                "confirmed":true,"tombstones":[{"sourceId":"$originalId","sourceEpoch":2,"rowRevision":2}]}""")
                            assertNotNull(store.tombstone(originalId.toString()))
                        }
                    }
                    return TypedPlanResult(candidateCount, finish, typedObject)
                }
            }
            val port = MemoedFirebaseSdkPort.localTypedPlanPort(synthetic, localGuard = { true })
            app.host = Questions.Host(online = { true }, wrapJournal = { journal ->
                if (!correctAtFinalSave) journal else object : MemoedJournal by journal {
                    override suspend fun commit(expectedRevision: Long, result: String): Boolean {
                        val view = JSONObject(result).getJSONObject("view")
                        if (view.optJSONObject("artifact") == null) return journal.commit(expectedRevision, result)
                        assertEquals("completed", view.getString("status"))
                        val runId = view.getString("runId")
                        app.useStore { correct(search(question).cards.single(), "합성 최종 저장 경합 정정") }
                        try {
                            return journal.commit(expectedRevision, result)
                        } catch (failure: StoreException) {
                            assertEquals("STALE_QUESTION_SOURCES", failure.code)
                            val durable = JSONObject(checkNotNull(journal.load(runId)))
                            assertEquals(expectedRevision, durable.getJSONObject("state").getLong("revision"))
                            assertNull(durable.getJSONObject("view").optJSONObject("artifact"))
                            finalSaveRejections++
                            throw failure
                        }
                    }
                }
            }, localText = {
                Questions.TextDevice("synthetic-nano", typedPlan = true) { effect, authorize ->
                    val command = JSONObject(effect)
                    val request = command.getJSONObject("request")
                    val payload = request.getJSONObject("payload")
                    assertEquals("plan", request.getString("task"))
                    assertTrue(payload.getJSONObject("content").getString("promptVersion").endsWith(":mlkit-typed-schema-in-prompt@1"))
                    val measure = command.getString("kind") == "measure_input"
                    if (request.getString("mode") != "only_on_device") {
                        if (measure) cloudMeasure++ else cloudInvoke++
                        error("UNEXPECTED_CLOUD_ROUTE")
                    }
                    if (measure) {
                        measurementPayload = payload.getString("sha256")
                        if (overLimit) plannedCount = request.getJSONObject("envelope").getInt("inputTokenUpperBound") + 1
                        port.measure(effect, authorize)
                    } else {
                        invocationPayload = payload.getString("sha256")
                        port.invoke(effect, authorizeDispatch = authorize).also { event ->
                            assertFalse(JSONObject(event).has("rawOutput"))
                            typedReceipt = JSONObject(inferenceReceipt(effect, event, AppServices.OWNER, "only_on_device"))
                        }
                    }
                }
            }) {
                cloudRoute++
                error("UNEXPECTED_CLOUD_AUTHORITY")
            }
            val saved = try {
                if (!noSource) assertEquals(originalId.toString(), app.useStore { saveNote(originalBody, id = originalId) })
                if (question != originalBody) assertTrue(app.useStore { search(question).cards.isEmpty() })
                val saved = app.askText(question, locale)
                assertEquals(question, saved.inputText)
                if (question != originalBody) {
                    val restored = checkNotNull(app.useStore { questions.restore() })
                    assertEquals(saved.id, restored.id)
                    assertEquals(question, restored.inputText)
                    reopenGroundedCitation(app, restored, originalId, originalBody)
                }
                assertEquals(status, saved.status)
                assertEquals(status == "completed", saved.artifact != null)
                if (!noSource) assertNotNull(measurementPayload)
                assertEquals(0, cloudRoute)
                assertEquals(0, cloudMeasure)
                assertEquals(0, cloudInvoke)
                assertEquals(if (correctAtFinalSave) 1 else 0, finalSaveRejections)
                val reopened = if (status == "completed" && tool != null)
                    reopenGroundedCitation(app, saved, originalId, originalBody) else null
                ProtectedStore(context, AppServices.OWNER).use { store ->
                    val journal = store.questionJournal(saved.id, saved.generation)
                    val state = JSONObject(checkNotNull(journal.load())).getJSONObject("state")
                    val verdict = probeTypedPlan(journal, state)
                    if (expectVerdict != null) assertEquals(expectVerdict, verdict)
                    val scope = state.getJSONObject("spec").getJSONObject("scope")
                    assertEquals(if (noSource) 0 else 1, scope.getJSONArray("sources").length())
                    val ledger = state.getJSONObject("ledger")
                    assertEquals(0, ledger.getInt("observedCloud"))
                    val measurements = state.getJSONArray("inputMeasurements")
                    assertEquals(if (noSource) 0 else 1, measurements.length())
                    if (!noSource) assertEquals("ml_kit_android_typed_plan_count_tokens_v1",
                        measurements.getJSONObject(0).getString("method"))
                    if (status == "completed" && tool != null) {
                        checkGroundedOriginalBytes(store, saved, checkNotNull(reopened), originalBody)
                        assertEquals(tool, JSONObject(saved.artifact!!).getJSONArray("readResults")
                            .getJSONObject(0).getJSONObject("command").getString("tool"))
                    } else {
                        assertTrue(saved.localOriginals.isEmpty())
                    }
                    if (status == "completed" && tool == null) {
                        val answer = JSONObject(saved.artifact!!).getJSONObject("answer")
                        assertEquals("insufficient_evidence", answer.getString("status"))
                        assertEquals(0, answer.getJSONArray("sources").length())
                        assertEquals("deterministic_template", answer.getString("origin"))
                    }
                    if (noSource) {
                        assertEquals(0, invokes)
                        assertEquals(0, state.getJSONArray("traces").length())
                        assertEquals(0, ledger.getInt("logicalCalls"))
                        assertNull(measurementPayload)
                        assertNull(invocationPayload)
                        Log.i("MemoedTypedPlan", "status=completed answer=insufficient_evidence invoke=0 cloudMeasure=0 cloudInvoke=0")
                        return@use
                    }
                    if (mutation != null) {
                        assertEquals(1, invokes)
                        assertEquals(1, ledger.getInt("logicalCalls"))
                        assertEquals("stale_revision", state.getJSONObject("inferenceError").getString("class"))
                        assertEquals(0, state.getJSONObject("artifact").getJSONArray("readResults").length())
                    }
                    if (correctAtFinalSave) {
                        assertEquals("stale_revision", state.getJSONObject("inferenceError").getString("class"))
                        assertEquals(1, state.getJSONObject("artifact").getJSONArray("readResults").length())
                        assertNull(JSONObject(checkNotNull(journal.load())).getJSONObject("view").optJSONObject("artifact"))
                        Log.i("MemoedTypedPlan", "finalSaveRejected=STALE_QUESTION_SOURCES status=${saved.status} artifact=${saved.artifact != null}")
                    }
                    val traces = state.getJSONArray("traces")
                    if (overLimit) {
                        assertEquals("input_token_limit_exceeded", state.getString("reason"))
                        assertNull(invocationPayload)
                        assertEquals(0, invokes)
                        assertEquals(0, traces.length())
                        assertEquals(0, state.getJSONObject("ledger").getInt("logicalCalls"))
                        val receipt = state.getJSONArray("inputMeasurements").getJSONObject(0)
                        assertEquals(plannedCount, receipt.getInt("totalTokens"))
                        assertEquals("ml_kit_android_typed_plan_count_tokens_v1", receipt.getString("method"))
                        Log.i("MemoedTypedPlan", "status=$status reason=input_token_limit_exceeded typedCount=$plannedCount invoke=0 cloudMeasure=0 cloudInvoke=0")
                        return@use
                    }
                    assertEquals(measurementPayload, invocationPayload)
                    assertEquals(1, invokes)
                    assertEquals(1, traces.length())
                    val trace = traces.getJSONObject(0)
                    assertEquals("on_device", trace.getString("provenance"))
                    assertEquals(1, trace.getInt("observedLocal"))
                    assertEquals(0, trace.getInt("observedCloud"))
                    assertTrue(trace.getJSONObject("observation").isNull("rawSha256"))
                    val receipt = trace.getJSONObject("typedPlanReceiptV1")
                    assertEquals(candidateCount, receipt.getInt("candidateCount"))
                    if (finish != null) assertEquals(finish, receipt.getInt("sdkFinish")) else assertTrue(receipt.isNull("sdkFinish"))
                    if (typedObject != null) assertEquals(64, receipt.getString("typedObjectSha256").length)
                    else assertTrue(receipt.isNull("typedObjectSha256"))
                    val detached = checkNotNull(typedReceipt)
                    assertTrue(detached.getJSONObject("observation").isNull("rawSha256"))
                    val exported = detached.getJSONObject("typedPlanReceiptV1")
                    for (key in listOf("sdkFinish", "typedObjectSha256", "candidateCount")) {
                        assertEquals(receipt.get(key), exported.get(key))
                    }
                }
                if (!overLimit && !noSource) Log.i("MemoedTypedPlan", "status=$status artifact=${saved.artifact != null} invoke=$invokes cloudMeasure=$cloudMeasure cloudInvoke=$cloudInvoke sdkFinish=$finish")
                saved
            } finally {
                app.useStore { close() }
            }
            if (publishedMutation != null) {
                checkPublishedQuestionLifecycle(context, saved, originalBody, publishedMutation)
                assertEquals(1, invokes)
                assertEquals(0, cloudMeasure)
                assertEquals(0, cloudInvoke)
            }
        }
    }

    private suspend fun checkPublishedQuestionLifecycle(context: Context, saved: Questions.Result, body: String,
        mutation: String) {
        AppServices.open(context).use { services ->
            val restored = checkNotNull(services.questions.restore())
            assertEquals(saved.id, restored.id)
            assertEquals(saved.artifact, restored.artifact)
            val original = restored.localOriginals.single().evidence
            val published = saved.localOriginals.single().evidence
            assertEquals(published.sourceId, original.sourceId)
            assertEquals(published.version.toString(), original.version.toString())
            val quote = services.openOriginalText(original)
            assertTrue(quote.isNotBlank() && body.contains(quote))
            val record = checkNotNull(services.currentRecord(original.sourceId))
            assertEquals(original.version.getLong("rowRevision"), JSONObject(record.version).getLong("rowRevision"))
            assertTrue(services.openOriginalText(record).encodeToByteArray().contentEquals(body.encodeToByteArray()))

            val originalBlob = if (mutation == "missing") {
                checkNotNull(File(context.filesDir, "MemoedStore/Media").listFiles { file ->
                    file.isFile && file.extension == "blob"
                }).single()
            } else null
            val otherBody = "Unrelated synthetic record"
            val other = services.saveNote(otherBody)
            services.correct(services.search(otherBody).cards.single(), "Unrelated correction")
            val revision = original.version.getLong("rowRevision")
            lateinit var view: CaptureTabView
            instrumentation.runOnMainSync {
                view = questionLifecycleView(context).apply {
                    showSavedQuestion(restored)
                    val status = findViewById<TextView>(R.id.question_status)
                    assertTrue(status.text.toString().contains(body))
                    assertNotNull(findViewById<View>(R.id.question_open_original))
                    invalidateQuestionOriginal(other, 1)
                    invalidateOriginalSource(original.sourceId, revision - 1)
                    assertSame(status, findViewById<TextView>(R.id.question_status))
                    assertNotNull(findViewById<View>(R.id.question_open_original))
                    val hidden = checkNotNull(withholdScopedQuestion())
                    assertNull(findViewById<View>(R.id.question_open_original))
                    showRevalidatedQuestion(hidden, restored)
                    assertNotNull(findViewById<View>(R.id.question_open_original))
                }
            }

            if (originalBlob != null) {
                checkUnverifiedQuestionOriginal(context, services, view, original, originalBlob)
                return
            }
            if (mutation == "correct") {
                services.correct(original, "합성 원본 정정")
                assertEquals(revision + 1, JSONObject(checkNotNull(services.currentRecord(original.sourceId)).version)
                    .getLong("rowRevision"))
            } else {
                withdrawPublishedOriginal(context, original.sourceId)
                assertNull(services.currentRecord(original.sourceId))
            }
            val hidden = if (mutation == "withdraw") {
                lateinit var withheldView: Questions.Result
                instrumentation.runOnMainSync { withheldView = checkNotNull(view.withholdScopedQuestion()) }
                withheldView
            } else null
            val revalidated = if (hidden != null) services.questions.restore() else null
            instrumentation.runOnMainSync {
                view.apply {
                    if (mutation == "correct") invalidateQuestionOriginal(original.sourceId, revision)
                    else showRevalidatedQuestion(checkNotNull(hidden), revalidated)
                    assertNull(findViewById<View>(R.id.question_open_original))
                    assertNull(findViewById<View>(R.id.question_local_results))
                    assertEquals(context.getString(R.string.question_text_saved),
                        findViewById<TextView>(R.id.question_status).text.toString())
                }
            }
        }
        AppServices.open(context).use { services ->
            val withheld = checkNotNull(services.questions.restore())
            assertEquals(saved.id, withheld.id)
            assertEquals("invalidated", withheld.status)
            assertNull(withheld.artifact)
            assertTrue(withheld.localOriginals.isEmpty())
        }
        Log.i("MemoedTypedPlan", "restoredCompleted=true citations=1 originalBytesMatch=true unaffectedAnswerRetained=true " +
            "publishedMutation=$mutation visibleBeforeRefusal=true visibleAfterRefusal=false citationWithheld=true restoreWithheld=true")
    }

    private suspend fun checkUnverifiedQuestionOriginal(context: Context, services: AppServices, view: CaptureTabView,
        original: AppServices.Evidence, blob: File) {
        suspend fun assertWithheld(expectedCause: String?) {
            val failure = runCatching { services.openOriginalText(original) }.exceptionOrNull() as? StoreException
            assertEquals("ORIGINAL_INTEGRITY_FAILED", failure?.code)
            assertEquals(expectedCause, (failure?.cause as? StoreException)?.code)
            val revalidated = checkNotNull(services.questions.restore())
            assertNull(revalidated.artifact)
            instrumentation.runOnMainSync {
                view.invalidateOriginalSource(original.sourceId, original.version.getLong("rowRevision"))
                assertNull(view.findViewById<View>(R.id.question_open_original))
                assertEquals(context.getString(R.string.question_text_saved),
                    view.findViewById<TextView>(R.id.question_status).text.toString())
            }
            Log.i("MemoedTypedPlan", "originalVerification=${expectedCause ?: "missing"} artifactWithheld=true")
        }

        val heldBlob = File(blob.parentFile, "${blob.name}.held")
        check(blob.renameTo(heldBlob))
        try {
            assertWithheld(null)
        } finally {
            check(heldBlob.renameTo(blob))
        }

        val verified = checkNotNull(services.questions.restore())
        assertNotNull(verified.artifact)
        instrumentation.runOnMainSync { view.showSavedQuestion(verified) }
        val envelope = blob.readText()
        val field = "\"ciphertext\":\""
        val start = envelope.indexOf(field)
        check(start >= 0)
        val originalByte = start + field.length
        val modified = if (envelope[originalByte] == 'A') "B" else "A"
        try {
            blob.writeText(envelope.replaceRange(originalByte, originalByte + 1, modified))
            assertWithheld("PAYLOAD_AUTHENTICATION_FAILED")
        } finally {
            blob.writeText(envelope)
        }
    }

    private fun questionLifecycleView(context: Context) = CaptureTabView(context, MemoedPalette(context),
        onSettings = {}, onToggleRecording = {}, onCapturePhoto = {}, onCaptureVideo = {}, onPickLibrary = {},
        onOpenNoteComposer = {}, onOpenReadingComposer = {}, onSearch = {}, onAskTextQuestion = {},
        onToggleVoiceQuestion = {}, onStartVoiceHold = {}, onFinishVoiceHold = {}, onCancelVoiceQuestion = {},
        onOpenScopeSheet = {}, onClearScope = {}, onSeeAllMemories = {}, onOpenLatest = {}, onOpenSearchOriginal = {},
        onAddEvidenceToPlan = {}, onCorrectEvidence = {}, onOpenQuestionOriginal = {}, onOpenAppSettings = {},
        loadThumbnail = { _, _ -> }, loadQuestionAudio = { _, _ -> })

    private suspend fun withdrawPublishedOriginal(context: Context, id: String) = kotlinx.coroutines.coroutineScope {
        ProtectedStore(context, AppServices.OWNER).use { store ->
            val source = JSONObject(checkNotNull(store.source(id)))
            val runId = UUID.randomUUID().toString()
            val clock = SystemClock::elapsedRealtime
            val runtime = MemoedRuntime(core = { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
                ports = MemoedSourceStorePorts(store, id, store.generation(), source.getLong("sourceEpoch"), clock) {
                    error("No original acquisition expected")
                },
                journal = MemoedStoreJournal(store.journal(runId, id, store.generation())),
                scope = this, engine = MemoedEngine.SOURCE, clockDomain = "question-withdraw-test", clock = clock)
            val now = clock()
            val mutation = JSONObject().put("type", "revoke").put("source", source)
                .put("recordedAtMs", source.getLong("recordedAtMs"))
            runtime.start(JSONObject().put("runId", runId).put("clockDomain", "question-withdraw-test")
                .put("startedAtMs", now).put("stopAtMs", now + 120_000).put("mutation", mutation).toString())
            assertNotNull(runtime.run())
            assertEquals("access_revoked", JSONObject(checkNotNull(store.source(id))).getString("status"))
        }
    }

    private suspend fun reopenGroundedCitation(app: MemoedApplication, saved: Questions.Result, originalId: UUID,
        body: String): AppServices.Evidence {
        val answer = JSONObject(saved.artifact!!).getJSONObject("answer")
        assertEquals("grounded_evidence", answer.getString("status"))
        assertEquals("deterministic_template", answer.getString("origin"))
        assertFalse(answer.getBoolean("visited"))
        val refs = answer.getJSONArray("sources")
        assertEquals(1, refs.length())
        assertEquals(1, saved.localOriginals.size)
        val original = saved.localOriginals.single().evidence
        val version = JSONObject(original.card).getJSONObject("version")
        assertTrue(original.sourceId == originalId.toString() && original.sourceId == refs.getJSONObject(0).getString("originalId"))
        assertEquals(version.getLong("rowRevision"), refs.getJSONObject(0).getLong("revision"))
        val quote = app.useStore { openOriginalText(original) }
        assertTrue(quote.isNotBlank() && body.contains(quote))
        return original
    }

    private fun checkGroundedOriginalBytes(store: ProtectedStore, saved: Questions.Result,
        original: AppServices.Evidence, body: String) {
        val version = JSONObject(original.card).getJSONObject("version")
        assertTrue(store.openLocalTextOriginal(original.sourceId, saved.generation, version).contentEquals(body.encodeToByteArray()))
        Log.i("MemoedTypedPlan", "answer=grounded_evidence originalReopened=true originalBytesMatch=true")
    }

    private fun probeTypedPlan(journal: ProtectedStore.QuestionJournal, state: JSONObject): String {
        val traces = state.getJSONArray("traces")
        val plan = (0 until traces.length()).map { traces.getJSONObject(it) }.firstOrNull {
            it.optJSONObject("request")?.optString("task") == "plan" && it.has("typedPlanReceiptV1")
        }
        val id = plan?.getJSONObject("request")?.getString("effectId")
        val event = id?.let { journal.loadOutcome(it, "invoke_sdk") }?.let(::JSONObject)
        val output = event?.optJSONObject("typedObject")
        val steps = output?.optJSONArray("steps")
        val allowedTools = setOf("search_sources", "get_evidence", "get_related", "read_saved_source")
        val tools = mutableSetOf<String>()
        var references = 0L
        var invalidReferenceShape = false
        for (i in 0 until (steps?.length() ?: 0)) {
            val step = steps?.optJSONObject(i)
            val tool = step?.opt("tool")
            tools += if (tool is String && tool in allowedTools) tool else "other"
            val sources = step?.optJSONArray("sources")
            if (sources == null) invalidReferenceShape = true else references += sources.length()
        }
        val type = when {
            output == null || output.isNull("type") -> "missing"
            output.opt("type") == "plan" -> "plan"
            else -> "other"
        }
        val reason = state.optString("reason")
        val error = state.optJSONObject("inferenceError")?.optString("class")
        val verdict = when {
            state.optString("status") == "completed" -> "none/none"
            plan == null && reason == "input_token_limit_exceeded" -> "input/input_token_limit_exceeded"
            plan == null -> "unobserved/other"
            reason == "unverifiable_or_incomplete_inference" -> "receipt/unverifiable_or_incomplete_inference"
            state.optInt("stepIndex", -1) == 0 && reason == "invalid_task_output" &&
                error == "schema_violation" -> "shape/schema_violation"
            state.optInt("stepIndex", -1) == 0 && reason == "invalid_task_output" &&
                error == "grounding_violation" -> "source_scope/grounding_violation"
            state.optInt("stepIndex", -1) > 0 -> "decision/" + when (reason) {
                "host_effect_failed", "unscoped_tool_result", "content_snapshot_mismatch", "stale_tool_result",
                "authority_changed", "invalid_task_output" -> reason
                else -> "other"
            }
            else -> "unclassified/other"
        }
        Log.i("MemoedTypedVerdict", "object=${output != null} type=$type steps=${steps?.length() ?: -1} " +
            "tools=${tools.sorted().joinToString(",").ifEmpty { "none" }} " +
            "refCount=${if (steps == null || invalidReferenceShape) -1 else references} " +
            "judge=${verdict.substringBefore('/')} code=${verdict.substringAfter('/')}")
        return verdict
    }

    class SyntheticQuestionsApplication : MemoedApplication({ (it as SyntheticQuestionsApplication).host }) {
        internal lateinit var host: Questions.Host
    }

    private fun syntheticQuestionConfiguration() = JSONObject("""{
        "host":{"platform":"android","surface":"firebase_android","sdkVersion":"18.2.0+ondevice16.0.0-beta08",
            "localApi":false,"localReady":false,"secureContext":true,"userActivation":false,
            "noCloudGuardVerified":false,"cloudApi":true,"appCheckReady":true},
        "mode":"only_in_cloud","localAllowed":false,"transportId":"android-question-fixture",
        "modelProfile":{"id":"android-fixture","cloudModel":"gemini-3.5-flash-lite","localModel":null,
            "configDigest":"fixture-config","evidenceId":"fixture-evidence","inputTokenLimit":4096,
            "outputTokenLimit":1024,"modalities":["text","audio"],"features":[],"thinkingLevel":"MINIMAL",
            "languages":["en","ko"]},
        "bounds":[{"mode":"only_in_cloud","maximum":1,"cloudMaximum":1,"evidenceId":"fixture-evidence",
            "configDigest":"fixture-config"}]}""")

    private fun AppServices.readSmallMedia(item: AppServices.SavedMedia): ByteArray = openMedia(item).use { reader ->
        ByteArray(reader.size).also { assertEquals(it.size, reader.readAt(0, it, 0, it.size)) }
    }

    private data class InterruptedCapture(val runId: String, val sourceId: String, val generation: Long, val handle: String)

    private suspend fun CoroutineScope.stageCapture(
        context: Context, body: String, sourceCommitted: Boolean, photo: ByteArray? = null, expired: Boolean = false,
        reference: Boolean = false,
    ): InterruptedCapture {
        val sourceId = UUID.randomUUID().toString()
        val runId = UUID.randomUUID().toString()
        val handle = UUID.randomUUID().toString()
        val bytes = photo ?: body.encodeToByteArray()
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
        val time = System.currentTimeMillis()
        val source = JSONObject("""
            {
              "schemaVersion":1, "id":"$sourceId", "ownerId":"device-local", "kind":"note",
              "origin":"own_capture", "isSample":false, "status":"active", "uploadStatus":"pending",
              "rowRevision":1, "contentRevision":1, "sourceEpoch":1,
              "original":{"sha256":"$digest","bytes":${bytes.size},"availability":"local","handle":"$handle"},
              "content":{"schemaVersion":1,"contentRevision":1,"purpose":"own_record","originalSha256":"$digest",
                         "body":"$body","method":"original_text","methodVersion":"utf8-v1",
                         "anchor":{"kind":"text","startByte":0,"endByte":${bytes.size}}},
              "correction":null,"sourceDeclaredAt":null,"firstObservedAtMs":$time,"recordedAtMs":$time
            }
        """.trimIndent())
        if (photo != null) source.put("kind", "photo").put("origin", "unknown_import").put("content", JSONObject.NULL)
        if (reference) {
            source.put("kind", "web").put("origin", "unknown_import")
            source.getJSONObject("content").put("purpose", "reference")
        }
        val clock: () -> Long = if (expired) ({ 1L }) else SystemClock::elapsedRealtime
        val domain = "android-boot-elapsed-v1"
        return ProtectedStore(context, AppServices.OWNER).use { store ->
            store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
            val generation = store.generation()
            val runtime = MemoedRuntime(
                core = { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
                ports = MemoedSourceStorePorts(store, sourceId, generation, 1, clock) { requested ->
                    bytes.takeIf { requested == handle }
                },
                journal = MemoedStoreJournal(store.journal(runId, sourceId, generation)),
                scope = this, engine = MemoedEngine.SOURCE, clockDomain = domain, clock = clock,
            )
            val start = clock()
            val stop = if (expired) start + 1 else start + 120_000
            runtime.start("""{"runId":"$runId","clockDomain":"$domain","startedAtMs":$start,"stopAtMs":$stop,"mutation":{"type":"ingest","source":$source}}""")
            assertTrue(runtime.step())
            if (photo == null) assertEquals(body, store.stagedOriginal(handle)?.decodeToString())
            else assertTrue(bytes.contentEquals(checkNotNull(store.stagedOriginal(handle))))
            assertNull(store.source(sourceId))
            if (sourceCommitted) {
                assertTrue(runtime.step())
                assertNotNull(store.source(sourceId))
                assertFalse(store.hasCurrentLocalProjection(sourceId, generation))
            }
            InterruptedCapture(runId, sourceId, generation, handle)
        }
    }

    private suspend fun withStoreFixture(restartSession: String? = null, test: suspend (Context) -> Unit) {
        val app = instrumentation.targetContext
        val path = File(app.filesDir, "test-store-" + (restartSession ?: UUID.randomUUID().toString()))
        val context = object : ContextWrapper(app) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir() = File(path, "files")
            override fun getNoBackupFilesDir() = File(path, "no-backup")
        }
        try {
            test(context)
        } finally {
            val database = File(context.filesDir, "MemoedStore/main.sqlite")
            if (database.isFile) {
                val storeId = SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                    db.rawQuery("SELECT v FROM meta WHERE k='storeID'", null).use { cursor ->
                        if (cursor.moveToFirst()) UUID.fromString(cursor.getString(0)).toString() else null
                    }
                }
                if (storeId != null) {
                    val owner = MessageDigest.getInstance("SHA-256").digest(AppServices.OWNER.encodeToByteArray()).toHexString()
                    KeyStore.getInstance("AndroidKeyStore").apply {
                        load(null)
                        deleteEntry("co.twoweeks.memoed.store.$storeId.$owner.v1")
                    }
                }
            }
            check(path.deleteRecursively()) { "Test Store cleanup failed" }
        }
    }

    fun testNativeReferenceSearchPreparationAndCorrection() {
        val context = instrumentation.targetContext
        val launch = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        val activity = instrumentation.startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            val runner = instrumentation as NavigationTestRunner
            val config = activity.resources.configuration
            runner.expectedLanguage?.let { assertEquals(it, config.locales[0].language) }
            runner.fontScale?.let { assertEquals(it, config.fontScale, 0.01f) }

            fun find(name: String): View? =
                activity.findViewById(activity.resources.getIdentifier(name, "id", context.packageName))

            fun view(name: String): View = checkNotNull(find(name)) { "Missing product control: $name" }

            fun <T : View> findInAllWindows(id: Int): T? =
                android.view.inspector.WindowInspector.getGlobalWindowViews().asReversed()
                    .firstNotNullOfOrNull { it.findViewById<T>(id) }

            fun collectTexts(v: View): List<String> = buildList {
                if (v is TextView) add(v.text.toString())
                if (v is ViewGroup) {
                    for (i in 0 until v.childCount) addAll(collectTexts(v.getChildAt(i)))
                }
            }

            fun await(description: String, check: () -> Boolean) {
                val end = SystemClock.uptimeMillis() + 10_000
                do {
                    var satisfied = false
                    instrumentation.runOnMainSync { satisfied = check() }
                    if (satisfied) return
                    SystemClock.sleep(25)
                } while (SystemClock.uptimeMillis() < end)
                fail("Timed out waiting for $description")
            }

            fun awaitText(name: String, expected: String) =
                await(name) { (find(name) as? TextView)?.text?.contains(expected) == true }

            fun click(name: String) {
                val control = view(name)
                instrumentation.runOnMainSync { assertTrue(control.performClick()) }
            }

            // Capture tab opens first; save a reference reading via the Reading composer sheet
            val token = "memoed" + UUID.randomUUID().toString().take(8)
            val body = "합성 원본 🏖️ $token"
            await("reading composer ready") { view("open_reading_composer").isEnabled }
            click("open_reading_composer")
            await("reading composer sheet") { findInAllWindows<EditText>(R.id.note_input) != null }
            instrumentation.runOnMainSync {
                checkNotNull(findInAllWindows<EditText>(R.id.note_input)).setText(body)
                assertTrue(checkNotNull(findInAllWindows<View>(R.id.save_note)).performClick())
            }
            awaitText("memory_status", activity.getString(R.string.reading_saved))

            // Search for the saved reading and open its untouched original
            instrumentation.runOnMainSync {
                val q = view("memory_query") as EditText
                q.requestFocus()
                q.setText(token)
            }
            await("search enabled") { view("search_memories").isEnabled }
            click("search_memories")
            awaitText("memory_result", token)
            click("open_original")
            awaitText("feed_text_original", token)
            click("feed_close_original")

            // Prepare the reference into loose prepared items, verify it shows in Preparation tab
            runBlocking {
                (activity.application as MemoedApplication).useStore {
                    prepare(search(token).cards.single())
                }
            }
            // Also verify UI refresh by switching tabs after preparing
            click("preparation_tab")
            // Trigger refresh by re-entering or checking store-backed preparation view via Capture -> prepare_memory
            click("capture_tab")
            click("prepare_memory")
            await("add to plan sheet visible") {
                android.view.inspector.WindowInspector.getGlobalWindowViews().any { win ->
                    collectTexts(win).any { it == activity.getString(R.string.add_to_loose_prepared) }
                }
            }
            instrumentation.runOnMainSync {
                val looseBtn = android.view.inspector.WindowInspector.getGlobalWindowViews().asReversed()
                    .firstNotNullOf { win ->
                        fun findLoose(v: View): View? {
                            if (v is TextView && v.text.toString() == activity.getString(R.string.add_to_loose_prepared)) {
                                return v.parent as? View ?: v
                            }
                            if (v is ViewGroup) {
                                for (i in 0 until v.childCount) findLoose(v.getChildAt(i))?.let { return it }
                            }
                            return null
                        }
                        findLoose(win)
                    }
                assertTrue(looseBtn.performClick())
            }
            awaitText("memory_status", activity.getString(R.string.prepared_saved))

            fun preparationContains(search: String): Boolean {
                val list = find("preparation_list") as? ViewGroup ?: return false
                return list.isShown && collectTexts(list).any { it.contains(search) }
            }

            click("preparation_tab")
            await("the selected preparation") { preparationContains(token) }

            // Return to Capture, search & correct -> invalidates dependent loose preparation & indexes revised text
            click("capture_tab")
            instrumentation.runOnMainSync {
                val q = view("memory_query") as EditText
                q.requestFocus()
                q.setText(token)
            }
            await("search enabled before correction") { view("search_memories").isEnabled }
            click("search_memories")
            await("correct button visible") { find("correct_memory")?.isEnabled == true }
            click("correct_memory")
            await("correction sheet visible") { findInAllWindows<EditText>(R.id.correction_input) != null }
            val revised = "revised" + UUID.randomUUID().toString().take(8)
            instrumentation.runOnMainSync {
                checkNotNull(findInAllWindows<EditText>(R.id.correction_input)).setText("합성 정정 $revised")
                assertTrue(checkNotNull(findInAllWindows<View>(R.id.save_correction)).performClick())
            }
            awaitText("memory_status", activity.getString(R.string.correction_saved))

            click("preparation_tab")
            await("dependent preparation removed") { !preparationContains(token) }

            click("capture_tab")
            instrumentation.runOnMainSync {
                val q = view("memory_query") as EditText
                q.requestFocus()
                q.setText(revised)
            }
            await("search enabled for revised") { view("search_memories").isEnabled }
            click("search_memories")
            awaitText("memory_result", revised)
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}

/** The scope a question authority returns for a route: it names exactly the originals the request bound. */
private fun boundQuestionScope(request: Questions.RouteRequest, epoch: Long = 1): JSONObject {
    val versions = request.sourceVersions.map(::JSONObject)
    return JSONObject().put("digest", request.scopeDigest).put("epoch", epoch).put("sourceRevision", 1)
        .put("serverSequence", 1).put("cloudAi", true).put("sync", false).put("share", false)
        .put("sources", JSONArray(versions.map {
            JSONObject().put("originalId", it.getString("sourceId")).put("revision", it.getLong("rowRevision"))
        }))
        .put("sourceVersions", JSONArray(versions))
}
