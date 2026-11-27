package co.twoweeks.memoed

import android.app.Activity
import android.app.Application
import android.app.Instrumentation
import android.content.Context
import android.content.ComponentName
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.test.InstrumentationTestRunner
import co.twoweeks.memoed.store.StoreException
import kotlinx.coroutines.CompletableDeferred
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@Suppress("DEPRECATION")
class NavigationTestRunner : InstrumentationTestRunner() {
    var expectedLanguage: String? = null
        private set
    var fontScale: Float? = null
        private set
    var expectFirebaseDefault: Boolean = false
        private set
    var fold8TypedPlanReal: Boolean = false
        private set
    var firebaseOnDeviceProbe: Boolean = false
        private set
    var voiceIntegration: String? = null
        private set
    var questionDiagnostics: Boolean = false
        private set
    var mediaDiagnosticsSha256: String? = null
        private set
    var questionDiagnosticsRunId: String? = null
        private set

    override fun onCreate(arguments: Bundle) {
        expectedLanguage = arguments.getString("expectedLanguage")
        fontScale = arguments.getString("fontScale")?.toFloat()
        expectFirebaseDefault = arguments.getString("expectFirebaseDefault") == "true"
        fold8TypedPlanReal = arguments.getString("fold8TypedPlanReal") == "true"
        firebaseOnDeviceProbe = arguments.getString("firebaseOnDeviceProbe") == "true"
        voiceIntegration = arguments.getString("voiceIntegration")
        questionDiagnostics = arguments.getString("questionDiagnostics") == "true"
        mediaDiagnosticsSha256 = arguments.getString("mediaDiagnosticsSha256")
        questionDiagnosticsRunId = arguments.getString("questionDiagnosticsRunId")
        super.onCreate(arguments)
    }

    override fun newApplication(loader: ClassLoader, className: String, context: Context): Application =
        if (className == MemoedApplication::class.java.name) {
            Instrumentation.newApplication(NavigationTestApplication::class.java, context)
        } else super.newApplication(loader, className, context)

    override fun newActivity(loader: ClassLoader, className: String, intent: Intent): Activity {
        return super.newActivity(loader, className, intent).apply {
            fontScale?.let { scale ->
                if (className == "co.twoweeks.memoed.MainActivity") {
                    applyOverrideConfiguration(Configuration().apply { fontScale = scale })
                }
            }
        }
    }
}

class NavigationTestApplication : MemoedApplication() {
    val voiceCaptures = AtomicInteger()
    @Volatile var voiceLimit: VoiceLimitFixture? = null
    @Volatile var noteWrite: NoteWriteFixture? = null
    @Volatile var correctionSearchPending = false
    @Volatile var cameraFixture: Pair<String, String>? = null
    @Volatile var feedRead: FeedReadFixture? = null
    @Volatile var evidenceRead: FeedReadFixture? = null

    override suspend fun readFeedTextOriginal(record: AppServices.LatestRecord): String {
        val fixture = feedRead?.takeIf { it.id == record.id } ?: return super.readFeedTextOriginal(record)
        return fixture.hold { super.readFeedTextOriginal(record) }
    }

    override suspend fun readEvidenceOriginal(evidence: AppServices.Evidence, allowExcerptWithoutOriginal: Boolean):
        AppServices.EvidenceOriginal {
        val fixture = evidenceRead?.takeIf { it.id == evidence.sourceId }
            ?: return super.readEvidenceOriginal(evidence, allowExcerptWithoutOriginal)
        return fixture.hold { super.readEvidenceOriginal(evidence, allowExcerptWithoutOriginal) }
    }

    override fun cameraIntent(intent: Intent): Intent {
        val (testPackage, mode) = cameraFixture ?: return super.cameraIntent(intent)
        val activity = if (mode == "missing") "MissingCameraActivity" else SyntheticCameraActivity::class.java.name
        return intent.setComponent(ComponentName(testPackage, activity)).putExtra("syntheticCameraMode", mode)
    }

    override suspend fun correct(evidence: AppServices.Evidence, body: String) {
        super.correct(evidence, body)
        if (correctionSearchPending) throw AppServices.SavedSearchPending(IllegalStateException("Synthetic index pending"))
    }

    override suspend fun saveNote(body: String, reference: Boolean, draft: UUID): String {
        noteWrite?.let { fixture ->
            fixture.attempts.incrementAndGet()
            fixture.started.complete(draft)
            fixture.release.await()
            check(!fixture.fail) { "Synthetic note save failure" }
        }
        return super.saveNote(body, reference, draft)
    }

    override suspend fun captureQuestionAudio(session: VoiceQuestionSession): ByteArray? {
        val fixture = voiceLimit
        var samplesRead = 0
        return collectVoiceQuestion(session, { false }, onLimit = {
            session.limitReached()
            fixture?.limitReached?.countDown()
        }) { samples, limit ->
            if (fixture == null && samplesRead > 0) 0
            else {
                if (fixture != null && samplesRead + limit == 30 * RECORDING_SAMPLE_RATE) {
                    fixture.finalRead.countDown()
                    check(fixture.finishRead.await(10, TimeUnit.SECONDS)) { "Final synthetic read did not resume" }
                }
                samples.fill(73, toIndex = limit)
                if (samplesRead == 0) voiceCaptures.incrementAndGet()
                samplesRead += limit
                limit
            }
        }
    }
}

class NoteWriteFixture(val fail: Boolean) {
    val attempts = AtomicInteger()
    val started = CompletableDeferred<UUID>()
    val release = CompletableDeferred<Unit>()
}

/** Holds one original read until released. [failWith] replaces the Store result with that refusal code. */
class FeedReadFixture(val id: String, private val failWith: String? = null) {
    val started = CompletableDeferred<Unit>()
    val release = CompletableDeferred<Unit>()
    val refusal = CompletableDeferred<String?>()

    suspend fun <T> hold(read: suspend () -> T): T {
        started.complete(Unit)
        release.await()
        failWith?.let { code ->
            refusal.complete(code)
            throw StoreException(code)
        }
        try {
            return read().also { refusal.complete(null) }
        } catch (failure: StoreException) {
            refusal.complete(failure.code)
            throw failure
        }
    }
}

class VoiceLimitFixture {
    val finalRead = CountDownLatch(1)
    val finishRead = CountDownLatch(1)
    val limitReached = CountDownLatch(1)
}
