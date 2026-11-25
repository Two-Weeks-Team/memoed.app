package co.twoweeks.memoed

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.app.Instrumentation
import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Rect
import android.app.LocaleManager
import android.os.Bundle
import android.os.LocaleList
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.util.Log
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.view.inspector.WindowInspector
import android.widget.ListView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.ProtectedStore.LocalSourceScope
import co.twoweeks.memoed.store.ProtectedStore.LocalSourceScope.ALL
import co.twoweeks.memoed.store.ProtectedStore.LocalSourceScope.MINE
import co.twoweeks.memoed.store.ProtectedStore.LocalSourceScope.SAVED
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
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

@Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
class MemoryScopeNavigationTest : InstrumentationTestCase() {
    private val context get() = instrumentation.targetContext
    private val application get() = context.applicationContext as NavigationTestApplication
    private lateinit var screen: Activity
    private val root get() = screen.window.decorView
    private fun view(id: Int): View? = screen.findViewById(id)
    private fun row(id: String): View? = view(R.id.memory_feed_rows)?.findViewWithTag(id)
    private fun searchCard(id: String): View? = descendants(root).firstOrNull { it.tag == id && it !== row(id) }

    private fun launch() {
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS or
                AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        screen = instrumentation.startActivitySync(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        await("capture ready") { view(R.id.open_note_composer)?.isEnabled == true }
    }

    override fun tearDown() {
        instrumentation.runOnMainSync { if (::screen.isInitialized) screen.finish() }
        super.tearDown()
    }

    private fun onMain(action: () -> Unit) = instrumentation.runOnMainSync(action)

    /** Reads a screen value on the main thread so a failed assertion reports on the test thread instead of crashing. */
    private fun <T> onMainValue(read: () -> T): T {
        var value: Result<T>? = null
        instrumentation.runOnMainSync { value = runCatching(read) }
        return checkNotNull(value).getOrThrow()
    }

    private fun await(description: String, timeoutMs: Long = 10_000, check: () -> Boolean) {
        val end = SystemClock.uptimeMillis() + timeoutMs
        do {
            var done = false
            onMain { done = check() }
            if (done) return
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < end)
        fail("Timed out waiting for $description")
    }

    private fun click(id: Int) {
        await("visible enabled control $id") { view(id)?.let { it.isShown && it.isEnabled } == true }
        var clicked = false
        onMain { clicked = view(id)?.performClick() == true }
        assertTrue(clicked)
    }

    private fun descendants(view: View?): Sequence<View> = sequence {
        if (view != null) {
            yield(view)
            if (view is ViewGroup) for (index in 0 until view.childCount) yieldAll(descendants(view.getChildAt(index)))
        }
    }

    private fun contains(view: View?, text: String) = descendants(view).filterIsInstance<TextView>()
        .any { it.text.contains(text) }

    private fun accessibilityRoots(): List<AccessibilityNodeInfo> {
        val automation = instrumentation.uiAutomation
        return (automation.windows.sortedByDescending { it.layer }.mapNotNull { it.root } +
            listOfNotNull(automation.rootInActiveWindow)).distinctBy { it.windowId }
    }

    private fun accessibleControl(id: Int): AccessibilityNodeInfo? {
        val name = screen.resources.getResourceName(id)
        return accessibilityRoots().asSequence()
            .filter { it.packageName == context.packageName }
            .flatMap { it.findAccessibilityNodeInfosByViewId(name).asSequence() }
            .firstOrNull { it.isVisibleToUser && it.isEnabled }
    }

    private fun waitForAccessibleControl(id: Int): AccessibilityNodeInfo {
        val deadline = SystemClock.uptimeMillis() + 10_000
        do {
            accessibleControl(id)?.let { return it }
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < deadline)
        error("Could not find accessible control $id")
    }

    private fun clickInPopup(label: String, open: () -> Unit) {
        val previousWindows = accessibilityRoots().map { it.windowId }.toSet()
        open()
        val deadline = SystemClock.uptimeMillis() + 10_000
        var clickedWindow: Int? = null
        do {
            val popupRoots = accessibilityRoots().filter { it.windowId !in previousWindows && it.packageName == context.packageName }
            for (popup in popupRoots) {
                val option = popup.findAccessibilityNodeInfosByText(label).asSequence()
                    .filter { it.isVisibleToUser && (it.text?.toString() == label || it.contentDescription?.toString() == label) }
                    .mapNotNull { node -> generateSequence(node) { it.parent }.firstOrNull { it.isClickable && it.isEnabled } }
                    .firstOrNull()
                if (option?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true) {
                    clickedWindow = popup.windowId
                    break
                }
            }
            if (clickedWindow == null) SystemClock.sleep(25)
        } while (clickedWindow == null && SystemClock.uptimeMillis() < deadline)
        assertNotNull("Could not select $label in the newly opened popup", clickedWindow)
        val closeDeadline = SystemClock.uptimeMillis() + 10_000
        do {
            if (accessibilityRoots().none { it.windowId == clickedWindow }) return
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < closeDeadline)
        fail("Popup did not close after selecting $label")
    }

    private fun selectFeed(scope: LocalSourceScope) {
        clickInPopup(MemoedFormatting.scopeLabel(screen, scope)) {
            var clicked = false
            onMain {
                val menu = descendants(root).firstOrNull { it.isShown && it.contentDescription == screen.getString(R.string.options) }
                clicked = menu?.performClick() == true
            }
            assertTrue("Opened the Memories scope menu", clicked)
        }
    }

    private fun selectSearch(scope: LocalSourceScope) {
        clickInPopup(MemoedFormatting.scopeLabel(screen, scope)) { click(R.id.search_scope_button) }
    }

    private fun scopeIs(scope: LocalSourceScope) =
        view(R.id.search_scope_button)?.contentDescription ==
            screen.getString(R.string.scope_cd, MemoedFormatting.scopeLabel(screen, scope))

    private fun feedScopeIs(scope: LocalSourceScope): Boolean {
        val label = MemoedFormatting.scopeLabel(screen, scope)
        val scroll = view(R.id.memory_scroll) as? ViewGroup ?: return false
        val body = scroll.getChildAt(0) as? ViewGroup ?: return false
        return (0 until body.childCount).map(body::getChildAt).any { chip ->
            chip.isShown && chip.isClickable && descendants(chip).filterIsInstance<TextView>().any { it.text.toString() == label }
        }
    }

    private fun enterQuery(term: String) {
        onMain {
            val input = screen.findViewById<TextView>(R.id.memory_query)
            input.requestFocusFromTouch()
            input.text = term
        }
    }

    private fun startSearch(term: String) {
        enterQuery(term)
        click(R.id.search_memories)
    }

    private data class PairFixture(val term: String, val mine: String, val saved: String) {
        val mineBody get() = "Personal $term original"
        val savedBody get() = "Reading $term original"
    }

    private fun pair(): PairFixture {
        val term = "scope" + UUID.randomUUID().toString().take(8)
        return runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val mine = saveNote("Personal $term original", timestamp = time - 1)
                val saved = saveNote("Reading $term original", reference = true, timestamp = time)
                PairFixture(term, mine, saved)
            }
        }
    }

    private fun shell(command: String) {
        ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(command)).use { it.readBytes() }
    }

    fun testVoiceTouchAndAccessibilityStillSaveWithOtherControlsLocked() {
        launch()
        val permission = android.Manifest.permission.RECORD_AUDIO
        if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
            shell("pm grant ${context.packageName} $permission")
        }
        fun questionId() = runBlocking { application.useStore { questions.restore()?.id } }
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply { flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS }
        for (accessible in listOf(false, true)) {
            val before = questionId()
            if (accessible) {
                val mic = automation.rootInActiveWindow?.findAccessibilityNodeInfosByViewId(
                    "${context.packageName}:id/question_voice"
                )?.singleOrNull()
                assertTrue("Accessibility action on mic", mic?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true)
            } else {
                val bounds = Rect()
                onMain { checkNotNull(view(R.id.question_voice)).getGlobalVisibleRect(bounds) }
                assertFalse(bounds.isEmpty)
                val at = SystemClock.uptimeMillis()
                for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
                    val event = MotionEvent.obtain(at, SystemClock.uptimeMillis(), action, bounds.exactCenterX(), bounds.exactCenterY(), 0)
                    try {
                        instrumentation.sendPointerSync(event)
                    } finally {
                        event.recycle()
                    }
                }
            }
            await("voice busy lock keeps the mic active and other capture disabled") {
                view(R.id.question_voice_toggle)?.isShown == true &&
                    view(R.id.question_voice)?.isEnabled == true && view(R.id.open_note_composer)?.isEnabled == false &&
                    view(R.id.memory_query)?.isEnabled == false
            }
            click(R.id.question_voice_toggle)
            await("voice saved and capture unlocked") {
                screen.findViewById<TextView>(R.id.question_status)?.text?.toString() ==
                    screen.getString(R.string.question_voice_saved) && view(R.id.open_note_composer)?.isEnabled == true
            }
            assertFalse(before == questionId())
        }
    }

    fun testKeyboardCanStartAndSaveVoiceQuestion() {
        launch()
        val permission = android.Manifest.permission.RECORD_AUDIO
        if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
            shell("pm grant ${context.packageName} $permission")
        }
        val previousId = runBlocking { application.useStore { questions.restore()?.id } }
        val captures = application.voiceCaptures.get()
        await("voice question ready for the keyboard") {
            view(R.id.question_voice)?.isEnabled == true && screen.hasWindowFocus()
        }
        onMain { assertTrue(checkNotNull(view(R.id.question_voice)).requestFocusFromTouch()) }

        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_ENTER)
        await("voice recording started") {
            view(R.id.question_voice_toggle)?.isShown == true && application.voiceCaptures.get() == captures + 1
        }
        instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_SPACE)
        await("keyboard saved the voice question") {
            screen.findViewById<TextView>(R.id.question_status)?.text?.toString() ==
                screen.getString(R.string.question_voice_saved) && view(R.id.open_note_composer)?.isEnabled == true
        }

        val saved = runBlocking { application.useStore { questions.restore() } }
        assertNotNull(saved)
        assertEquals("ptt_goal", saved?.kind)
        assertFalse(previousId == saved?.id)
    }

    private fun windows(): Sequence<View> = WindowInspector.getGlobalWindowViews().asReversed().asSequence()

    private fun changeCloudAi(allowed: Boolean, awaitSaved: Boolean = true) {
        click(R.id.settings_button)
        await("settings sheet shows data permissions") {
            windows().mapNotNull { it.findViewById<View>(R.id.question_purposes) }.any { it.isShown }
        }
        onMain {
            assertTrue(windows().mapNotNull { it.findViewById<View>(R.id.question_purposes) }.first().performClick())
        }
        val row = screen.getString(R.string.purpose_state, screen.getString(R.string.purpose_ai),
            screen.getString(if (allowed) R.string.purpose_not_allowed else R.string.purpose_allowed))
        await("permission list offers $row") {
            windows().flatMap { descendants(it) }.filterIsInstance<ListView>().any { list ->
                (0 until list.childCount).any { index ->
                    val item = list.getChildAt(index)
                    val position = list.firstVisiblePosition + index
                    item.isShown && (item as? TextView)?.text?.toString() == row &&
                        list.performItemClick(item, position, list.adapter.getItemId(position))
                }
            }
        }
        val action = screen.getString(if (allowed) R.string.purpose_allow else R.string.purpose_revoke)
        await("Cloud AI dialog offers $action") {
            windows().any { window ->
                window.findViewById<TextView>(android.R.id.button1)?.let {
                    it.isShown && it.text.toString() == action && it.performClick()
                } == true
            }
        }
        if (awaitSaved) awaitCloudAi(allowed)
    }

    private fun awaitCloudAi(allowed: Boolean) {
        val end = SystemClock.uptimeMillis() + 10_000
        while (runBlocking { application.useStore { purposeConsent().cloudAi } } != allowed) {
            if (SystemClock.uptimeMillis() > end) fail("Cloud AI consent was not saved as $allowed")
            SystemClock.sleep(25)
        }
    }

    /** The question the screen currently holds, read from the capture tab. Call on the main thread. */
    private fun shownQuestion(): Questions.Result? {
        val capture = MainActivity::class.java.getDeclaredField("captureTab").apply { isAccessible = true }.get(screen)
        return CaptureTabView::class.java.getDeclaredField("savedQuestion").apply { isAccessible = true }.get(capture)
            as Questions.Result?
    }

    /** How many Cloud AI revocations the screen has handled: each one withdrew the shown answer. Call on the main thread. */
    private fun handledWithdrawals(): Long =
        MainActivity::class.java.getDeclaredField("cloudAiWithdrawals").apply { isAccessible = true }.getLong(screen)

    /** Leaves the app through Home and returns to the same Activity, so it pauses and resumes for real. */
    private fun leaveAndReturn() {
        shell("input keyevent KEYCODE_HOME")
        await("the app is behind Home") { !root.hasWindowFocus() && root.windowVisibility != View.VISIBLE }
        val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        await("the same screen resumed") { root.hasWindowFocus() && view(R.id.open_note_composer)?.isShown == true }
    }

    fun testOfflineResumeWaitsForTheServerBeforeShowingACloudAnswerAgain() {
        val token = "offlineledger" + UUID.randomUUID().toString().replace("-", "").take(10)
        val body = "Synthetic offline memo $token kept under the red lamp"
        val cloud = SyntheticTextCloud(token)
        application.configureVoiceQuestions(cloud.connection())
        val previous = runBlocking {
            application.useStore {
                saveNote(body)
                purposeConsent().also { setPurposeConsent("cloudAi", true) }
            }
        }
        try {
            launch()
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            fun answerShown() = questionText().contains("red lamp") && view(R.id.question_open_original)?.isShown == true
            fun withheld() = questionText() == screen.getString(R.string.question_text_saved) &&
                view(R.id.question_local_results) == null &&
                descendants(view(R.id.saved_question_card)).filterIsInstance<TextView>().none { it.text.contains("red lamp") }
            fun shownStatus() = shownQuestion()?.status
            // The resume hides the answer at once and then shows what the recheck returned; wait for that result so
            // the next step does not depend on whether the recheck finished before the app left the foreground.
            fun offlineResume(label: String) {
                cloud.online = false
                leaveAndReturn()
                await("$label: the offline recheck result is on the screen") { withheld() && shownStatus() == "invalidated" }
            }
            fun ask() {
                enterQuery(token)
                click(R.id.question_submit)
                await("the grounded Cloud AI answer is shown", timeoutMs = 20_000) { answerShown() }
            }
            ask()
            val firstRun = runBlocking { application.useStore { questions.restore()?.id } }
            val readsAfterAnswer = cloud.snapshotReads

            // (a) Offline: the answer cannot be rechecked with the server, so it is not shown as current.
            offlineResume("first answer")
            assertEquals("Offline, no completed snapshot is requested", readsAfterAnswer, cloud.snapshotReads)

            // (b) Back online with unchanged consent: the server is asked first, then the answer returns.
            cloud.online = true
            leaveAndReturn()
            await("reconnected resume rechecks with the server and shows the answer again", timeoutMs = 20_000) { answerShown() }
            assertEquals("The answer came back only after a completed snapshot was served",
                "$firstRun:true", cloud.snapshotLog.last())

            // (c) Cloud AI revoked while offline: reconnecting never shows the withdrawn answer.
            offlineResume("before revocation")
            changeCloudAi(allowed = false)
            val readsBeforeRevokedReturn = cloud.snapshotReads
            cloud.online = true
            leaveAndReturn()
            // An online recheck result never awaits another recheck, so this marks the recheck as finished.
            await("the reconnected recheck finished") { shownQuestion()?.awaitingRecheck == false }
            assertTrue("A withdrawn answer is never shown again", onMainValue { withheld() })
            assertEquals("A withdrawn answer asks the server for nothing", readsBeforeRevokedReturn, cloud.snapshotReads)

            // (d) The server deleted the scope while the device was offline: reconnecting shows nothing.
            changeCloudAi(allowed = true)
            ask()
            val secondRun = runBlocking { application.useStore { questions.restore()?.id } }
            offlineResume("second answer")
            cloud.scopesDeleted = true
            cloud.online = true
            val requestsBefore = cloud.snapshotLog.size
            leaveAndReturn()
            await("the reconnected recheck reached the server and finished", timeoutMs = 20_000) {
                cloud.snapshotLog.size > requestsBefore && cloud.snapshotLog.last().startsWith("$secondRun:") &&
                    shownQuestion()?.awaitingRecheck == false
            }
            assertTrue("A scope the server deleted is never shown again", onMainValue { withheld() })
            Log.i("MemoedOfflineRecheck", "snapshotLog=${cloud.snapshotLog}")
        } finally {
            cloud.online = true
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    fun testRevocationDuringARecheckNeverShowsTheAnswer() {
        val token = "recheckrace" + UUID.randomUUID().toString().replace("-", "").take(10)
        val body = "Synthetic recheck memo $token kept under the brass clock"
        val cloud = SyntheticTextCloud(token)
        application.configureVoiceQuestions(cloud.connection())
        val previous = runBlocking {
            application.useStore {
                saveNote(body)
                purposeConsent().also { setPurposeConsent("cloudAi", true) }
            }
        }
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        try {
            launch()
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            fun withheld() = questionText() == screen.getString(R.string.question_text_saved) &&
                view(R.id.question_local_results) == null &&
                descendants(view(R.id.saved_question_card)).filterIsInstance<TextView>().none { it.text.contains("brass clock") }
            enterQuery(token)
            click(R.id.question_submit)
            await("the grounded Cloud AI answer is shown", timeoutMs = 20_000) {
                questionText().contains("brass clock") && view(R.id.question_open_original)?.isShown == true
            }
            // The resume recheck holds in the server's completed snapshot while the Store lock is taken.
            cloud.beforeSnapshot = { if (entered.complete(Unit)) release.await() }
            leaveAndReturn()
            runBlocking { withTimeout(20_000) { entered.await() } }
            var hidden: Questions.Result? = null
            var withdrawalsBefore = 0L
            onMain {
                hidden = shownQuestion()
                withdrawalsBefore = handledWithdrawals()
            }
            // Revoked from the screen while the recheck still waits; the consent commit waits for the Store lock.
            changeCloudAi(allowed = false, awaitSaved = false)
            // The screen handles the revocation before the held recheck may finish, so the order of the two results
            // on the main thread is fixed by the test rather than left to the main queue.
            await("the screen handled the revocation while the recheck waits") { handledWithdrawals() > withdrawalsBefore }
            release.complete(Unit)
            await("the recheck result reached the screen", timeoutMs = 20_000) { shownQuestion() !== hidden }
            assertTrue("An answer rechecked across a revocation is not shown", onMainValue { withheld() })
            awaitCloudAi(allowed = false)
            assertTrue("It stays hidden once the revocation is saved", onMainValue { withheld() })
        } finally {
            release.complete(Unit)
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    /** Shows the settings permission list and reports whether its Cloud AI row reads as allowed. */
    private fun settingsShowCloudAi(): Boolean? {
        click(R.id.settings_button)
        await("settings sheet shows data permissions") {
            windows().mapNotNull { it.findViewById<View>(R.id.question_purposes) }.any { it.isShown }
        }
        onMain {
            assertTrue(windows().mapNotNull { it.findViewById<View>(R.id.question_purposes) }.first().performClick())
        }
        fun row(allowed: Boolean) = screen.getString(R.string.purpose_state, screen.getString(R.string.purpose_ai),
            screen.getString(if (allowed) R.string.purpose_allowed else R.string.purpose_not_allowed))
        var shown: Boolean? = null
        await("permission list shows the Cloud AI row") {
            val texts = windows().flatMap { descendants(it) }.filterIsInstance<TextView>().filter { it.isShown }
                .map { it.text.toString() }.toList()
            shown = when {
                row(true) in texts -> true
                row(false) in texts -> false
                else -> null
            }
            shown != null
        }
        return shown
    }

    /**
     * A Cloud AI revocation made while a resume recheck holds the Store is saved even when the screen is recreated
     * before the save could start, and the recreated screen neither restores the withdrawn answer nor shows Cloud AI
     * as allowed.
     */
    fun testRevocationSurvivesRecreatingTheScreenWhileARecheckHoldsTheStore() {
        val token = "recreaterevoke" + UUID.randomUUID().toString().replace("-", "").take(10)
        val body = "Synthetic recreate memo $token kept under the silver bell"
        val cloud = SyntheticTextCloud(token)
        application.configureVoiceQuestions(cloud.connection())
        val previous = runBlocking {
            application.useStore {
                saveNote(body)
                purposeConsent().also { setPurposeConsent("cloudAi", true) }
            }
        }
        val entered = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val recreated = CompletableDeferred<Activity>()
        val watcher = object : android.app.Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
                if (activity is MainActivity && activity !== screen && savedInstanceState != null) recreated.complete(activity)
            }
            override fun onActivityStarted(activity: Activity) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        }
        try {
            launch()
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            fun answerShown() = questionText().contains("silver bell")
            enterQuery(token)
            click(R.id.question_submit)
            await("the grounded Cloud AI answer is shown", timeoutMs = 20_000) {
                answerShown() && view(R.id.question_open_original)?.isShown == true
            }
            // The resume recheck holds in the server's completed snapshot while the Store lock is taken.
            cloud.beforeSnapshot = { if (entered.complete(Unit)) release.await() }
            leaveAndReturn()
            runBlocking { withTimeout(20_000) { entered.await() } }
            var withdrawalsBefore = 0L
            onMain { withdrawalsBefore = handledWithdrawals() }
            changeCloudAi(allowed = false, awaitSaved = false)
            await("the screen handled the revocation while the recheck waits") { handledWithdrawals() > withdrawalsBefore }
            // Recreate the screen (rotation, fold or similar) before the revocation could reach the held Store.
            application.registerActivityLifecycleCallbacks(watcher)
            onMain { screen.recreate() }
            screen = runBlocking { withTimeout(20_000) { recreated.await() } }
            release.complete(Unit)
            await("the recreated screen finished its start", timeoutMs = 20_000) {
                view(R.id.open_note_composer)?.isEnabled == true && shownQuestion() != null
            }
            val saved = runBlocking { application.useStore { purposeConsent() } }
            Log.i("MemoedRecreateRevoke", "consent cloudAi=${saved.cloudAi} revision=${saved.revision} " +
                "answerShown=${onMainValue { answerShown() }} status=${onMainValue { shownQuestion()?.status }} " +
                "snapshotLog=${cloud.snapshotLog}")
            assertFalse("The Cloud AI revocation is saved", saved.cloudAi)
            assertFalse("The recreated screen does not show the withdrawn answer", onMainValue { answerShown() })
            assertEquals("Settings show Cloud AI as not allowed", false, settingsShowCloudAi())
        } finally {
            application.unregisterActivityLifecycleCallbacks(watcher)
            release.complete(Unit)
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    fun testOfflineResumeRechecksAVoiceCloudAnswer() {
        val token = "voiceledger" + UUID.randomUUID().toString().replace("-", "").take(10)
        val transcript = "Synthetic spoken question $token"
        val cloud = SyntheticVoiceCloud(transcript)
        application.configureVoiceQuestions(cloud.connection())
        val pcm = ByteArray(3_200)
        val previous = runBlocking { application.useStore { purposeConsent().also { setPurposeConsent("cloudAi", true) } } }
        try {
            val saved = runBlocking { application.submitRecordedVoice(recordingWavHeader(pcm.size) + pcm, "en") }
            assertEquals("completed", saved.status)
            assertTrue(saved.cloudAi)
            launch()
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            fun shown() = questionText().contains(transcript)
            fun withheld() = questionText() == screen.getString(R.string.question_voice_saved) &&
                descendants(view(R.id.saved_question_card)).filterIsInstance<TextView>().none { it.text.contains(token) }
            await("the voice Cloud AI answer restores at start", timeoutMs = 20_000) { shown() }

            cloud.online = false
            leaveAndReturn()
            await("offline, the voice answer waits for a recheck") { withheld() && shownQuestion()?.awaitingRecheck == true }
            val offlineRequests = cloud.snapshotLog.size

            cloud.online = true
            leaveAndReturn()
            await("back online, the server is asked before the voice answer returns", timeoutMs = 20_000) { shown() }
            assertEquals("${saved.id}:true", cloud.snapshotLog.last())
            assertTrue("The recheck asked the server", cloud.snapshotLog.size > offlineRequests)

            cloud.online = false
            leaveAndReturn()
            await("offline again") { withheld() && shownQuestion()?.awaitingRecheck == true }
            changeCloudAi(allowed = false)
            val revokedRequests = cloud.snapshotLog.size
            cloud.online = true
            leaveAndReturn()
            await("the reconnected recheck finished") { shownQuestion()?.awaitingRecheck == false }
            assertTrue("A withdrawn voice answer is never shown again", onMainValue { withheld() })
            assertEquals("A withdrawn voice answer asks the server for nothing", revokedRequests, cloud.snapshotLog.size)
        } finally {
            cloud.online = true
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    fun testKoreanCloudTextAnswerShowsItsCitedConclusion() {
        val token = "koreanledger" + UUID.randomUUID().toString().replace("-", "").take(10)
        val body = "합성 영수증 $token 은 파란 서랍에 두었다."
        val cloud = SyntheticTextCloud(token)
        application.configureVoiceQuestions(cloud.connection())
        val locales = checkNotNull(context.getSystemService(LocaleManager::class.java))
        val previousLocales = locales.applicationLocales
        locales.applicationLocales = LocaleList.forLanguageTags("ko-KR")
        val previous = runBlocking {
            application.useStore {
                saveNote(body)
                purposeConsent().also { setPurposeConsent("cloudAi", true) }
            }
        }
        try {
            launch()
            assertEquals("The screen runs in Korean", "ko", screen.resources.configuration.locales[0].language)
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            enterQuery(token)
            click(R.id.question_submit)
            await("the Cloud AI answer concludes with the cited original", timeoutMs = 20_000) {
                questionText().contains("파란 서랍") && view(R.id.question_open_original)?.isShown == true
            }
            var shown = ""
            onMain { shown = questionText() }
            assertFalse("The fixed missing-evidence sentence is not the conclusion", shown.contains("No supported place"))
            assertEquals(listOf("measure_input:plan:only_in_cloud", "invoke_sdk:plan:only_in_cloud"), cloud.sdk)
            assertEquals("The Korean question reached Core in Korean", "ko", cloud.promptInput(cloud.requests.last()).getString("locale"))
            val saved = runBlocking { application.useStore { questions.restore() } }
            assertEquals("grounded_evidence", JSONObject(checkNotNull(saved?.artifact)).getJSONObject("answer").getString("status"))
        } finally {
            locales.applicationLocales = previousLocales
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    fun testLateCloudTextAnswerAfterRevocationTapIsWithdrawn() {
        val token = "lateanswer" + UUID.randomUUID().toString().replace("-", "").take(10)
        val body = "Synthetic late memo $token kept beside the green lamp"
        val cloud = SyntheticTextCloud(token)
        val entered = CompletableDeferred<Unit>()
        val resume = CompletableDeferred<Unit>()
        // The provider holds the first model call so the revocation tap lands while the answer is still on its way.
        cloud.beforeDispatch = { effect ->
            if (effect.getString("kind") == "invoke_sdk" && entered.complete(Unit)) resume.await()
        }
        application.configureVoiceQuestions(cloud.connection())
        val previous = runBlocking {
            application.useStore {
                saveNote(body)
                purposeConsent().also { setPurposeConsent("cloudAi", true) }
            }
        }
        try {
            launch()
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            enterQuery(token)
            click(R.id.question_submit)
            runBlocking { withTimeout(20_000) { entered.await() } }
            // The revocation tap reaches the screen first; its Store commit waits, as a slow commit would.
            withStoreHeld {
                changeCloudAi(allowed = false, awaitSaved = false)
                resume.complete(Unit)
                await("the answer that was in flight reaches the screen", timeoutMs = 20_000) {
                    view(R.id.saved_question_card)?.isShown == true && view(R.id.question_status)?.isShown == true &&
                        (view(R.id.memory_query) as? TextView)?.text.isNullOrEmpty()
                }
                // Read on the main thread, assert on the test thread so a failure reports instead of crashing the app.
                var shown = ""
                var citations = true
                var excerpt = true
                onMain {
                    shown = questionText()
                    citations = view(R.id.question_local_results) != null
                    // The memo itself still shows in Latest; only the question card must not carry it.
                    excerpt = descendants(view(R.id.saved_question_card)).filterIsInstance<TextView>()
                        .any { it.isShown && it.text.contains("green lamp") }
                }
                assertEquals("A Cloud AI answer that arrives after the revocation tap is withdrawn",
                    screen.getString(R.string.question_text_saved), shown)
                assertFalse("Its citation is withheld too", citations)
                assertFalse("No part of the withdrawn answer stays visible", excerpt)
            }
            awaitCloudAi(allowed = false)
            assertEquals("The answer was a Cloud AI answer saved before the commit",
                listOf("measure_input:plan:only_in_cloud", "invoke_sdk:plan:only_in_cloud"), cloud.sdk)
            assertNull("A restore after revocation keeps it withheld", runBlocking { application.useStore { questions.restore()?.artifact } })
        } finally {
            resume.complete(Unit)
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    fun testCloudAiRevocationHidesDisplayedVoiceAnswerAndCancelsActiveQuestion() {
        val token = "cloudrevoke" + UUID.randomUUID().toString().take(8)
        val transcript = "Synthetic spoken question $token"
        val answer = "Synthetic cloud answer $token"
        val previous = runBlocking { application.useStore { purposeConsent().also { setPurposeConsent("cloudAi", true) } } }
        try {
            val evidence = runBlocking {
                application.useStore {
                    saveNote("Synthetic cited memo $token")
                    search(token).cards.single()
                }
            }
            launch()
            val permission = android.Manifest.permission.RECORD_AUDIO
            if (context.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) {
                shell("pm grant ${context.packageName} $permission")
            }
            val captureField = MainActivity::class.java.getDeclaredField("captureTab").apply { isAccessible = true }
            fun show(result: Questions.Result) = onMain { (captureField.get(screen) as CaptureTabView).showSavedQuestion(result) }
            fun synthetic(kind: String, cloudAi: Boolean): Questions.Result {
                val id = UUID.randomUUID().toString()
                val artifact = JSONObject().put("answer", JSONObject().put("message", answer).put("sources", JSONArray()
                    .put(JSONObject().put("originalId", evidence.sourceId).put("revision", evidence.version.getLong("rowRevision")))))
                if (kind == "ptt_goal") artifact.put("transcripts", JSONArray().put(JSONObject().put("text", transcript)))
                return Questions.Result(kind, id, "completed", artifact.toString(),
                    localOriginals = listOf(Questions.LocalOriginal(id, evidence)),
                    inputText = if (kind == "text_goal") "Synthetic typed question $token" else null,
                    createdAtMs = System.currentTimeMillis(), durationMs = if (kind == "ptt_goal") 1_000L else null,
                    cloudAi = cloudAi)
            }
            fun questionText() = (view(R.id.question_status) as? TextView)?.text?.toString().orEmpty()
            fun anyText(value: String) = descendants(root).filterIsInstance<TextView>().any { it.isShown && it.text.contains(value) }
            fun answerShown(transcribed: Boolean) = questionText().contains(answer) &&
                (!transcribed || questionText().contains(transcript)) &&
                view(R.id.question_local_results)?.isShown == true && view(R.id.question_open_original)?.isShown == true
            fun withheld() = view(R.id.saved_question_card)?.isShown == true &&
                questionText() == screen.getString(R.string.question_voice_saved) &&
                view(R.id.question_local_results) == null && view(R.id.question_open_original) == null &&
                !anyText(transcript) && !anyText(answer)

            show(synthetic("ptt_goal", cloudAi = true))
            await("the Cloud AI voice result shows its transcript, answer and citation") { answerShown(transcribed = true) }

            // A voice question that is still being captured belongs to the same consent.
            val savedBefore = runBlocking { application.useStore { questions.restore()?.id } }
            val captures = application.voiceCaptures.get()
            click(R.id.question_voice)
            await("voice question recording") {
                view(R.id.question_voice_toggle)?.isShown == true && application.voiceCaptures.get() == captures + 1
            }

            changeCloudAi(allowed = false)
            await("revocation withholds the transcript, answer and citation until revalidated") { withheld() }
            await("revocation cancels the active voice question through the existing cancel path") {
                view(R.id.question_voice_toggle)?.isShown != true && view(R.id.open_note_composer)?.isEnabled == true &&
                    view(R.id.question_voice)?.isEnabled == true
            }
            assertEquals("The cancelled voice question was not saved", savedBefore,
                runBlocking { application.useStore { questions.restore()?.id } })

            changeCloudAi(allowed = true)
            await("permission saved") {
                (view(R.id.memory_status) as? TextView)?.text?.toString() == screen.getString(R.string.purpose_saved)
            }
            onMain { assertTrue("Allowing Cloud AI again must not show the withdrawn answer", withheld()) }

            // An answer produced without Cloud AI stays visible when Cloud AI is revoked.
            show(synthetic("text_goal", cloudAi = false))
            await("the on-device answer shows its citation") { answerShown(transcribed = false) }
            changeCloudAi(allowed = false)
            await("permission revoked") {
                (view(R.id.memory_status) as? TextView)?.text?.toString() == screen.getString(R.string.purpose_revoked)
            }
            onMain { assertTrue("A result without Cloud AI is not withdrawn", answerShown(transcribed = false)) }
        } finally {
            runBlocking { application.useStore { setPurposeConsent("cloudAi", previous.cloudAi) } }
        }
    }

    private fun isolatedStore(action: suspend AppServices.() -> Unit) {
        val directory = File(context.cacheDir, "scope-${UUID.randomUUID()}")
        val isolated = object : ContextWrapper(context) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir() = File(directory, "files")
            override fun getNoBackupFilesDir() = File(directory, "private")
        }
        try {
            runBlocking { AppServices.open(isolated).use { it.action() } }
        } finally {
            directory.deleteRecursively()
        }
    }

    fun testScopedSearchAppliesWindowBeforeRankingAndCapsAtEight() {
        isolatedStore {
            val token = "window" + UUID.randomUUID().toString().replace("-", "")
            val time = System.currentTimeMillis()
            val olderMine = saveNote("$token personal boundary", timestamp = time)
            val olderSaved = saveNote("$token reading boundary", reference = true, timestamp = time + 1)
            val mine = (0..128).map { saveNote("$token personal $it", timestamp = time + 2 + it) }.toSet()
            val mineOnlyAll = search(token, ALL)
            assertEquals(128, mineOnlyAll.checked)
            assertTrue(mineOnlyAll.cards.all { it.sourceId in mine })
            assertEquals(listOf(olderSaved), search(token, SAVED).cards.map { it.sourceId })
            assertEquals(1, search(token, SAVED).checked)
            assertFalse(search(token, SAVED).truncated)
            val saved = (0..128).map { saveNote("$token reading $it", reference = true, timestamp = time + 131 + it) }.toSet()
            val all = search(token, ALL)
            assertEquals(128, all.checked)
            assertTrue(all.truncated)
            assertEquals(8, all.cards.size)
            assertTrue(all.cards.all { it.sourceId in saved })
            for ((scope, ids, older) in listOf(Triple(MINE, mine, olderMine), Triple(SAVED, saved, olderSaved))) {
                val results = search(token, scope)
                assertEquals(128, results.checked)
                assertTrue(results.truncated)
                assertEquals(8, results.cards.size)
                assertTrue(results.cards.all { it.sourceId in ids })
                assertTrue(search("$token boundary", scope).cards.none { it.sourceId == older })
                val noMatches = search("unmatched" + UUID.randomUUID().toString().take(8), scope)
                assertTrue(noMatches.cards.isEmpty())
                assertEquals(128, noMatches.checked)
                assertTrue(noMatches.truncated)
            }
        }
    }

    fun testSearchTruncatesOnlyPastEightMatchingCardsBelowTheWindowLimit() {
        isolatedStore {
            val token = "cap" + UUID.randomUUID().toString().take(8)
            repeat(8) { saveNote("$token personal $it") }
            val exact = search(token, MINE)
            assertEquals(8, exact.cards.size)
            assertEquals(8, exact.checked)
            assertFalse(exact.truncated)
            saveNote("$token personal ninth")
            val over = search(token, MINE)
            assertEquals(8, over.cards.size)
            assertEquals(exact.checked + 1, over.checked)
            assertTrue(over.truncated)
        }
    }

    fun testIndependentDefaultScopesAndQueuedFeedReload() {
        val fixture = pair()
        launch()
        startSearch(fixture.term)
        await("default All search shows both categories") {
            searchCard(fixture.mine) != null && searchCard(fixture.saved) != null
        }
        selectSearch(SAVED)
        await("Saved search scope applied") { scopeIs(SAVED) }
        startSearch(fixture.term)
        await("Saved search shows only the reading") { searchCard(fixture.saved) != null && searchCard(fixture.mine) == null }
        click(R.id.memory_tab)
        await("feed remains All despite Saved search") { row(fixture.mine) != null && row(fixture.saved) != null }
        withStoreHeld {
            selectFeed(SAVED)
            await("Saved feed scope applied and prior rows cleared") {
                feedScopeIs(SAVED) && row(fixture.mine) == null && row(fixture.saved) == null
            }
            selectFeed(MINE)
            await("Mine feed scope applied while the Store is held") { feedScopeIs(MINE) }
        }
        await("newest Mine feed after the queued Saved refresh", timeoutMs = 20_000) {
            feedScopeIs(MINE) && row(fixture.mine) != null && row(fixture.saved) == null
        }
        click(R.id.capture_tab)
        await("feed changes did not change Saved search") {
            scopeIs(SAVED) && searchCard(fixture.saved) != null && searchCard(fixture.mine) == null
        }
    }

    private fun withStoreHeld(action: () -> Unit) {
        runBlocking {
            val held = CompletableDeferred<Unit>()
            val release = CompletableDeferred<Unit>()
            val blocker = launch(Dispatchers.IO) { application.useStore { held.complete(Unit); release.await() } }
            try {
                withTimeout(10_000) { held.await() }
                action()
            } finally {
                release.complete(Unit)
                blocker.join()
            }
        }
    }

    fun testCompletedSearchUsesNewScopeWithoutResubmission() {
        val fixture = pair()
        launch()
        startSearch(fixture.term)
        await("All scope displays both categories") {
            scopeIs(ALL) && searchCard(fixture.mine) != null && searchCard(fixture.saved) != null
        }
        selectSearch(MINE)
        await("Mine replaces the completed search with personal records") {
            scopeIs(MINE) && searchCard(fixture.mine) != null && searchCard(fixture.saved) == null
        }
        selectSearch(SAVED)
        await("Saved replaces the completed search with saved articles") {
            scopeIs(SAVED) && searchCard(fixture.mine) == null && searchCard(fixture.saved) != null
        }
        click(R.id.search_scope_chip)
        await("Clearing the scope chip restores both All search cards") {
            scopeIs(ALL) && searchCard(fixture.mine) != null && searchCard(fixture.saved) != null
        }
    }

    fun testOriginalDetailCorrectionRemovesOnlyTheStaleSearchCard() {
        val term = "revisecross" + UUID.randomUUID().toString().take(8)
        val original = "Synthetic $term arrived Tuesday"
        val correction = "Synthetic $term arrived Friday"
        val unrelated = "Synthetic $term independent record"
        val (id, otherId) = runBlocking {
            application.useStore { saveNote(original) to saveNote(unrelated) }
        }
        launch()
        startSearch(term)
        await("search displays both source cards") {
            contains(searchCard(id), original) && contains(searchCard(otherId), unrelated)
        }
        val openLabel = screen.getString(R.string.open_original)
        fun openAction() = descendants(searchCard(id)).filterIsInstance<TextView>()
            .firstOrNull { it.text.toString() == openLabel }?.parent as? View
        await("the target card's original action is enabled") {
            openAction()?.let { it.isShown && it.isEnabled } == true
        }
        var opened = false
        onMain { opened = openAction()?.performClick() == true }
        assertTrue(opened)
        click(R.id.original_correct_action)
        val replacement = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, correction)
        }
        assertTrue(waitForAccessibleControl(R.id.correction_input)
            .performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, replacement))
        assertTrue(waitForAccessibleControl(R.id.save_correction).performAction(AccessibilityNodeInfo.ACTION_CLICK))
        await("the correction was committed") {
            (view(R.id.memory_status) as? TextView)?.text?.toString() == screen.getString(R.string.correction_saved)
        }
        click(R.id.feed_close_original)
        await("the old revision is removed and the unrelated search card remains") {
            val card = searchCard(id)
            !(card?.isShown == true && contains(card, original)) &&
                searchCard(otherId)?.let { it.isShown && contains(it, unrelated) } == true
        }
    }

    fun testClosingOriginalDuringCorrectionRefreshKeepsDetailClosed() {
        val token = "originalclose" + UUID.randomUUID().toString().take(8)
        val original = "Synthetic $token original"
        val id = runBlocking { application.useStore { saveNote(original) } }
        launch()
        click(R.id.latest_open_original)
        await("the exact original is open") {
            view(R.id.feed_text_original)?.isShown == true && contains(view(R.id.feed_text_original), original)
        }
        click(R.id.original_correct_action)
        val replacement = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "Synthetic $token corrected")
        }
        assertTrue(waitForAccessibleControl(R.id.correction_input)
            .performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, replacement))
        val held = FeedReadFixture(id)
        application.feedRead = held
        try {
            assertTrue(waitForAccessibleControl(R.id.save_correction).performAction(AccessibilityNodeInfo.ACTION_CLICK))
            runBlocking { withTimeout(10_000) { held.started.await() } }
            click(R.id.feed_close_original)
            await("the original is closed before its refresh returns") {
                view(R.id.feed_text_original)?.isShown != true && view(R.id.feed_close_original)?.isShown != true
            }
            held.release.complete(Unit)
            assertNull(runBlocking { withTimeout(10_000) { held.refusal.await() } })
            await("the correction and refresh are finished") {
                (view(R.id.memory_status) as? TextView)?.text?.toString() == screen.getString(R.string.correction_saved)
            }
            var reopened = false
            onMain {
                reopened = view(R.id.feed_text_original)?.isShown == true || view(R.id.feed_close_original)?.isShown == true
            }
            assertFalse("The late refresh reopened a closed protected original", reopened)
        } finally {
            held.release.complete(Unit)
            application.feedRead = null
        }
    }

    fun testLeavingCaptureDuringVoiceReadKeepsPlaybackStopped() = runBlocking {
        val pcm = ByteArray(8 * 32_000)
        val result = application.useStore { questions.voice(recordingWavHeader(pcm.size) + pcm, "en") }
        assertTrue(result.id.isNotEmpty())
        launch()
        val playLabel = screen.getString(R.string.play_voice_question)
        fun playAction() = descendants(view(R.id.saved_question_card)).filterIsInstance<TextView>()
            .firstOrNull { it.isShown && it.text.startsWith(playLabel) }?.parent as? View
        await("the restored voice question's play action") {
            playAction()?.let { it.isShown && it.isEnabled } == true
        }
        val held = CompletableDeferred<Unit>()
        val release = CompletableDeferred<Unit>()
        val lock = launch(Dispatchers.Default) {
            application.useStore {
                held.complete(Unit)
                release.await()
            }
        }
        try {
            withTimeout(10_000) { held.await() }
            var clicked = false
            onMain { clicked = playAction()?.performClick() == true }
            assertTrue("Tapped play while the Store is held", clicked)
            click(R.id.preparation_tab)
            await("preparation replaced capture before the voice bytes are available") {
                view(R.id.saved_question_card)?.isShown != true
            }
            val captureField = MainActivity::class.java.getDeclaredField("captureTab").apply { isAccessible = true }
            val playerField = CaptureTabView::class.java.getDeclaredField("questionPlayer").apply { isAccessible = true }
            release.complete(Unit)
            val end = SystemClock.uptimeMillis() + 3000
            var actualPlayback = false
            do {
                onMain {
                    val capture = checkNotNull(captureField.get(screen))
                    val player = playerField.get(capture) as? android.media.MediaPlayer
                    actualPlayback = runCatching { player?.isPlaying == true }.getOrDefault(false)
                }
                if (actualPlayback) break
                SystemClock.sleep(25)
            } while (SystemClock.uptimeMillis() < end)
            assertFalse("Voice playback started after leaving Capture", actualPlayback)
        } finally {
            release.complete(Unit)
            lock.join()
            onMain { screen.finish() }
        }
    }

    fun testSharePreviewCancelsOrHandsOnlyTheReviewedTextToAndroid() = shareExcerpt(withoutOriginal = false)

    fun testSharePreviewUsesLocalExcerptWhenTheOriginalFileIsMissing() = shareExcerpt(withoutOriginal = true)

    private fun originalFiles(): Set<File> = File(context.filesDir, "MemoedStore/Media")
        .listFiles { file -> file.isFile && file.extension == "blob" }.orEmpty().toSet()

    private fun shareExcerpt(withoutOriginal: Boolean) {
        val token = "sharejourney" + UUID.randomUUID().toString().take(8)
        val (expected, previousShare) = runBlocking {
            application.useStore {
                val before = if (withoutOriginal) originalFiles() else emptySet()
                val id = saveNote("Synthetic memo 🏖️ $token")
                val previous = purposeConsent().share
                setPurposeConsent("share", true)
                val excerpt = search(token).cards.single { it.sourceId == id }.excerpt
                if (withoutOriginal) assertTrue((originalFiles() - before).single().delete())
                excerpt to previous
            }
        }
        val chooser = AtomicReference<Intent?>()
        val monitor = object : Instrumentation.ActivityMonitor() {
            override fun onStartActivity(intent: Intent): Instrumentation.ActivityResult? {
                if (intent.action != Intent.ACTION_CHOOSER) return null
                chooser.set(Intent(intent))
                return Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null)
            }
        }
        instrumentation.addMonitor(monitor)
        try {
            launch()
            startSearch(token)
            click(R.id.open_original)
            if (withoutOriginal) {
                await("the unavailable original offers its saved excerpt") {
                    view(R.id.feed_original_status)?.isShown == true && view(R.id.share_original_excerpt)?.isShown == true
                }
            }
            val message = screen.getString(R.string.excerpt_share_preview_message, expected)
            fun choosePreviewAction(buttonId: Int) {
                click(R.id.share_original_excerpt)
                val preview = waitForAccessibleControl(android.R.id.message)
                assertEquals(message, preview.text.toString())
                val action = waitForAccessibleControl(buttonId)
                assertEquals(preview.windowId, action.windowId)
                assertTrue(action.performAction(AccessibilityNodeInfo.ACTION_CLICK))
                val deadline = SystemClock.uptimeMillis() + 10_000
                do {
                    if (accessibilityRoots().none { it.windowId == preview.windowId }) return
                    SystemClock.sleep(25)
                } while (SystemClock.uptimeMillis() < deadline)
                fail("Excerpt preview did not close")
            }
            choosePreviewAction(android.R.id.button2)
            assertNull(chooser.get())

            choosePreviewAction(android.R.id.button1)
            await("Android receives a chooser request") { chooser.get() != null }
            @Suppress("DEPRECATION")
            val send = checkNotNull(chooser.get()?.getParcelableExtra<Intent>(Intent.EXTRA_INTENT))
            assertEquals(Intent.ACTION_SEND, send.action)
            assertEquals("text/plain", send.type)
            assertEquals(expected, send.getStringExtra(Intent.EXTRA_TEXT))
            assertFalse(send.hasExtra(Intent.EXTRA_STREAM))
            assertNull(send.data)
            assertEquals(0, send.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION)
            send.clipData?.let { clip ->
                for (index in 0 until clip.itemCount) {
                    assertNull(clip.getItemAt(index).uri)
                    assertNull(clip.getItemAt(index).intent)
                }
            }
        } finally {
            instrumentation.removeMonitor(monitor)
            runBlocking { application.useStore { setPurposeConsent("share", previousShare) } }
        }
    }

    fun testMissingQuestionOriginalRemovesTheUnsupportedCitation() {
        val token = "lostcitation" + UUID.randomUUID().toString().take(8)
        val original = runBlocking {
            application.useStore {
                val before = originalFiles()
                saveNote("Synthetic citation $token")
                (originalFiles() - before).single()
            }
        }
        launch()
        enterQuery(token)
        click(R.id.question_submit)
        await("the question shows its original link") { view(R.id.question_open_original)?.isShown == true }
        assertTrue(original.delete())
        click(R.id.question_open_original)
        await("the unsupported citation is removed without offering it for share") {
            view(R.id.question_open_original) == null &&
                view(R.id.share_original_excerpt)?.isShown != true &&
                (view(R.id.memory_status) as? TextView)?.text?.toString() == screen.getString(R.string.original_unavailable)
        }
    }

    fun testPendingSearchUsesCurrentScopeAtStoreRead() {
        val fixture = pair()
        launch()
        withStoreHeld {
            startSearch(fixture.term)
            selectSearch(MINE)
            await("Mine search scope before Store read") { scopeIs(MINE) }
        }
        await("pending keyword search shows only current Mine cards") {
            searchCard(fixture.mine) != null && searchCard(fixture.saved) == null
        }
    }

    fun testFeedScopeSwitchRestartsPagingWhilePriorPageIsPending() {
        val token = "pages" + UUID.randomUUID().toString().replace("-", "")
        val (oldest, recent) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val mine = (0..128).map { saveNote("$token personal $it", timestamp = time + it) }
                val saved = saveNote("$token reading", reference = true, timestamp = time + mine.size)
                mine.first() to saved
            }
        }
        launch()
        click(R.id.memory_tab)
        await("All first page does not include the oldest Mine row") {
            row(recent) != null && row(oldest) == null && view(R.id.memory_feed_older)?.isShown == true
        }
        val storeLock = storeTransactionLock()
        storeLock.withLock {
            click(R.id.memory_feed_older)
            await("All older-page request reaches the Store before switching scope") { storeLock.hasQueuedThreads() }
            selectFeed(SAVED)
        }
        await("late All page does not replace the Saved first page") {
            row(recent) != null && row(oldest) == null && view(R.id.memory_feed_older)?.isShown != true
        }
        selectFeed(MINE)
        await("Mine starts on its own first page") {
            row(recent) == null && row(oldest) == null && view(R.id.memory_feed_older)?.isShown == true
        }
        click(R.id.memory_feed_older)
        await("Mine older page adds the oldest Mine row") {
            row(recent) == null && row(oldest) != null && view(R.id.memory_feed_older)?.isShown != true
        }
    }

    private fun storeTransactionLock(): ReentrantLock = runBlocking {
        application.useStore {
            val store = AppServices::class.java.getDeclaredField("store").apply { isAccessible = true }.get(this)
            ProtectedStore::class.java.getDeclaredField("lock").apply { isAccessible = true }.get(store) as ReentrantLock
        }
    }

    fun testLatestAndQuestionIgnoreKeywordAndFeedScopes() {
        val fixture = pair()
        launch()
        click(R.id.memory_tab)
        selectFeed(MINE)
        await("Mine feed excludes the latest reading") { row(fixture.mine) != null && row(fixture.saved) == null }
        click(R.id.capture_tab)
        click(R.id.latest_open_original)
        await("latest opens the saved reading outside Mine feed") { contains(view(R.id.feed_text_original), fixture.savedBody) }
        click(R.id.feed_close_original)
        enterQuery("Reading ${fixture.term}")
        selectSearch(MINE)
        click(R.id.question_submit)
        await("question includes the reading outside Mine keyword scope") {
            contains(view(R.id.question_local_results), fixture.savedBody.take(36))
        }
    }

    fun testLateCorrectedVersionKeepsNewFeedRow() = originalRefusal(correct = true, checkOldSearch = false)

    fun testLateRevokedSourceClearsCurrentPreviews() = originalRefusal(correct = false, checkOldSearch = true)

    /** The correction lands after the new scope already listed the previous version, so only the late refusal reports it. */
    fun testLateStaleOriginalAfterScopeSwitchShowsCurrentVersion() =
        originalRefusal(correct = true, checkOldSearch = true, correctAfterSwitch = true)

    private fun originalRefusal(correct: Boolean, checkOldSearch: Boolean, correctAfterSwitch: Boolean = false) {
        val token = "orig" + UUID.randomUUID().toString().take(8)
        val body = "$token previous material"
        val otherBody = "$token retained material"
        val newBody = "$token corrected material"
        val (target, other) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val other = saveNote(otherBody, timestamp = time - 1)
                checkNotNull(currentRecord(saveNote(body, timestamp = time))) to other
            }
        }
        if (!correct) {
            // On the local route a question lists every local match. A ready on-device model lists only the originals
            // its plan cites, so the preview of the revoked source would depend on the model's choice; keep it off.
            application.configureVoiceQuestions(AndroidVoiceQuestions(online = { false }, textDevice = { null }) { null })
        }
        launch()
        if (!correct) {
            enterQuery(token)
            click(R.id.question_submit)
            await("the source is in the Question's local originals before revoke") {
                contains(view(R.id.question_local_results), body)
            }
        }
        startSearch(token)
        await("both All search previews") { contains(searchCard(target.id), body) && contains(searchCard(other), otherBody) }
        click(R.id.memory_tab)
        await("both All feed rows") { row(target.id)?.isEnabled == true && row(other) != null }
        val held = FeedReadFixture(target.id)
        application.feedRead = held
        try {
            onMain { row(target.id)?.performClick() }
            runBlocking { withTimeout(10_000) { held.started.await() } }
            if (correct && !correctAfterSwitch) runBlocking { application.useStore { correctRecord(target, newBody) } }
            var previous: View? = null
            onMain { previous = row(target.id) }
            selectFeed(MINE)
            await("Mine feed shows current record before old read releases") {
                row(target.id) !== previous && contains(row(target.id), if (correct && !correctAfterSwitch) newBody else body)
            }
            if (correctAfterSwitch) runBlocking { application.useStore { correctRecord(target, newBody) } }
            if (!correct) revoke(target.id)
            var beforeReleaseFocus: View? = null
            onMain { beforeReleaseFocus = screen.currentFocus }
            held.release.complete(Unit)
            assertEquals(if (correct) "STALE_ORIGINAL" else "ORIGINAL_UNAVAILABLE",
                runBlocking { withTimeout(10_000) { held.refusal.await() } })
            await("old original request completes without opening a detail") {
                row(other)?.isEnabled == true && view(R.id.feed_text_original)?.isShown != true &&
                    view(R.id.feed_original_status)?.isShown != true
            }
            var unchangedFocus = false
            onMain { unchangedFocus = screen.currentFocus === beforeReleaseFocus }
            assertTrue("Off-screen refusal must not move keyboard focus", unchangedFocus)
            if (correct) {
                await("late version mismatch preserves the corrected feed row") { contains(row(target.id), newBody) }
                await("latest card keeps the corrected record") { contains(view(R.id.latest_record), newBody) }
            } else {
                var stale = emptyList<String>()
                onMain {
                    stale = listOfNotNull(
                        "feed".takeIf { row(target.id) != null },
                        "latest".takeIf { contains(view(R.id.latest_record), body) },
                        "search".takeIf { contains(searchCard(target.id), body) },
                        "question".takeIf { contains(view(R.id.question_local_results), body) },
                    )
                }
                assertEquals("Late confirmed revoke must clear the source from feed, latest, search and Question", emptyList<String>(), stale)
            }
            click(R.id.capture_tab)
            if (checkOldSearch && correct) await("the excerpt of the previous version leaves the current search") {
                searchCard(target.id) == null && contains(searchCard(other), otherBody)
            }
            if (checkOldSearch && !correct) await("old excerpt is absent from the current search") {
                !contains(searchCard(target.id), body) && contains(searchCard(other), otherBody)
            }
            if (checkOldSearch && !correct) {
                assertTrue("Old excerpt is absent from accessibility", instrumentation.uiAutomation.rootInActiveWindow
                    ?.findAccessibilityNodeInfosByText(body)?.isEmpty() == true)
            }
        } finally {
            application.feedRead = null
            held.release.complete(Unit)
        }
    }

    fun testLateIntegrityRefusalAfterScopeSwitchKeepsCurrentPreviews() = unchangedRefusal("ORIGINAL_INTEGRITY_FAILED")

    fun testLateSameVersionStaleRefusalAfterScopeSwitchKeepsCurrentPreviews() = unchangedRefusal("STALE_ORIGINAL")

    /** A late refusal whose source the Store still holds at the refused version changes nothing in the new scope. */
    private fun unchangedRefusal(code: String) {
        val token = "keep" + UUID.randomUUID().toString().take(8)
        val body = "$token unchanged material"
        val otherBody = "$token retained material"
        val (target, other) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val other = saveNote(otherBody, timestamp = time - 1)
                saveNote(body, timestamp = time) to other
            }
        }
        launch()
        startSearch(token)
        await("both All search previews") { contains(searchCard(target), body) && contains(searchCard(other), otherBody) }
        click(R.id.memory_tab)
        await("both All feed rows") { row(target)?.isEnabled == true && row(other) != null }
        val held = FeedReadFixture(target, failWith = code)
        application.feedRead = held
        try {
            var previous: View? = null
            onMain { previous = row(target); previous?.performClick() }
            runBlocking { withTimeout(10_000) { held.started.await() } }
            selectFeed(MINE)
            await("Mine feed lists the same version before the old request releases") {
                row(target) != null && row(target) !== previous && contains(row(target), body)
            }
            var mineRow: View? = null
            onMain { mineRow = row(target) }
            held.release.complete(Unit)
            assertEquals(code, runBlocking { withTimeout(10_000) { held.refusal.await() } })
            await("old original request completes without opening a detail") {
                row(other)?.isEnabled == true && view(R.id.feed_text_original)?.isShown != true
            }
            assertSame("The Mine row is neither removed nor reloaded", mineRow, onMainValue { row(target) })
            assertTrue("The latest card keeps the source", onMainValue { contains(view(R.id.latest_record), body) })
            click(R.id.capture_tab)
            await("the search preview stays") { contains(searchCard(target), body) && contains(searchCard(other), otherBody) }
        } finally {
            application.feedRead = null
            held.release.complete(Unit)
        }
    }

    /** A question pinned to a version between the refused and the current one is stale too. */
    fun testLateStaleOriginalClearsQuestionPinnedToAnIntermediateVersion() = pinnedIntermediate(revokeAfterSwitch = false)

    /** The source is corrected, then revoked: a late version refusal must withdraw every pinned version of it. */
    fun testLateStaleOriginalAfterRevocationClearsQuestionPinnedToACorrectedVersion() =
        pinnedIntermediate(revokeAfterSwitch = true)

    private fun pinnedIntermediate(revokeAfterSwitch: Boolean) {
        val token = "pin" + UUID.randomUUID().toString().take(8)
        val first = "$token first material"
        val target = runBlocking {
            application.useStore { checkNotNull(currentRecord(saveNote(first, timestamp = System.currentTimeMillis()))) }
        }
        // Keep the local route so the Question lists every local match instead of a model's choice.
        application.configureVoiceQuestions(AndroidVoiceQuestions(online = { false }, textDevice = { null }) { null })
        launch()
        click(R.id.memory_tab)
        await("All feed lists the first version") { row(target.id)?.isEnabled == true && contains(row(target.id), first) }
        runBlocking { application.useStore { correctRecord(target, "$token middle material") } }
        click(R.id.capture_tab)
        enterQuery(token)
        click(R.id.question_submit)
        await("the Question pins the middle version") { contains(view(R.id.question_local_results), token) }
        click(R.id.memory_tab)
        // After a revoke the Store would report the removal first, so the version refusal is synthetic there.
        val held = FeedReadFixture(target.id, failWith = "STALE_ORIGINAL".takeIf { revokeAfterSwitch })
        application.feedRead = held
        try {
            var previous: View? = null
            onMain { previous = row(target.id); previous?.performClick() }
            runBlocking { withTimeout(10_000) { held.started.await() } }
            selectFeed(MINE)
            await("Mine feed lists the middle version") { row(target.id) != null && row(target.id) !== previous }
            if (revokeAfterSwitch) {
                revoke(target.id)
            } else runBlocking {
                application.useStore { correctRecord(checkNotNull(currentRecord(target.id)), "$token last material") }
            }
            held.release.complete(Unit)
            assertEquals("STALE_ORIGINAL", runBlocking { withTimeout(10_000) { held.refusal.await() } })
            if (revokeAfterSwitch) {
                await("the Mine feed no longer lists the revoked source") { row(target.id) == null }
            } else {
                await("the Mine feed shows the last version") { contains(row(target.id), "$token last material") }
            }
            await("the Question pinned to the middle version is withdrawn") {
                !contains(view(R.id.question_local_results), token)
            }
        } finally {
            application.feedRead = null
            held.release.complete(Unit)
        }
    }

    fun testLateSearchOriginalRefusalAfterFeedScopeSwitchClearsPreviews() {
        val token = "sorig" + UUID.randomUUID().toString().take(8)
        val body = "$token previous material"
        val otherBody = "$token retained material"
        val (target, other) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val other = saveNote(otherBody, timestamp = time - 1)
                saveNote(body, timestamp = time) to other
            }
        }
        launch()
        startSearch(token)
        await("both All search previews") { contains(searchCard(target), body) && contains(searchCard(other), otherBody) }
        click(R.id.memory_tab)
        await("both All feed rows") { row(target)?.isEnabled == true && row(other) != null }
        click(R.id.capture_tab)
        val openLabel = screen.getString(R.string.open_original)
        await("the search preview can open its original") {
            descendants(searchCard(target)).lastOrNull { it.isClickable && contains(it, openLabel) }?.isEnabled == true
        }
        val held = FeedReadFixture(target)
        application.evidenceRead = held
        try {
            var clicked = false
            onMain {
                clicked = descendants(searchCard(target)).last { it.isClickable && contains(it, openLabel) }.performClick()
            }
            assertTrue(clicked)
            runBlocking { withTimeout(10_000) { held.started.await() } }
            click(R.id.memory_tab)
            selectFeed(MINE)
            await("Mine feed lists the source before the old request releases") { feedScopeIs(MINE) && row(target) != null }
            revoke(target)
            held.release.complete(Unit)
            assertEquals("ORIGINAL_UNAVAILABLE", runBlocking { withTimeout(10_000) { held.refusal.await() } })
        } finally {
            application.evidenceRead = null
            held.release.complete(Unit)
        }
        await("late search refusal clears the revoked source from the Mine feed", timeoutMs = 20_000) {
            feedScopeIs(MINE) && row(target) == null && row(other)?.isEnabled == true
        }
        click(R.id.capture_tab)
        await("late search refusal clears the revoked source from search and latest") {
            searchCard(target) == null && contains(searchCard(other), otherBody) && !contains(view(R.id.latest_record), body) &&
                view(R.id.feed_text_original)?.isShown != true
        }
        assertTrue("Revoked excerpt is absent from accessibility", instrumentation.uiAutomation.rootInActiveWindow
            ?.findAccessibilityNodeInfosByText(body)?.isEmpty() == true)
    }

    private fun revoke(id: String) {
        ProtectedStore(context, AppServices.OWNER).use { store ->
            store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
            runBlocking {
                coroutineScope {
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
                        scope = this, engine = MemoedEngine.SOURCE, clockDomain = "scope-revoke-test", clock = clock,
                    )
                    val now = clock()
                    val mutation = JSONObject().put("type", "revoke").put("source", source)
                        .put("recordedAtMs", source.getLong("recordedAtMs"))
                    runtime.start(JSONObject().put("runId", runId).put("clockDomain", "scope-revoke-test")
                        .put("startedAtMs", now).put("stopAtMs", now + 120_000).put("mutation", mutation).toString())
                    assertNotNull(runtime.run())
                }
            }
        }
    }
}
