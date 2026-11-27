package co.twoweeks.memoed

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.app.Instrumentation
import android.content.ContentValues
import android.content.Intent
import android.content.IntentFilter
import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.BitmapDrawable
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.Parcelable
import android.os.SystemClock
import android.provider.MediaStore
import android.test.InstrumentationTestCase
import android.util.SparseArray
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inspector.WindowInspector
import android.widget.EditText
import android.widget.ImageView
import android.widget.ListView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import example.memoed.MemoedCore
import example.memoed.MemoedEngine
import example.memoed.MemoedRuntime
import example.memoed.MemoedSourceStorePorts
import example.memoed.MemoedStoreJournal
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit

@Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
class FirstValueNavigationTest : InstrumentationTestCase() {
    private var app: Activity? = null

    private fun launch(): Activity {
        val context = instrumentation.targetContext
        val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
        assertNotNull("Memoed needs a launchable activity", intent)
        return instrumentation.startActivitySync(intent!!.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            .also { app = it }
    }

    override fun tearDown() {
        instrumentation.runOnMainSync { app?.finish() }
        super.tearDown()
    }

    private fun <T : View> Activity.view(name: String): T {
        val id = resources.getIdentifier(name, "id", packageName)
        check(id != 0) { "Missing view ID: $name" }
        return requireNotNull(findViewById<T>(id)) { "Missing view: $name" }
    }

    private fun <T : View> findInAllWindows(id: Int): T? =
        WindowInspector.getGlobalWindowViews().asReversed().firstNotNullOfOrNull { it.findViewById<T>(id) }

    private fun collectTexts(view: View): List<String> = buildList {
        if (view is TextView) add(view.text.toString())
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) addAll(collectTexts(view.getChildAt(i)))
        }
    }

    /** Regression test for blank Capture tab: all primary controls and query input must render with non-zero bounds. */
    fun testCaptureHomeEntryPointsAreVisibleAndInteractive() {
        val screen = launch()
        val required = listOf(
            "record_media",
            "capture_photo",
            "open_note_composer",
            "capture_video",
            "pick_media",
            "open_reading_composer",
            "memory_query",
            "question_voice",
            "search_scope_button",
        )
        await("capture deck and search controls visible with real bounds") {
            required.all { name ->
                val v = screen.view<View>(name)
                val rect = Rect()
                v.isShown && v.isEnabled && v.width > 0 && v.height > 0 && v.getGlobalVisibleRect(rect)
            }
        }
        val minTouchPx = (48 * screen.resources.displayMetrics.density).toInt()
        val heights = mutableMapOf<String, Int>()
        instrumentation.runOnMainSync {
            for (name in listOf("record_media", "capture_photo", "open_note_composer", "question_voice", "search_scope_button")) {
                heights[name] = screen.view<View>(name).height
            }
        }
        for ((name, height) in heights) {
            assertTrue("$name height >= 48dp", height >= minTouchPx)
        }
    }

    /**
     * Regression test for warm-launch / sheet-dismiss auto-focus bug:
     * Capture home and Latest card must stay visible on warm launch and after note sheet dismissal,
     * while explicit keyboard Tab traversal and search entry still open and return from search mode.
     */
    fun testWarmLaunchAndSheetDismissKeepCaptureVisibleWhileExplicitSearchOpensAndReturns() {
        val cold = launch()
        await("cold launch capture home visible") {
            cold.view<View>("open_note_composer").let { it.isShown && it.isEnabled } &&
                cold.view<View>("record_media").isShown &&
                !cold.view<View>("memory_query").hasFocus()
        }
        instrumentation.runOnMainSync { cold.finish() }
        instrumentation.waitForIdleSync()

        // Warm launch in same process (store already open): queryInput must NOT steal focus
        val warm = launch()
        await("warm launch ready without search auto-focus") {
            warm.view<View>("open_note_composer").let { it.isShown && it.isEnabled } &&
                warm.view<View>("record_media").isShown &&
                warm.view<View>("latest_record").isShown &&
                !warm.view<View>("memory_query").hasFocus() &&
                !warm.view<View>("search_memories").isShown
        }
        instrumentation.waitForIdleSync()
        var queryFocused = true
        var recordShown = false
        var latestShown = false
        var queryAccessible = false
        instrumentation.runOnMainSync {
            val query = warm.view<EditText>("memory_query")
            queryFocused = query.hasFocus()
            recordShown = warm.view<View>("record_media").isShown
            latestShown = warm.view<View>("latest_record").isShown
            queryAccessible = query.isFocusable && query.isFocusableInTouchMode && query.isClickable
        }
        assertFalse("Warm launch must not auto-focus memory_query", queryFocused)
        assertTrue("Capture deck stays visible after warm launch settle", recordShown)
        assertTrue("Latest section stays visible after warm launch settle", latestShown)
        assertTrue("memory_query remains focusable and clickable for keyboard/accessibility", queryAccessible)

        // Open note composer -> save -> sheet dismisses -> Capture deck & Latest card remain visible
        val token = "warmfocus" + UUID.randomUUID().toString().replace("-", "")
        saveFromHome(warm, "Synthetic warm launch note $token")
        var latestOpenShown = false
        instrumentation.runOnMainSync {
            queryFocused = warm.view<View>("memory_query").hasFocus()
            recordShown = warm.view<View>("record_media").isShown
            latestOpenShown = warm.findViewById<View>(R.id.latest_open_original)?.isShown == true
        }
        assertFalse("Sheet dismissal must not auto-focus memory_query", queryFocused)
        assertTrue("Capture deck visible after note save", recordShown)
        assertTrue("Latest card visible after note save", latestOpenShown)

        // Real keyboard Tab navigation must exit touch mode, traverse capture controls, and reach memory_query
        val visitedIds = mutableSetOf<Int>()
        var reachedSearchViaTab = false
        for (step in 0 until 20) {
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_TAB)
            instrumentation.waitForIdleSync()
            var focusedId = View.NO_ID
            var searchShown = false
            instrumentation.runOnMainSync {
                val cur = warm.currentFocus
                if (cur != null && cur.isShown) focusedId = cur.id
                searchShown = warm.view<View>("memory_query").hasFocus() && warm.view<View>("search_memories").isShown
            }
            if (focusedId != View.NO_ID) visitedIds.add(focusedId)
            if (searchShown) {
                reachedSearchViaTab = true
                break
            }
        }
        assertTrue(
            "Real KEYCODE_TAB must traverse capture controls before search (visited=$visitedIds)",
            visitedIds.any { it in setOf(R.id.settings_button, R.id.record_media, R.id.capture_photo, R.id.open_note_composer) },
        )
        assertTrue("Real KEYCODE_TAB must reach memory_query and open search mode", reachedSearchViaTab)

        // Return from keyboard-opened search back to Capture home + Latest card
        repeat(2) {
            var stillSearching = false
            instrumentation.runOnMainSync {
                stillSearching = warm.view<View>("search_memories").isShown || warm.view<View>("memory_query").hasFocus()
            }
            if (stillSearching) {
                instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
                instrumentation.waitForIdleSync()
            }
        }
        await("back from keyboard search restores Capture home and Latest card") {
            !warm.view<View>("memory_query").hasFocus() &&
                !warm.view<View>("search_memories").isShown &&
                warm.view<View>("record_media").isShown &&
                warm.findViewById<View>(R.id.latest_open_original)?.isShown == true
        }

        // Explicit search execution finds saved note, and Back returns to Capture home + Latest card
        runSearch(warm, token)
        await("explicit search shows saved note") {
            warm.findViewById<TextView>(R.id.memory_result)?.let {
                it.isShown && it.text.toString().contains(token)
            } == true
        }
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        await("back from search results returns to Capture home and Latest card without refocusing search") {
            !warm.view<View>("memory_query").hasFocus() &&
                !warm.view<View>("search_memories").isShown &&
                warm.view<View>("record_media").isShown &&
                warm.findViewById<View>(R.id.latest_open_original)?.isShown == true
        }
    }

    /** Fresh launcher open always defaults to Capture, while Activity recreation preserves current tab via savedInstanceState. */
    fun testColdLaunchOpensCaptureWhileRecreationPreservesTabAndStoreData() {
        val screen = launch()
        val config = screen.resources.configuration
        val runner = instrumentation as NavigationTestRunner
        runner.expectedLanguage?.let { assertEquals("App language", it, config.locales[0].language) }
        runner.fontScale?.let { assertEquals("App font scale", it, config.fontScale, 0.01f) }

        await("capture tab selected on fresh launch") {
            screen.view<View>("capture_tab").isSelected &&
                screen.view<View>("record_media").let { it.isShown && it.isEnabled }
        }

        // Seed a note + plan so we verify existing data survives relaunch
        val marker = "tabpersist" + UUID.randomUUID().toString().take(8)
        runBlocking {
            (screen.application as MemoedApplication).useStore {
                val id = saveNote("Synthetic $marker")
                val rec = checkNotNull(currentRecord(id))
                createPlan(title = "Plan $marker", goal = "Goal $marker", records = listOf(rec))
            }
        }

        // Switch to Preparation tab and verify recreate() keeps Preparation tab via savedInstanceState
        click(screen, "preparation_tab")
        await("preparation tab selected") { screen.view<View>("preparation_tab").isSelected }

        val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
        val recreated = try {
            instrumentation.runOnMainSync { screen.recreate() }
            checkNotNull(instrumentation.waitForMonitorWithTimeout(monitor, 5_000)).also { app = it }
        } finally {
            instrumentation.removeMonitor(monitor)
        }
        assertNotSame(screen, recreated)
        await("recreation preserves Preparation tab") {
            recreated.view<View>("preparation_tab").isSelected && !recreated.view<View>("capture_tab").isSelected
        }

        // Finish and cold-launch from launcher -> MUST open Capture (`기록`) while keeping saved records & plans
        instrumentation.runOnMainSync { recreated.finish() }
        instrumentation.waitForIdleSync()
        val fresh = launch()
        await("fresh launcher open returns to Capture") {
            fresh.view<View>("capture_tab").isSelected &&
                !fresh.view<View>("preparation_tab").isSelected &&
                fresh.view<View>("record_media").isShown
        }
        runBlocking {
            (fresh.application as MemoedApplication).useStore {
                assertTrue(search(marker).cards.isNotEmpty())
                assertTrue(plans().any { it.title == "Plan $marker" })
            }
        }
    }

    fun testFontLicenseNoticeIsPackagedAndOpenableFromSettings() {
        val screen = launch()
        val license = screen.assets.open("licenses/OFL.txt").bufferedReader().use { it.readText() }
        assertTrue(license.contains("SIL OPEN FONT LICENSE"))
        assertTrue(license.contains("NHN Corporation"))
        assertTrue(license.contains("NanumMyeongjo"))

        await("settings button ready") { screen.view<View>("settings_button").let { it.isShown && it.isEnabled } }
        click(screen, "settings_button")
        await("settings sheet shows license row") {
            findInAllWindows<View>(R.id.settings_licenses_row)?.let { it.isShown && it.isClickable } == true
        }
        instrumentation.runOnMainSync {
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.settings_licenses_row)).performClick())
        }
        await("settings opens both bundled license notices") {
            WindowInspector.getGlobalWindowViews().any { win ->
                collectTexts(win).any {
                    it.contains("SIL OPEN FONT LICENSE") && it.contains("Google Material Icons") && it.contains("Apache License")
                }
            }
        }
    }

    fun testCaptureHomeReplacesLatestNoteWithImportedPhotoAndShowsHonestMediaCorrectionNotice() {
        if (Build.VERSION.SDK_INT < 29) return
        val screen = launch()
        val note = "Synthetic capture home 🏖️\n" + UUID.randomUUID()
        saveFromHome(screen, note)
        click(screen, "latest_open_original")
        await("complete verified note") {
            screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                it.isShown && it.text.toString() == note
            } == true
        }
        click(screen, "feed_close_original")
        await("note detail is closed and capture home remains") {
            screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.view<View>("latest_open_original").isShown &&
                screen.view<View>("record_media").isShown
        }

        val resolver = screen.contentResolver
        val uri = checkNotNull(resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, "memoed-capture-${UUID.randomUUID()}.png")
            put(MediaStore.Images.Media.MIME_TYPE, "image/png")
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }))
        val width = 8
        val height = 6
        val color = Color.rgb(36, 111, 187)
        try {
            val image = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
            try {
                image.eraseColor(color)
                checkNotNull(resolver.openOutputStream(uri)).use { assertTrue(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
            } finally {
                image.recycle()
            }
            resolver.update(uri, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
            val picker = CaptureCoordinator.picker()
            val filter = IntentFilter(checkNotNull(picker.action)).apply {
                picker.categories?.forEach(::addCategory)
                picker.type?.let(::addDataType)
            }
            val monitor = instrumentation.addMonitor(filter, Instrumentation.ActivityResult(Activity.RESULT_OK,
                Intent().setData(uri)), true)
            try {
                click(screen, "pick_media")
                awaitLatestLabel(screen, R.string.media_photo)
                assertEquals("Media import must be reached through the library button", 1, monitor.hits)
            } finally {
                instrumentation.removeMonitor(monitor)
            }
        } finally {
            resolver.delete(uri, null, null)
        }

        val extracted = "Synthetic committed gate code 4829"
        fun verifyPhoto(activity: Activity, checkCorrectionNotice: Boolean) {
            click(activity, "latest_open_original")
            await("exact pixels in the protected photo original") {
                val panel = activity.findViewById<ViewGroup>(R.id.feed_media_original)
                val image = (panel?.getChildAt(0) as? ImageView)?.drawable as? BitmapDrawable
                panel?.isShown == true && image?.bitmap?.let { bitmap ->
                    bitmap.width == width && bitmap.height == height &&
                        (0 until height).all { y -> (0 until width).all { x -> bitmap.getPixel(x, y) == color } }
                } == true
            }
            if (checkCorrectionNotice) {
                // Unanalyzed media shows honest explanation + tapping Correct explains why without fabricating text
                await("unanalyzed media notice is shown") {
                    activity.findViewById<View>(R.id.media_correction_notice)?.isShown == true &&
                        activity.findViewById<View>(R.id.original_correct_action)?.isShown == true
                }
                click(activity, "original_correct_action")
                val expectedTitle = activity.getString(R.string.correction_media_unavailable_title)
                await("media correction limitation dialog shown") {
                    WindowInspector.getGlobalWindowViews().any { win ->
                        collectTexts(win).any { it == expectedTitle }
                    }
                }
                instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            } else {
                await("reopened original shows committed OCR and enables correction") {
                    activity.findViewById<TextView>(R.id.feed_text_original)?.text?.toString() == extracted &&
                        activity.findViewById<View>(R.id.media_correction_notice) == null &&
                        activity.findViewById<View>(R.id.original_correct_action)?.let { it.isShown && it.tag == null } == true
                }
            }
            click(activity, "feed_close_original")
            await("photo view is released and capture home remains") {
                activity.findViewById<View>(R.id.feed_media_original) == null &&
                    activity.view<View>("latest_open_original").isShown
            }
        }
        verifyPhoto(screen, checkCorrectionNotice = true)
        val application = screen.application as MemoedApplication
        runBlocking {
            val selected = application.useStore { checkNotNull(latestRecord()) }
            assertEquals(MediaKind.PHOTO, selected.media?.kind)
            ProtectedStore(screen.applicationContext, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                val result = mutateSource(store, selected.id) { source ->
                    val digest = source.getJSONObject("original").getString("sha256")
                    val content = JSONObject().put("schemaVersion", 1).put("contentRevision", source.getLong("contentRevision"))
                        .put("purpose", "reference").put("originalSha256", digest).put("body", extracted)
                        .put("method", "ocr").put("methodVersion", "fixture-ocr-v1")
                        .put("anchor", JSONObject().put("kind", "frame").put("atMs", 0).put("frameSha256", digest))
                    JSONObject().put("type", "attach_derived_content").put("content", content)
                }
                assertTrue(result.getBoolean("saved") && result.getBoolean("indexed"))
            }
            application.useStore {
                val feed = checkNotNull(latestRecord())
                assertEquals(selected.id, feed.id)
                assertNull("The feed must keep lazy media records", feed.originalBody)
                assertEquals(extracted, currentRecord(selected.id)?.originalBody)
            }
        }
        instrumentation.runOnMainSync { screen.finish() }
        instrumentation.waitForIdleSync()
        val relaunched = launch()
        awaitLatestLabel(relaunched, R.string.media_photo)
        verifyPhoto(relaunched, checkCorrectionNotice = false)
    }

    fun testCaptureHomeReopensOriginalAfterCorrectingLatest() =
        verifyLatestAfterCorrection(correctOlder = false, searchPending = false)

    fun testCaptureHomePromotesCorrectedOlderRecordWhileSearchPending() =
        verifyLatestAfterCorrection(correctOlder = true, searchPending = true)

    private fun verifyLatestAfterCorrection(correctOlder: Boolean, searchPending: Boolean) {
        val screen = launch()
        val token = "capturecorrection" + UUID.randomUUID().toString().replace("-", "")
        val original = "Synthetic original 🏖️ $token"
        val newest = if (correctOlder) "Synthetic newer note" else original
        saveFromHome(screen, original)
        if (correctOlder) saveFromHome(screen, newest)
        click(screen, "latest_open_original")
        awaitOriginalText(screen, newest)
        click(screen, "feed_close_original")

        runSearch(screen, token)
        await("search result with correct button") { screen.findViewById<View>(R.id.correct_memory)?.isEnabled == true }
        click(screen, "correct_memory")
        await("correction sheet opened") { findInAllWindows<EditText>(R.id.correction_input) != null }
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.correction_input)).setText("Synthetic correction $token")
        }

        val application = screen.application as NavigationTestApplication
        try {
            application.correctionSearchPending = searchPending
            instrumentation.runOnMainSync {
                assertTrue(checkNotNull(findInAllWindows<View>(R.id.save_correction)).performClick())
            }
            val status = if (searchPending) R.string.note_saved_search_pending else R.string.correction_saved
            await("correction stored and latest ready to open") {
                screen.view<TextView>("memory_status").text.toString() == screen.getString(status) &&
                    screen.findViewById<View>(R.id.latest_open_original)?.isEnabled == true
            }
        } finally {
            application.correctionSearchPending = false
        }
        click(screen, "latest_open_original")
        awaitOriginalText(screen, original)
    }

    fun testCaptureHomeReturnsAfterSearchRepairsInterruptedProjectionRefill() {
        val screen = launch()
        val token = UUID.randomUUID().toString().replace("-", "")
        val originalTerm = "original$token"
        val correctedTerm = "corrected$token"
        val original = "Synthetic original 🏖️ $originalTerm"
        saveFromHome(screen, original)
        click(screen, "latest_open_original")
        awaitOriginalText(screen, original)
        click(screen, "feed_close_original")

        fun ready(): String {
            val main = File(screen.filesDir, "MemoedStore/main.sqlite")
            return SQLiteDatabase.openDatabase(main.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                db.rawQuery("SELECT v FROM meta WHERE k = 'ready'", null).use { cursor ->
                    check(cursor.moveToFirst())
                    cursor.getString(0)
                }
            }
        }

        fun awaitHidden(status: Int) {
            await("latest card and originals hidden after ${screen.getString(status)}") {
                screen.view<TextView>("memory_status").text.toString() == screen.getString(status) &&
                    screen.findViewById<View>(R.id.latest_open_original) == null &&
                    screen.findViewById<View>(R.id.feed_text_original) == null
            }
            assertEquals("Recovery must leave the Store not ready", "0", ready())
        }

        runSearch(screen, originalTerm)
        await("search result with correct button") { screen.findViewById<View>(R.id.correct_memory)?.isEnabled == true }
        click(screen, "correct_memory")
        await("correction sheet opened") { findInAllWindows<EditText>(R.id.correction_input) != null }
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.correction_input)).setText("Synthetic $correctedTerm")
        }
        assertEquals("The Store was ready before the correction", "1", ready())

        val cache = File(screen.noBackupFilesDir, "MemoedStore/cache.sqlite")
        SQLiteDatabase.openDatabase(cache.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.execSQL("""CREATE TRIGGER stop_refill BEFORE INSERT ON records
                WHEN NEW.kind = 'projection' BEGIN SELECT RAISE(ABORT, 'synthetic interrupted refill'); END""")
            try {
                instrumentation.runOnMainSync {
                    assertTrue(checkNotNull(findInAllWindows<View>(R.id.save_correction)).performClick())
                }
                awaitHidden(R.string.note_saved_search_pending)
                runSearch(screen, correctedTerm)
                awaitHidden(R.string.search_failed)
            } finally {
                db.execSQL("DROP TRIGGER stop_refill")
            }
        }

        runSearch(screen, correctedTerm)
        await("normal search returned the correction") {
            screen.findViewById<TextView>(R.id.memory_result)?.text?.contains(correctedTerm) == true
        }
        assertEquals("Search recovered the Store", "1", ready())
        // Exit search mode to confirm Capture home latest card opens untouched original
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        awaitLatestLabel(screen, R.string.memory_own_record)
        click(screen, "latest_open_original")
        awaitOriginalText(screen, original)
    }

    fun testCaptureHomeKeepsLatestCardWithoutOriginal() {
        val screen = launch()
        saveFromHome(screen, "Synthetic older available original")
        val media = File(screen.filesDir, "MemoedStore/Media")
        val existing = media.listFiles().orEmpty().toSet()
        saveFromHome(screen, "Synthetic latest original that will be missing")
        val original = media.listFiles().orEmpty().toSet().minus(existing).single()
        assertTrue("Remove only the synthetic latest original", original.delete())

        instrumentation.runOnMainSync { screen.finish() }
        instrumentation.waitForIdleSync()
        val relaunched = launch()
        awaitLatestLabel(relaunched, R.string.memory_own_record)
        click(relaunched, "latest_open_original")
        await("unavailable status shown with no leaked text") {
            relaunched.findViewById<TextView>(R.id.feed_original_status)?.let {
                it.isShown && it.text.toString() == relaunched.getString(R.string.original_unavailable)
            } == true && relaunched.findViewById<View>(R.id.feed_text_original) == null
        }
        click(relaunched, "feed_close_original")
        await("latest card is retained alongside unavailable status") {
            relaunched.findViewById<View>(R.id.latest_open_original)?.isShown == true
        }
    }

    fun testCaptureHomeRefusesCorrectedLatestSelection() {
        val screen = launch()
        val token = "latestcorrection" + UUID.randomUUID().toString().replace("-", "")
        saveFromHome(screen, "Synthetic $token")
        runBlocking {
            (screen.application as MemoedApplication).useStore {
                correct(search(token).cards.single(), "Corrected synthetic original")
            }
        }
        click(screen, "latest_open_original")
        await("unavailable detail for corrected stale selection") {
            screen.findViewById<TextView>(R.id.feed_original_status)?.let {
                it.isShown && it.text.toString() == screen.getString(R.string.original_unavailable)
            } == true &&
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.findViewById<View>(R.id.feed_media_original) == null
        }
    }

    fun testCaptureHomeRefusesCorrectedAndRevokedLatestSelection() {
        val screen = launch()
        val token = "latestrevocation" + UUID.randomUUID().toString().replace("-", "")
        saveFromHome(screen, "Synthetic $token")
        runBlocking {
            val id = (screen.application as MemoedApplication).useStore { search(token).cards.single().sourceId }
            ProtectedStore(screen.applicationContext, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                revoke(store, id)
                assertEquals("access_revoked", JSONObject(checkNotNull(store.source(id))).getString("status"))
            }
        }
        click(screen, "latest_open_original")
        await("unavailable detail with no text or media from stale selection") {
            screen.findViewById<TextView>(R.id.feed_original_status)?.let {
                it.isShown && it.text.toString() == screen.getString(R.string.original_unavailable)
            } == true &&
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.findViewById<View>(R.id.feed_media_original) == null
        }
    }

    fun testQuestionDraftIsNotSavedInViewHierarchyOrRestoredAfterRecreation() {
        val screen = launch()
        val draft = "Synthetic unsent query ${UUID.randomUUID()}"
        val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
        try {
            instrumentation.runOnMainSync {
                val input = screen.view<EditText>("memory_query")
                input.setText(draft)
                assertEquals(draft, input.text.toString())
                val state = SparseArray<Parcelable>()
                screen.window.decorView.saveHierarchyState(state)
                assertNull("Search/question input must not write its draft to hierarchy state", state.get(input.id))
                screen.recreate()
            }
            val recreated = checkNotNull(instrumentation.waitForMonitorWithTimeout(monitor, 5_000))
            app = recreated
            assertNotSame(screen, recreated)
            instrumentation.runOnMainSync {
                assertEquals("", recreated.view<EditText>("memory_query").text.toString())
            }
        } finally {
            instrumentation.removeMonitor(monitor)
        }
    }

    fun testRetainedNoteSaveRestoresPermissionsAndSavesOnce() = verifyRetainedNoteSave(fail = false)

    fun testRetainedNoteFailureRestoresPermissionsAndPreservesDraft() = verifyRetainedNoteSave(fail = true)

    private fun verifyRetainedNoteSave(fail: Boolean) {
        val application = instrumentation.targetContext.applicationContext as NavigationTestApplication
        val previous = runBlocking {
            application.useStore {
                purposeConsent().also { setPurposeConsent("cloudAi", true) }
            }
        }
        val fixture = NoteWriteFixture(fail)
        val token = "retainednote" + UUID.randomUUID().toString().replace("-", "")
        val draft = "Synthetic note $token"
        var monitor: Instrumentation.ActivityMonitor? = null
        try {
            val screen = launch()
            await("normal launch ready") { screen.view<View>("open_note_composer").isEnabled }
            application.noteWrite = fixture
            click(screen, "open_note_composer")
            await("note sheet opened") { findInAllWindows<EditText>(R.id.note_input) != null }
            instrumentation.runOnMainSync {
                checkNotNull(findInAllWindows<EditText>(R.id.note_input)).setText(draft)
                assertTrue(checkNotNull(findInAllWindows<View>(R.id.save_note)).performClick())
            }
            val id = runBlocking { withTimeout(10_000) { fixture.started.await() } }.toString()
            val watching = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
            monitor = watching
            instrumentation.runOnMainSync { screen.recreate() }
            val recreated = checkNotNull(instrumentation.waitForMonitorWithTimeout(watching, 5_000))
            app = recreated
            assertNotSame(screen, recreated)
            await("new Activity busy while retained save is pending") {
                !recreated.view<View>("open_note_composer").isEnabled
            }
            runBlocking { application.useStore { assertTrue(search(token).cards.isEmpty()) } }
            fixture.release.complete(Unit)
            val noteStatus = if (fail) R.string.note_save_failed else R.string.note_saved
            await("retained note outcome remains visible") {
                recreated.view<View>("open_note_composer").isEnabled &&
                    recreated.view<TextView>("memory_status").text.toString() == recreated.getString(noteStatus)
            }
            if (fail) {
                click(recreated, "open_note_composer")
                await("failed draft restored on reopen") {
                    findInAllWindows<EditText>(R.id.note_input)?.text?.toString() == draft
                }
                instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            }
            // Revoke Cloud AI via Settings -> Data permissions
            click(recreated, "settings_button")
            await("settings sheet shows data permissions") {
                findInAllWindows<View>(R.id.question_purposes)?.isShown == true
            }
            instrumentation.runOnMainSync {
                assertTrue(checkNotNull(findInAllWindows<View>(R.id.question_purposes)).performClick())
            }
            val allowedLabel = recreated.getString(R.string.purpose_state, recreated.getString(R.string.purpose_ai),
                recreated.getString(R.string.purpose_allowed))
            await("permission dialog shows $allowedLabel") {
                WindowInspector.getGlobalWindowViews().asSequence()
                    .flatMap { dialogViews(it) }
                    .filterIsInstance<ListView>()
                    .any { list ->
                        (0 until list.childCount).any { index ->
                            val row = list.getChildAt(index)
                            val position = list.firstVisiblePosition + index
                            row.isShown && (row as? TextView)?.text?.toString() == allowedLabel &&
                                list.performItemClick(row, position, list.adapter.getItemId(position))
                        }
                    }
            }
            val revokeLabel = recreated.getString(R.string.purpose_revoke)
            await("Cloud AI dialog offers $revokeLabel") {
                WindowInspector.getGlobalWindowViews().any { window ->
                    window.findViewById<TextView>(android.R.id.button1)?.let { button ->
                        button.isShown && button.text.toString() == revokeLabel && button.performClick()
                    } == true
                }
            }
            await("Cloud AI revocation saved") {
                recreated.view<TextView>("memory_status").text.toString() == recreated.getString(R.string.purpose_revoked)
            }
            runBlocking {
                application.useStore {
                    val consent = purposeConsent()
                    assertFalse(consent.cloudAi)
                    assertEquals(previous.sync, consent.sync)
                    assertEquals(previous.share, consent.share)
                    assertEquals(if (fail) emptyList<String>() else listOf(id), search(token).cards.map { it.sourceId })
                }
            }
            assertEquals("Recreation must not submit the save again", 1, fixture.attempts.get())
        } finally {
            monitor?.let(instrumentation::removeMonitor)
            fixture.release.complete(Unit)
            application.noteWrite = null
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    fun testQuestionLocalMatchOpensOnlyTheVerifiedPassageAndCloses() {
        val screen = launch()
        val token = seedQuestionSource(screen)
        ask(screen, token)
        await("saved question card shows local match") {
            screen.findViewById<View>(R.id.question_local_results)?.isShown == true &&
                screen.findViewById<View>(R.id.question_open_original)?.isShown == true
        }
        click(screen, "question_open_original")
        await("exact verified passage in original detail") {
            screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                it.isShown && it.text.toString().contains(token)
            } == true
        }
        click(screen, "feed_close_original")
        await("returned to capture home with saved question intact") {
            screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.findViewById<View>(R.id.question_local_results)?.isShown == true
        }
    }

    fun testVoiceQuestionToggleHoldCancelAndLimitRace() {
        val screen = launch()
        val application = screen.application as NavigationTestApplication
        val mic = screen.view<View>("question_voice")
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        fun snapshot() = runBlocking {
            application.useStore { questions.restore()?.id to savedMedia().map { it.id } }
        }
        fun journalCount(): Int {
            val database = File(screen.filesDir, "MemoedStore/main.sqlite")
            return SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                db.rawQuery("SELECT COUNT(*) FROM records WHERE kind=?", arrayOf("question_journal")).use { rows ->
                    check(rows.moveToFirst())
                    rows.getInt(0)
                }
            }
        }
        fun saved() = await("voice question saved locally") {
            screen.findViewById<TextView>(R.id.question_status)?.text?.toString() ==
                screen.getString(R.string.question_voice_saved) &&
                mic.isEnabled &&
                screen.view<View>("open_note_composer").isEnabled &&
                screen.findViewById<View>(R.id.question_cancel)?.isShown != true
        }

        await("voice question control ready") { mic.isEnabled }
        ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(
            "pm grant ${screen.packageName} android.permission.RECORD_AUDIO"
        )).use { it.readBytes() }
        assertTrue(screen.hasMicrophone())

        val before = snapshot()
        val beforeCount = journalCount()

        // Tap mic -> starts voice question -> tap finish button -> commits exactly one voice question
        val captures = application.voiceCaptures.get()
        instrumentation.runOnMainSync { assertTrue(mic.performClick()) }
        await("voice question recording banner shown") {
            screen.findViewById<View>(R.id.question_voice_toggle)?.isShown == true &&
                application.voiceCaptures.get() == captures + 1
        }
        assertEquals(beforeCount, journalCount())
        click(screen, "question_voice_toggle")
        saved()
        val firstRun = snapshot()
        assertNotNull(firstRun.first)
        assertFalse(before.first == firstRun.first)
        assertEquals(before.second, firstRun.second)
        assertEquals(beforeCount + 1, journalCount())

        // Verify persisted across store reopen
        runBlocking {
            val restored = AppServices.open(screen.applicationContext).use { checkNotNull(it.questions.restore()) }
            assertEquals(firstRun.first, restored.id)
            assertEquals("ptt_goal", restored.kind)
        }

        // Cancel race vs 30s limit
        fun verifyLimitRace(cancelFirst: Boolean) {
            val beforeRace = snapshot()
            val raceCount = journalCount()
            val fixture = VoiceLimitFixture()
            runBlocking {
                val lockHeld = CompletableDeferred<Unit>()
                val releaseStore = CompletableDeferred<Unit>()
                val blocker = launch(Dispatchers.IO) {
                    application.useStore {
                        lockHeld.complete(Unit)
                        releaseStore.await()
                    }
                }
                try {
                    withTimeout(10_000) { lockHeld.await() }
                    application.voiceLimit = fixture
                    instrumentation.runOnMainSync { assertTrue(mic.performClick()) }
                    assertTrue("Reached final synthetic PCM read", fixture.finalRead.await(10, TimeUnit.SECONDS))
                    if (cancelFirst) {
                        click(screen, "question_cancel")
                        await("cancel hides banner") { screen.findViewById<View>(R.id.question_cancel)?.isShown == false }
                    }
                    fixture.finishRead.countDown()
                    if (!cancelFirst) {
                        assertTrue("Reached 30-second sample cap", fixture.limitReached.await(10, TimeUnit.SECONDS))
                        instrumentation.runOnMainSync { screen.findViewById<View>(R.id.question_cancel)?.performClick() }
                    }
                    assertEquals("No commit while Store is held", raceCount, journalCount())
                } finally {
                    fixture.finishRead.countDown()
                    releaseStore.complete(Unit)
                    blocker.join()
                    application.voiceLimit = null
                }
            }
            if (cancelFirst) {
                await("cancel before limit reports cancellation") {
                    screen.view<TextView>("memory_status").text.toString() == screen.getString(R.string.question_cancelled) &&
                        mic.isEnabled
                }
                assertEquals("A boundary buffer returned after cancel cannot reach the cap", 1L, fixture.limitReached.count)
                assertEquals(raceCount, journalCount())
                assertEquals(beforeRace, snapshot())
            } else {
                saved()
                assertEquals("limit before cancel commits exactly once", raceCount + 1, journalCount())
            }
        }
        verifyLimitRace(cancelFirst = false)
        verifyLimitRace(cancelFirst = true)
    }

    fun testQuestionWithoutEvidenceReplacesPreviousLinks() {
        val screen = launch()
        ask(screen, seedQuestionSource(screen))
        await("question link shown") { screen.findViewById<View>(R.id.question_open_original)?.isShown == true }
        ask(screen, "unmatched" + UUID.randomUUID().toString().replace("-", ""))
        await("previous question links removed when new question has no evidence") {
            screen.findViewById<View>(R.id.question_open_original) == null &&
                screen.findViewById<View>(R.id.question_local_results) == null
        }
    }

    fun testQuestionLocalOriginalRefusesRevisionChangedAfterDisplay() {
        val screen = launch()
        val token = seedQuestionSource(screen)
        ask(screen, token)
        await("question original link shown") { screen.findViewById<View>(R.id.question_open_original)?.isShown == true }
        runBlocking {
            (screen.application as MemoedApplication).useStore {
                correct(search(token).cards.single(), "Corrected synthetic note")
            }
        }
        click(screen, "question_open_original")
        await("stale question original refused and purged") {
            screen.view<TextView>("memory_status").text.toString() == screen.getString(R.string.original_unavailable) &&
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.findViewById<View>(R.id.question_open_original) == null
        }
    }

    fun testQuestionLocalOriginalRefusesRevocationAfterDisplay() {
        val screen = launch()
        val token = seedQuestionSource(screen)
        ask(screen, token)
        await("question original link shown") { screen.findViewById<View>(R.id.question_open_original)?.isShown == true }
        runBlocking {
            val id = (screen.application as MemoedApplication).useStore { search(token).cards.single().sourceId }
            ProtectedStore(screen.applicationContext, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                revoke(store, id)
                assertEquals("access_revoked", JSONObject(checkNotNull(store.source(id))).getString("status"))
            }
        }
        click(screen, "question_open_original")
        await("revoked original refused") {
            screen.view<TextView>("memory_status").text.toString() == screen.getString(R.string.original_unavailable) &&
                screen.findViewById<View>(R.id.feed_text_original) == null
        }
    }

    private fun saveFromHome(screen: Activity, text: String) {
        await("note entry ready") { screen.view<View>("open_note_composer").isEnabled }
        click(screen, "open_note_composer")
        await("note composer sheet visible") { findInAllWindows<EditText>(R.id.note_input) != null }
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.note_input)).setText(text)
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.save_note)).performClick())
        }
        await("note saved") {
            screen.view<TextView>("memory_status").text.toString() == screen.getString(R.string.note_saved) &&
                screen.view<View>("open_note_composer").isEnabled
        }
        awaitLatestLabel(screen, R.string.memory_own_record)
    }

    private fun runSearch(screen: Activity, queryText: String) {
        instrumentation.runOnMainSync {
            val input = screen.view<EditText>("memory_query")
            input.requestFocus()
            input.setText(queryText)
        }
        await("search button ready") { screen.view<View>("search_memories").isEnabled }
        click(screen, "search_memories")
    }

    private fun ask(screen: Activity, queryText: String) {
        instrumentation.runOnMainSync {
            val input = screen.view<EditText>("memory_query")
            input.requestFocus()
            input.setText(queryText)
        }
        await("ask button ready") { screen.view<View>("question_submit").isEnabled }
        click(screen, "question_submit")
        await("saved question") {
            screen.view<EditText>("memory_query").text.isEmpty() &&
                screen.findViewById<TextView>(R.id.question_status)?.let {
                    it.isShown && it.text.isNotBlank()
                } == true
        }
        val application = screen.application as MemoedApplication
        val savedInput = runBlocking { application.useStore { questions.restore()?.inputText } }
        assertEquals("The submitted question was saved", queryText, savedInput)
    }

    private fun awaitOriginalText(screen: Activity, expected: String) {
        await("full current protected original") {
            screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                it.isShown && it.text.toString() == expected
            } == true
        }
    }

    private fun awaitLatestLabel(screen: Activity, label: Int) {
        await("only one latest card for ${screen.getString(label)}") {
            val open = screen.findViewById<ViewGroup>(R.id.latest_open_original)
            open != null && open.isShown && open.isEnabled &&
                collectTexts(open).any { it.contains(screen.getString(label), ignoreCase = true) }
        }
    }

    private fun seedQuestionSource(screen: Activity): String {
        val token = "localquestion" + UUID.randomUUID().toString().replace("-", "")
        runBlocking {
            (screen.application as MemoedApplication).useStore { saveNote("Synthetic prefix 🏖️ $token synthetic suffix") }
        }
        return token
    }

    private fun dialogViews(view: View): Sequence<View> = sequence {
        yield(view)
        if (view is ViewGroup) {
            for (index in 0 until view.childCount) yieldAll(dialogViews(view.getChildAt(index)))
        }
    }

    private fun click(screen: Activity, name: String) {
        instrumentation.runOnMainSync { assertTrue(screen.view<View>(name).performClick()) }
    }

    private fun await(description: String, check: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + 10_000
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

    private suspend fun revoke(store: ProtectedStore, id: String) {
        mutateSource(store, id) { JSONObject().put("type", "revoke") }
    }

    private suspend fun mutateSource(store: ProtectedStore, id: String, command: (JSONObject) -> JSONObject) = coroutineScope {
        val source = JSONObject(checkNotNull(store.source(id)))
        val generation = store.generation()
        val runId = UUID.randomUUID().toString()
        val clock = SystemClock::elapsedRealtime
        val runtime = MemoedRuntime(
            core = { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
            ports = MemoedSourceStorePorts(store, id, generation, source.getLong("sourceEpoch"), clock) {
                error("No original acquisition expected")
            },
            journal = MemoedStoreJournal(store.journal(runId, id, generation)),
            scope = this, engine = MemoedEngine.SOURCE, clockDomain = "question-revoke-test", clock = clock,
        )
        val now = clock()
        val mutation = command(source).put("source", source).put("recordedAtMs", source.getLong("recordedAtMs"))
        runtime.start(JSONObject().put("runId", runId).put("clockDomain", "question-revoke-test")
            .put("startedAtMs", now).put("stopAtMs", now + 120_000).put("mutation", mutation).toString())
        JSONObject(checkNotNull(runtime.run()))
    }
}
