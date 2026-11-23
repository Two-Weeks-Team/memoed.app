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
import android.widget.RadioButton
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
        check(id != 0) { "Missing view ID: ${name}" }
        return requireNotNull(findViewById<T>(id)) { "Missing view: ${name}" }
    }

    fun testCaptureHomeEntryPoints() {
        val screen = launch()
        await("capture and search actions on the entry tab") {
            listOf("note_input", "save_note", "record_media", "pick_media", "memory_query", "search_memories")
                .all { name -> screen.view<View>(name).let { it.isShown && it.isEnabled } }
        }
    }

    fun testCaptureHomeReplacesLatestNoteWithImportedPhotoAndReopensIt() {
        if (Build.VERSION.SDK_INT < 29) return
        val screen = launch()
        val note = "Synthetic capture home 🏖️\n" + UUID.randomUUID()
        saveFromHome(screen, note)
        click(screen, "latest_open_original")
        await("complete verified note") {
            screen.view<TextView>("latest_text_original").let { it.isShown && it.text.toString() == note }
        }
        click(screen, "latest_close_original")
        await("note is cleared and capture home remains") {
            screen.view<TextView>("latest_text_original").let { !it.isShown && it.text.isEmpty() } &&
                screen.view<View>("latest_open_original").isShown && screen.view<View>("note_input").isShown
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
                assertEquals("Media import must be reached through the capture button", 1, monitor.hits)
            } finally {
                instrumentation.removeMonitor(monitor)
            }
        } finally {
            resolver.delete(uri, null, null)
        }

        fun verifyPhoto(activity: Activity) {
            click(activity, "latest_open_original")
            await("exact pixels in the protected photo original") {
                val panel = activity.view<ViewGroup>("latest_media_original")
                val image = (panel.getChildAt(0) as? ImageView)?.drawable as? BitmapDrawable
                panel.isShown && image?.bitmap?.let { bitmap ->
                    bitmap.width == width && bitmap.height == height &&
                        (0 until height).all { y -> (0 until width).all { x -> bitmap.getPixel(x, y) == color } }
                } == true
            }
            click(activity, "latest_close_original")
            await("photo view is released and capture home remains") {
                activity.view<ViewGroup>("latest_media_original").let { !it.isShown && it.childCount == 0 } &&
                    activity.view<View>("latest_open_original").isShown
            }
        }
        verifyPhoto(screen)
        instrumentation.runOnMainSync { screen.finish() }
        instrumentation.waitForIdleSync()
        val relaunched = launch()
        assertNotSame(screen, relaunched)
        awaitLatestLabel(relaunched, R.string.media_photo)
        verifyPhoto(relaunched)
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
        awaitLatestText(screen, newest)
        click(screen, "latest_close_original")

        instrumentation.runOnMainSync { screen.view<EditText>("memory_query").setText(token) }
        click(screen, "search_memories")
        await("the note to correct") { screen.findViewById<View>(R.id.open_original)?.isEnabled == true }
        click(screen, "open_original")
        await("search original") {
            screen.view<TextView>("memory_original").let { it.isShown && it.text.contains(token) }
        }
        click(screen, "correct_memory")
        instrumentation.runOnMainSync {
            screen.view<EditText>("correction_input").setText("Synthetic correction $token")
        }

        val application = screen.application as NavigationTestApplication
        try {
            application.correctionSearchPending = searchPending
            click(screen, "save_correction")
            val status = if (searchPending) R.string.note_saved_search_pending else R.string.correction_saved
            await("correction stored and latest ready to open") {
                screen.view<TextView>("memory_status").text.toString() == screen.getString(status) &&
                    screen.view<View>("latest_open_original").isEnabled
            }
        } finally {
            application.correctionSearchPending = false
        }
        click(screen, "latest_open_original")
        awaitLatestText(screen, original)
    }

    private fun awaitLatestText(screen: Activity, expected: String) {
        await("full current protected original") {
            screen.view<TextView>("latest_text_original").let { it.isShown && it.text.toString() == expected }
        }
    }

    fun testCaptureHomeReturnsAfterSearchRepairsInterruptedProjectionRefill() {
        val screen = launch()
        val token = UUID.randomUUID().toString().replace("-", "")
        val originalTerm = "original$token"
        val correctedTerm = "corrected$token"
        val original = "Synthetic original 🏖️ $originalTerm"
        saveFromHome(screen, original)
        click(screen, "latest_open_original")
        awaitLatestText(screen, original)
        click(screen, "latest_close_original")

        fun search(term: String) {
            instrumentation.runOnMainSync { screen.view<EditText>("memory_query").setText(term) }
            click(screen, "search_memories")
        }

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
                    screen.view<View>("search_memories").isEnabled &&
                    !screen.view<View>("latest_record").isShown &&
                    listOf("latest_text_original", "memory_original", "question_original").all { name ->
                        screen.view<TextView>(name).let { !it.isShown && it.text.isEmpty() }
                    }
            }
            assertEquals("Recovery must leave the Store not ready", "0", ready())
        }

        search(originalTerm)
        await("the original search result") { screen.findViewById<View>(R.id.open_original)?.isEnabled == true }
        click(screen, "open_original")
        await("open original before correction") {
            screen.view<TextView>("memory_original").let { it.isShown && it.text.contains(originalTerm) }
        }
        click(screen, "correct_memory")
        instrumentation.runOnMainSync { screen.view<EditText>("correction_input").setText("Synthetic $correctedTerm") }
        assertEquals("The Store was ready before the correction", "1", ready())

        val cache = File(screen.noBackupFilesDir, "MemoedStore/cache.sqlite")
        SQLiteDatabase.openDatabase(cache.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.execSQL("""CREATE TRIGGER stop_refill BEFORE INSERT ON records
                WHEN NEW.kind = 'projection' BEGIN SELECT RAISE(ABORT, 'synthetic interrupted refill'); END""")
            try {
                click(screen, "save_correction")
                awaitHidden(R.string.note_saved_search_pending)
                search(correctedTerm)
                awaitHidden(R.string.search_failed)
            } finally {
                db.execSQL("DROP TRIGGER stop_refill")
            }
        }

        search(correctedTerm)
        await("normal search returned the correction") {
            screen.findViewById<TextView>(R.id.memory_result)?.text?.contains(correctedTerm) == true
        }
        assertEquals("Search recovered the Store", "1", ready())
        awaitLatestLabel(screen, R.string.memory_own_record)
        click(screen, "latest_open_original")
        awaitLatestText(screen, original)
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
        assertLatestOriginalUnavailable(relaunched)
        await("latest card is retained alongside unavailable status") {
            relaunched.view<View>("latest_open_original").isShown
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
        assertLatestOriginalUnavailable(screen)
    }

    fun testCaptureHomeRefusesRevokedLatestSelection() {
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
        assertLatestOriginalUnavailable(screen)
    }

    private fun saveFromHome(screen: Activity, text: String) {
        await("note entry is ready") { screen.view<View>("save_note").isEnabled }
        instrumentation.runOnMainSync { screen.view<EditText>("note_input").setText(text) }
        click(screen, "save_note")
        await("note saved") {
            screen.view<TextView>("memory_status").text.toString() == screen.getString(R.string.note_saved)
        }
        awaitLatestLabel(screen, R.string.memory_own_record)
    }

    private fun awaitLatestLabel(screen: Activity, label: Int) {
        await("only one latest card for ${screen.getString(label)}") {
            val card = screen.view<ViewGroup>("latest_record")
            val open = screen.view<TextView>("latest_open_original")
            card.isShown && open.isShown && open.isEnabled &&
                open.text.contains(screen.getString(label)) &&
                (0 until card.childCount).count { index ->
                    card.getChildAt(index).let { it.isShown && it.isClickable }
                } == 1
        }
    }

    private fun assertLatestOriginalUnavailable(screen: Activity) {
        click(screen, "latest_open_original")
        await("existing unavailable status and no text or media from the stale selection") {
            val status = screen.view<TextView>("latest_original_status")
            val text = screen.view<TextView>("latest_text_original")
            val media = screen.view<ViewGroup>("latest_media_original")
            status.isShown && status.text.toString() == screen.getString(R.string.original_unavailable) &&
                !text.isShown && text.text.isEmpty() && !media.isShown && media.childCount == 0
        }
    }

    fun testPreparationAndMemoryNavigation() {
        val app = launch()
        val memory = app.view<RadioButton>("memory_tab")
        val preparation = app.view<RadioButton>("preparation_tab")
        val heading = app.view<TextView>("screen_heading")
        val config = app.resources.configuration
        val runner = instrumentation as NavigationTestRunner
        val language = config.locales[0].language
        runner.expectedLanguage?.let { assertEquals("App language", it, language) }
        runner.fontScale?.let { assertEquals("App font scale", it, config.fontScale, 0.01f) }
        assertTrue("Launch opens Memories", memory.isChecked)
        val save = app.view<View>("save_note")
        val end = SystemClock.uptimeMillis() + 5_000
        var ready = false
        do {
            instrumentation.runOnMainSync { ready = save.isEnabled }
            if (ready) break
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < end)
        assertTrue("Store initialization completed", ready)
        val initialHeading = heading.text.toString()
        assertTrue(initialHeading == app.getString(R.string.memory_tab) || initialHeading == app.getString(R.string.memory_empty))

        instrumentation.runOnMainSync { preparation.performClick() }
        assertTrue(preparation.isChecked)
        assertFalse(memory.isChecked)
        val preparedHeading = heading.text.toString()
        assertTrue(preparedHeading == app.getString(R.string.preparation_tab) ||
            preparedHeading == app.getString(R.string.preparation_empty))

        instrumentation.runOnMainSync { memory.performClick() }
        assertTrue(memory.isChecked)
        assertFalse(preparation.isChecked)
        assertEquals(initialHeading, heading.text.toString())
    }

    fun testQuestionControlsAreLabeledAndStatusIsLive() {
        val app = launch()
        val input = app.view<EditText>("question_input")
        val submit = app.view<TextView>("question_submit")
        val voice = app.view<TextView>("question_voice")
        val settings = app.view<TextView>("question_purposes")
        val label = app.view<TextView>("question_label")
        val status = app.view<TextView>("question_status")
        instrumentation.runOnMainSync {
            assertEquals(input.id, label.labelFor)
            assertEquals(app.getString(R.string.question_hint), input.hint.toString())
            val parent = input.parent as ViewGroup
            val controls = listOf(label, input, submit, voice, status, settings)
            assertEquals(controls.map(parent::indexOfChild).sorted(), controls.map(parent::indexOfChild))
            for (button in listOf(submit, voice, settings)) {
                val node = button.createAccessibilityNodeInfo()
                assertTrue(node.isClickable)
                assertTrue(node.text.isNotBlank())
                assertTrue(button.height >= (48 * app.resources.displayMetrics.density).toInt())
            }
            assertEquals(View.ACCESSIBILITY_LIVE_REGION_POLITE, status.accessibilityLiveRegion)
        }
    }

    fun testQuestionDraftIsNotSavedInViewHierarchyOrRestoredAfterRecreation() {
        val screen = launch()
        val draft = "Synthetic unsent question ${UUID.randomUUID()}"
        val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
        try {
            instrumentation.runOnMainSync {
                val input = screen.view<EditText>("question_input")
                input.setText(draft)
                assertEquals(draft, input.text.toString())
                val state = SparseArray<Parcelable>()
                screen.window.decorView.saveHierarchyState(state)
                assertNull("Question input must not write its draft to hierarchy state", state.get(input.id))
                screen.recreate()
            }
            val recreated = checkNotNull(instrumentation.waitForMonitorWithTimeout(monitor, 5_000))
            app = recreated
            assertNotSame(screen, recreated)
            instrumentation.runOnMainSync {
                assertEquals("", recreated.view<EditText>("question_input").text.toString())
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
            await("normal launch has loaded Store permissions and can save") {
                screen.view<View>("question_purposes").isEnabled && screen.view<View>("save_note").isEnabled
            }
            application.noteWrite = fixture
            instrumentation.runOnMainSync {
                screen.view<EditText>("note_input").setText(draft)
                assertTrue(screen.view<View>("save_note").performClick())
            }
            val id = runBlocking { withTimeout(10_000) { fixture.started.await() } }.toString()
            val watching = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
            monitor = watching
            instrumentation.runOnMainSync { screen.recreate() }
            val recreated = checkNotNull(instrumentation.waitForMonitorWithTimeout(watching, 5_000))
            app = recreated
            assertNotSame(screen, recreated)
            await("new Activity loads permissions while the retained save is pending") {
                !recreated.view<View>("save_note").isEnabled &&
                    recreated.view<View>("question_purposes").isEnabled &&
                    recreated.view<EditText>("note_input").text.toString() == draft
            }
            runBlocking { application.useStore { assertTrue(search(token).cards.isEmpty()) } }
            fixture.release.complete(Unit)
            val noteStatus = if (fail) R.string.note_save_failed else R.string.note_saved
            await("retained note outcome remains visible") {
                recreated.view<View>("save_note").isEnabled &&
                    recreated.view<TextView>("memory_status").text.toString() == recreated.getString(noteStatus) &&
                    recreated.view<EditText>("note_input").text.toString() == (if (fail) draft else "")
            }

            click(recreated, "question_purposes")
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
            await("Cloud AI revocation is shown") {
                recreated.view<TextView>("question_status").text.toString() == recreated.getString(R.string.purpose_revoked)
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

    private fun dialogViews(view: View): Sequence<View> = sequence {
        yield(view)
        if (view is ViewGroup) {
            for (index in 0 until view.childCount) yieldAll(dialogViews(view.getChildAt(index)))
        }
    }

    fun testQuestionLocalMatchOpensOnlyTheVerifiedPassageAndCloses() {
        val screen = launch()
        val token = seedQuestionSource(screen)
        ask(screen, token)
        val list = screen.view<ViewGroup>("question_local_results")
        val status = screen.view<TextView>("question_status")
        val original = screen.view<TextView>("question_original")
        instrumentation.runOnMainSync {
            assertTrue(list.isShown)
            assertEquals(screen.getString(R.string.question_local_results), (list.getChildAt(0) as TextView).text.toString())
            assertEquals(screen.getString(R.string.question_text_saved), status.text.toString())
            assertFalse(original.isShown)
        }
        click(screen, "question_open_original")
        await("exact verified passage") { original.isShown && original.text.toString() == token }
        click(screen, "question_close_original")
        await("return to local search results without a passage") {
            !original.isShown && original.text.isEmpty() && list.isShown &&
                status.text.toString() == screen.getString(R.string.question_text_saved)
        }
    }

    fun testVoiceQuestionTouchHoldInterruptionAndAccessibleToggle() {
        val screen = launch()
        val application = screen.application as NavigationTestApplication
        val mic = screen.view<View>("question_voice")
        val toggle = screen.view<View>("question_voice_toggle")
        val cancel = screen.view<View>("question_cancel")
        val status = screen.view<TextView>("question_status")
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        fun statusIs(message: Int) = status.text.toString() == screen.getString(message)
        fun snapshot() = runBlocking {
            application.useStore { questions.restore()?.id to savedMedia().map { it.id } }
        }
        fun touch(action: Int, down: Long, control: View = mic) {
            instrumentation.runOnMainSync {
                val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action,
                    control.width / 2f, control.height / 2f, 0)
                try { assertTrue(control.dispatchTouchEvent(event)) } finally { event.recycle() }
            }
        }
        fun tap(control: View) {
            val down = SystemClock.uptimeMillis()
            touch(MotionEvent.ACTION_DOWN, down, control)
            touch(MotionEvent.ACTION_UP, down, control)
            instrumentation.waitForIdleSync()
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
        fun press(): Long {
            val count = application.voiceCaptures.get()
            val down = SystemClock.uptimeMillis()
            touch(MotionEvent.ACTION_DOWN, down)
            await("press to record synthetic PCM") {
                statusIs(R.string.question_recording_voice) && application.voiceCaptures.get() == count + 1
            }
            return down
        }
        fun saved() = await("voice question saved locally") { statusIs(R.string.question_voice_saved) && mic.isEnabled }
        fun interrupted() = await("voice question interrupted and not saved") {
            statusIs(R.string.question_interrupted) && mic.isEnabled
        }

        await("voice question control ready") { mic.isEnabled }
        val before = snapshot()
        assertFalse("Use a test install with the existing microphone permission not granted", screen.hasMicrophone())
        val deniedDown = SystemClock.uptimeMillis()
        touch(MotionEvent.ACTION_DOWN, deniedDown)
        touch(MotionEvent.ACTION_UP, deniedDown)
        val limit = SystemClock.uptimeMillis() + 10_000
        var denied = false
        do {
            val root = automation.rootInActiveWindow
            val deny = root?.findAccessibilityNodeInfosByViewId("com.android.permissioncontroller:id/permission_deny_button")
                ?.firstOrNull()
            denied = deny?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
            if (!denied) SystemClock.sleep(50)
        } while (!denied && SystemClock.uptimeMillis() < limit)
        assertTrue("Denied the microphone permission in the system dialog", denied)
        await("existing permission denied message") { statusIs(R.string.microphone_denied) }
        assertEquals(0, application.voiceCaptures.get())
        assertEquals(before, snapshot())
        ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand(
            "pm grant ${screen.packageName} android.permission.RECORD_AUDIO"
        )).use { it.readBytes() }
        assertTrue(screen.hasMicrophone())

        val down = press()
        assertEquals("No question before release", before, snapshot())
        touch(MotionEvent.ACTION_UP, down)
        saved()
        val firstRun = snapshot()
        assertNotNull(firstRun.first)
        assertFalse(before.first == firstRun.first)
        assertEquals(before.second, firstRun.second)
        runBlocking {
            val restored = AppServices.open(screen.applicationContext).use { checkNotNull(it.questions.restore()) }
            assertEquals(firstRun.first, restored.id)
            assertEquals("ptt_goal", restored.kind)
            val statusBeforeReopen = application.useStore { questions.restore()?.status }
            assertEquals(statusBeforeReopen, restored.status)
            instrumentation.sendStatus(0, Bundle().apply {
                putString("offline-voice-restore", "${restored.id} ${restored.kind} ${restored.status}")
            })
        }

        touch(MotionEvent.ACTION_CANCEL, press())
        interrupted()
        assertEquals(firstRun, snapshot())

        val captures = application.voiceCaptures.get()
        instrumentation.runOnMainSync {
            assertTrue(mic.performAccessibilityAction(AccessibilityNodeInfo.ACTION_CLICK, null))
        }
        await("accessibility click starts recording") {
            statusIs(R.string.question_recording_voice) && application.voiceCaptures.get() == captures + 1
        }
        instrumentation.runOnMainSync {
            assertTrue(mic.performAccessibilityAction(AccessibilityNodeInfo.ACTION_CLICK, null))
        }
        saved()
        val accessibleRun = snapshot()
        assertFalse(firstRun.first == accessibleRun.first)
        assertEquals(before.second, accessibleRun.second)

        instrumentation.runOnMainSync { assertTrue(mic.requestFocusFromTouch()) }
        val keyboardCaptures = application.voiceCaptures.get()
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_ENTER)
        await("Enter starts recording") {
            statusIs(R.string.question_recording_voice) && application.voiceCaptures.get() == keyboardCaptures + 1
        }
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_SPACE)
        saved()
        val keyboardRun = snapshot()
        assertFalse(accessibleRun.first == keyboardRun.first)
        assertEquals(before.second, keyboardRun.second)

        val beforeTaps = journalCount()
        val tapCaptures = application.voiceCaptures.get()
        tap(toggle)
        await("ordinary tap starts recording") {
            statusIs(R.string.question_recording_voice) && application.voiceCaptures.get() == tapCaptures + 1
        }
        assertEquals(beforeTaps, journalCount())
        tap(toggle)
        saved()
        assertEquals("Two taps commit exactly one question", beforeTaps + 1, journalCount())
        assertEquals(tapCaptures + 1, application.voiceCaptures.get())

        fun verifyLimitRace(cancelFirst: Boolean) {
            val beforeRace = snapshot()
            val beforeCount = journalCount()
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
                    tap(toggle)
                    assertTrue("Reached the last synthetic PCM read", fixture.finalRead.await(10, TimeUnit.SECONDS))
                    if (cancelFirst) {
                        tap(cancel)
                        await("cancel wins while the last read is pending") { !cancel.isShown }
                    }
                    fixture.finishRead.countDown()
                    assertTrue("Reached the 30-second sample cap", fixture.limitReached.await(10, TimeUnit.SECONDS))
                    if (!cancelFirst) tap(cancel)
                    assertEquals("No commit while the Store is held", beforeCount, journalCount())
                } finally {
                    fixture.finishRead.countDown()
                    releaseStore.complete(Unit)
                    blocker.join()
                    application.voiceLimit = null
                }
            }
            if (cancelFirst) {
                await("cancel before limit reports cancellation") { statusIs(R.string.question_cancelled) && toggle.isEnabled }
                assertEquals(beforeCount, journalCount())
                assertEquals(beforeRace, snapshot())
            } else {
                saved()
                assertEquals("limit before cancel commits exactly once", beforeCount + 1, journalCount())
                val savedRun = snapshot()
                assertFalse(beforeRace.first == savedRun.first)
                assertEquals(beforeRace.second, savedRun.second)
            }
        }
        verifyLimitRace(cancelFirst = false)
        verifyLimitRace(cancelFirst = true)

        val beforeHome = snapshot()
        press()
        ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand("input keyevent KEYCODE_HOME"))
            .use { it.readBytes() }
        interrupted()
        assertEquals(beforeHome, snapshot())
    }

    fun testQuestionWithoutEvidenceReplacesPreviousLinks() {
        val screen = launch()
        ask(screen, seedQuestionSource(screen))
        assertNotNull(screen.findViewById<View>(R.id.question_open_original))
        ask(screen, "unmatched" + UUID.randomUUID().toString().replace("-", ""))
        instrumentation.runOnMainSync {
            assertNull(screen.findViewById<View>(R.id.question_open_original))
            assertFalse(screen.view<View>("question_local_results").isShown)
            assertEquals("", screen.view<TextView>("question_original").text.toString())
        }
    }

    fun testQuestionLocalOriginalRefusesRevisionChangedAfterDisplay() {
        val screen = launch()
        val token = seedQuestionSource(screen)
        ask(screen, token)
        runBlocking {
            (screen.application as MemoedApplication).useStore {
                correct(search(token).cards.single(), "Corrected synthetic note")
            }
        }
        assertOriginalUnavailable(screen)
    }

    fun testQuestionLocalOriginalRefusesRevocationAfterDisplay() {
        val screen = launch()
        val token = seedQuestionSource(screen)
        ask(screen, token)
        runBlocking {
            val id = (screen.application as MemoedApplication).useStore { search(token).cards.single().sourceId }
            ProtectedStore(screen.applicationContext, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                revoke(store, id)
                assertEquals("access_revoked", JSONObject(checkNotNull(store.source(id))).getString("status"))
            }
        }
        assertOriginalUnavailable(screen)
    }

    private fun seedQuestionSource(screen: Activity): String {
        val token = "localquestion" + UUID.randomUUID().toString().replace("-", "")
        runBlocking {
            (screen.application as MemoedApplication).useStore { saveNote("Synthetic prefix 🏖️ $token synthetic suffix") }
        }
        return token
    }

    private fun ask(screen: Activity, query: String) {
        val submit = screen.view<View>("question_submit")
        val input = screen.view<EditText>("question_input")
        val status = screen.view<TextView>("question_status")
        await("question controls available") { submit.isEnabled }
        instrumentation.runOnMainSync {
            input.setText(query)
            assertTrue(submit.performClick())
        }
        await("saved question") {
            submit.isEnabled && input.text.isEmpty() &&
                status.text.toString() == screen.getString(R.string.question_text_saved)
        }
    }

    private fun assertOriginalUnavailable(screen: Activity) {
        click(screen, "question_open_original")
        val original = screen.view<TextView>("question_original")
        val unavailable = screen.view<TextView>("question_original_status")
        await("unavailable with no passage") {
            unavailable.isShown && unavailable.text.toString() == screen.getString(R.string.original_unavailable) &&
                !original.isShown && original.text.isEmpty()
        }
    }

    private fun click(screen: Activity, name: String) {
        instrumentation.runOnMainSync { assertTrue(screen.view<View>(name).performClick()) }
    }

    private fun await(description: String, check: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + 10_000
        do {
            var satisfied = false
            instrumentation.runOnMainSync { satisfied = check() }
            if (satisfied) return
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < end)
        fail("Timed out waiting for $description")
    }

    private suspend fun revoke(store: ProtectedStore, id: String) = coroutineScope {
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
        val mutation = JSONObject().put("type", "revoke").put("source", source)
            .put("recordedAtMs", source.getLong("recordedAtMs"))
        runtime.start(JSONObject().put("runId", runId).put("clockDomain", "question-revoke-test")
            .put("startedAtMs", now).put("stopAtMs", now + 120_000).put("mutation", mutation).toString())
        assertNotNull(runtime.run())
    }
}
