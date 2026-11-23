package co.twoweeks.memoed

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.content.IntentFilter
import android.os.SystemClock
import android.provider.MediaStore
import android.test.InstrumentationTestCase
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import kotlinx.coroutines.runBlocking
import java.io.File
import java.security.MessageDigest

@Suppress("DEPRECATION")
class CameraNavigationTest : InstrumentationTestCase() {
    private var screen: Activity? = null
    private val application get() = instrumentation.targetContext.applicationContext as NavigationTestApplication

    override fun tearDown() {
        application.cameraFixture = null
        finishScreen()
        super.tearDown()
    }

    fun testPhotoAndVideoReopenWithIdenticalProtectedBytesAfterRelaunch() {
        for (kind in listOf(MediaKind.PHOTO, MediaKind.VIDEO)) {
            val before = mediaIds()
            launch("save")
            tap(if (kind == MediaKind.PHOTO) R.id.capture_photo else R.id.capture_video)
            awaitStatus(R.string.media_saved)
            assertClean()
            val saved = (mediaIds() - before).single()
            finishScreen()
            launch()
            await("reopened latest card") {
                val card = screen?.findViewById<ViewGroup>(R.id.latest_open_original)
                card != null && card.isShown && card.isEnabled &&
                    collectTexts(card).any { it.contains(card.resources.getString(kind.label), ignoreCase = true) }
            }
            tap(R.id.latest_open_original)
            await("the protected camera original") {
                screen?.findViewById<ViewGroup>(R.id.feed_media_original)?.let { it.isShown && it.childCount > 0 } == true
            }
            runBlocking {
                application.useStore {
                    val record = checkNotNull(latestRecord())
                    val selection = checkNotNull(record.media)
                    assertEquals(saved, selection.id)
                    assertEquals(kind, selection.kind)
                    assertCameraOriginal(selection)
                }
            }
            tap(R.id.feed_close_original)
            finishScreen()
        }
    }

    fun testCancelledCameraDiscardsWrittenBytes() {
        assertUnstoredCapture("cancel", R.string.media_picker_cancelled)
    }

    fun testEmptyCameraOutputFailsWithoutSaving() {
        assertUnstoredCapture("empty", R.string.camera_save_failed)
    }

    fun testFreshLaunchRemovesUnownedCameraCacheFile() {
        val before = mediaIds()
        val directory = CameraOutput.directory(application)
        check(directory.isDirectory || directory.mkdir())
        File(directory, "interrupted.mp4").writeBytes(ByteArray(31) { it.toByte() })
        launch()
        assertClean()
        assertEquals(before, mediaIds())
    }

    fun testUnavailableCameraFallsBackToExistingPicker() {
        val before = mediaIds()
        launch("missing")
        val picker = CaptureCoordinator.picker()
        val filter = IntentFilter(checkNotNull(picker.action)).apply {
            picker.categories?.forEach(::addCategory)
            picker.type?.let(::addDataType)
        }
        val monitor = instrumentation.addMonitor(filter, Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null), true)
        try {
            tap(R.id.capture_photo)
            awaitStatus(R.string.media_picker_cancelled)
            assertEquals("Camera launch failure must open the existing picker", 1, monitor.hits)
            assertEquals(before, mediaIds())
            assertClean()
        } finally {
            instrumentation.removeMonitor(monitor)
        }
    }

    private fun assertUnstoredCapture(mode: String, status: Int) {
        val before = mediaIds()
        launch(mode)
        tap(R.id.capture_photo)
        awaitStatus(status)
        assertEquals("The camera outcome must not save any media", before, mediaIds())
        assertClean()
        assertTrue(view<View>(R.id.pick_media).isEnabled)
    }

    private fun mediaIds() = runBlocking { application.useStore { savedMedia().map { it.id }.toSet() } }

    private fun launch(mode: String? = null) {
        application.cameraFixture = mode?.let { instrumentation.context.packageName to it }
        val context = instrumentation.targetContext
        screen = instrumentation.startActivitySync(
            checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        await("capture home") { view<View>(R.id.capture_photo).isEnabled }
    }

    private fun finishScreen() {
        instrumentation.runOnMainSync { screen?.finish() }
        instrumentation.waitForIdleSync()
        screen = null
    }

    private fun assertClean() {
        assertTrue("Temporary camera output must be removed", File(application.cacheDir, "camera-output").listFiles().isNullOrEmpty())
    }

    private fun awaitStatus(message: Int) = await("camera status ${checkNotNull(screen).getString(message)}") {
        view<TextView>(R.id.memory_status).text.toString() == checkNotNull(screen).getString(message) &&
            view<View>(R.id.capture_photo).isEnabled
    }

    private fun tap(id: Int) = instrumentation.runOnMainSync {
        assertTrue(view<View>(id).isEnabled)
        assertTrue(view<View>(id).performClick())
    }

    private fun <V : View> view(id: Int): V = checkNotNull(checkNotNull(screen).findViewById(id))

    private fun collectTexts(view: View): List<String> = buildList {
        if (view is TextView) add(view.text.toString())
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) addAll(collectTexts(view.getChildAt(i)))
        }
    }

    private fun await(description: String, check: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + 15_000
        do {
            var satisfied = false
            var failure: Throwable? = null
            instrumentation.runOnMainSync {
                try {
                    satisfied = check()
                } catch (t: Throwable) {
                    failure = t
                }
            }
            failure?.let { throw it }
            if (satisfied) return
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < end)
        fail("Timed out waiting for $description")
    }
}

@Suppress("DEPRECATION")
class CameraProcessReadbackTest : InstrumentationTestCase() {
    fun testReadBothCameraOriginalsFromFreshProcessAfterCaptureSuite() {
        val context = instrumentation.targetContext
        val screen = instrumentation.startActivitySync(
            checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
        try {
            runBlocking {
                (screen.application as MemoedApplication).useStore {
                    val media = savedMedia()
                    for (kind in listOf(MediaKind.PHOTO, MediaKind.VIDEO)) {
                        val digest = cameraDigest(cameraBytes(kind))
                        assertCameraOriginal(media.single { it.kind == kind && it.digest == digest })
                    }
                }
            }
        } finally {
            instrumentation.runOnMainSync { screen.finish() }
        }
    }
}

@Suppress("DEPRECATION")
class CameraLifecycleProbe : InstrumentationTestCase() {
    fun testReadRestoredVideo() = checkMedia { media ->
        assertCameraOriginal(media.single())
        check(media.single().kind == MediaKind.VIDEO)
    }

    fun testLostRequestSavedNothing() = checkMedia { media -> assertTrue(media.isEmpty()) }

    private fun checkMedia(check: AppServices.(List<AppServices.SavedMedia>) -> Unit) {
        val screen = launch()
        try {
            val application = screen.application as MemoedApplication
            runBlocking { application.useStore { check(savedMedia()) } }
            assertEquals("The camera cache directory must be readable and empty", emptyList<File>(),
                CameraOutput.directory(application).listFiles()?.toList())
        } finally {
            instrumentation.runOnMainSync { screen.finish() }
        }
    }

    private fun launch(): Activity {
        val context = instrumentation.targetContext
        return instrumentation.startActivitySync(
            checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

private fun cameraBytes(kind: MediaKind) = SyntheticCameraActivity.cameraBytes(
    if (kind == MediaKind.PHOTO) MediaStore.ACTION_IMAGE_CAPTURE else MediaStore.ACTION_VIDEO_CAPTURE,
)

private fun cameraDigest(bytes: ByteArray) =
    MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 255) }

private fun AppServices.assertCameraOriginal(selection: AppServices.SavedMedia) {
    val expected = cameraBytes(selection.kind)
    check(selection.digest == cameraDigest(expected)) { "Protected camera original digest changed" }
    openMedia(selection).use { reader ->
        check(reader.size == expected.size) { "Protected camera original size changed" }
        val actual = ByteArray(reader.size)
        check(reader.readAt(0, actual, 0, actual.size) == actual.size && expected.contentEquals(actual)) {
            "Protected original bytes must match the synthetic camera output"
        }
    }
}
