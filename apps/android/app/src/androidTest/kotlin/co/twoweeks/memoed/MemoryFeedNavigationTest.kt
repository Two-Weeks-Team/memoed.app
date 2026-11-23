package co.twoweeks.memoed

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.ScrollView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import example.memoed.MemoedCore
import example.memoed.MemoedEngine
import example.memoed.MemoedRuntime
import example.memoed.MemoedSourceStorePorts
import example.memoed.MemoedStoreJournal
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.util.UUID

@Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
class MemoryFeedNavigationTest : InstrumentationTestCase() {
    private var app: Activity? = null

    private fun launch(): Activity {
        val context = instrumentation.targetContext
        val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        return instrumentation.startActivitySync(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            .also { app = it }
    }

    override fun tearDown() {
        instrumentation.runOnMainSync { app?.finish() }
        super.tearDown()
    }

    fun testOnePageRevocationRemovesPreviewAndMovesFocus() {
        val screen = launch()
        val application = screen.application as MemoedApplication
        val token = "revokedpreview" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic $token foreground body"
        val note = screen.findViewById<TextView>(R.id.note_input)
        val save = screen.findViewById<View>(R.id.save_note)
        await("save control ready") { note.isEnabled }
        instrumentation.runOnMainSync { note.text = body }
        click(screen, R.id.save_note)
        await("normal note save completed") { note.text.isEmpty() && note.isEnabled && save.isEnabled }
        val (revoked, neighbor, count) = runBlocking {
            application.useStore {
                val page = feedPage()
                assertNull(page.next)
                assertTrue(page.records.size in 1 until 128)
                val record = page.records.single { it.preview == body }
                val index = page.records.indexOf(record)
                val neighbor = page.records.getOrNull(index + 1) ?: page.records.getOrNull(index - 1)
                Triple(record.id, neighbor?.id, page.records.size)
            }
        }
        instrumentation.sendStatus(0, Bundle().apply { putInt("one-page-rows-before-revoke", count) })
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val older = screen.findViewById<View>(R.id.memory_feed_older)
        val root = screen.window.decorView
        fun occurrences(view: View): Int =
            (if ((view as? TextView)?.text?.contains(body) == true) 1 else 0) +
                (if (view is ViewGroup) (0 until view.childCount).sumOf { occurrences(view.getChildAt(it)) } else 0)
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        fun dialogNode(id: String) = automation.rootInActiveWindow
            ?.findAccessibilityNodeInfosByViewId("${screen.packageName}:id/$id")?.firstOrNull()
        instrumentation.runOnMainSync { screen.findViewById<TextView>(R.id.memory_query).text = token }
        click(screen, R.id.search_memories)
        await("one visible page with the original preview") {
            rows.childCount == count && !older.isShown && rows.findViewWithTag<View>(revoked)?.isEnabled == true &&
                screen.findViewById<TextView>(R.id.memory_result)?.text?.contains(body) == true
        }
        instrumentation.runOnMainSync {
            assertEquals(2, occurrences(root))
            val excerpt = screen.findViewById<View>(R.id.memory_result)
            excerpt.requestRectangleOnScreen(Rect(0, 0, excerpt.width, excerpt.height), true)
        }
        instrumentation.waitForIdleSync()
        assertEquals(body, dialogNode("memory_result")?.text?.toString())
        instrumentation.runOnMainSync {
            val row = checkNotNull(rows.findViewWithTag<View>(revoked))
            row.requestRectangleOnScreen(Rect(0, 0, row.width, row.height), true)
        }
        instrumentation.waitForIdleSync()
        revokeFromAnotherStore(screen, revoked)
        val staleNodes = checkNotNull(automation.rootInActiveWindow).findAccessibilityNodeInfosByText(body)
        val staleRow = staleNodes.single { it.isClickable }
        assertTrue(staleRow.performAction(AccessibilityNodeInfo.ACTION_CLICK))
        val notice = screen.getString(R.string.original_unavailable)
        val end = SystemClock.uptimeMillis() + 10_000
        while (dialogNode("feed_original_status")?.text?.toString() != notice && SystemClock.uptimeMillis() < end) {
            SystemClock.sleep(25)
        }
        assertEquals(notice, dialogNode("feed_original_status")?.text?.toString())
        assertNull(dialogNode("feed_text_original"))
        instrumentation.runOnMainSync {
            assertEquals(count - 1, rows.childCount)
            assertEquals(0, occurrences(root))
        }
        assertTrue(checkNotNull(dialogNode("feed_close_original")).performAction(AccessibilityNodeInfo.ACTION_CLICK))
        await("revoked row removed and focus returned to the timeline") {
            val focus = screen.currentFocus
            rows.hasWindowFocus() && rows.findViewWithTag<View>(revoked) == null && if (neighbor != null) {
                focus != null && focus === rows.findViewWithTag<View>(neighbor)
            } else {
                focus?.parent === rows.parent && (focus as? TextView)?.text?.toString() ==
                    screen.getString(R.string.memory_feed_title)
            }
        }
        instrumentation.runOnMainSync {
            assertFalse(older.isShown)
            assertEquals(0, occurrences(root))
        }
        val nodes = checkNotNull(automation.rootInActiveWindow)
        assertEquals(0, nodes.findAccessibilityNodeInfosByText(body).size)
    }

    fun testRefusalWhilePreparingInvalidatesFeedAndSearchBeforeReturning() {
        refuseWhileAway(backgrounded = false)
    }

    fun testRefusalWhileBackgroundedInvalidatesFeedAndSearchBeforeResuming() {
        refuseWhileAway(backgrounded = true)
    }

    fun testLatestRefusalRemovesFeedSearchAndOpenQuestionOriginal() {
        refuseFromShortcut(OriginalEntry.LATEST)
    }

    fun testLatestOriginalRetryAfterCorrectionClearsUnavailableNotice() {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "latestretry" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic original $token"
        val corrected = "Synthetic corrected $token"
        val other = "Synthetic unrelated $token"
        val (evidence, otherId) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val otherId = saveNote(other, timestamp = time - 1)
                val id = saveNote(body, timestamp = time)
                search(token).cards.single { it.sourceId == id } to otherId
            }
        }
        val screen = launch()
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val latest = screen.findViewById<View>(R.id.latest_open_original)
        val quote = screen.findViewById<TextView>(R.id.latest_text_original)
        val notice = screen.findViewById<TextView>(R.id.latest_original_status)
        val close = screen.findViewById<View>(R.id.latest_close_original)
        val unavailable = screen.getString(R.string.original_unavailable)
        val automation = instrumentation.uiAutomation
        fun reveal(view: View) {
            instrumentation.runOnMainSync {
                view.requestRectangleOnScreen(Rect(0, 0, view.width, view.height), true)
            }
            instrumentation.waitForIdleSync()
        }
        fun nodes(text: String) = checkNotNull(automation.rootInActiveWindow).findAccessibilityNodeInfosByText(text)
        fun preview(id: String) = rows.findViewWithTag<TextView>(id)?.text.toString()

        await("latest shortcut and both original previews") {
            latest.isShown && preview(evidence.sourceId).contains(body) && preview(otherId).contains(other)
        }
        runBlocking { application.useStore { correct(evidence, corrected) } }
        click(screen, R.id.latest_open_original)
        await("stale latest open refused and corrected card refreshed") {
            notice.isShown && notice.text.toString() == unavailable && !quote.isShown && latest.isShown &&
                preview(evidence.sourceId).contains(corrected)
        }
        reveal(notice)
        assertEquals(1, nodes(unavailable).size)

        click(screen, R.id.latest_open_original)
        await("retried latest shows the saved original") { quote.isShown && quote.text.toString() == body }
        instrumentation.runOnMainSync {
            assertFalse(notice.isShown)
            assertTrue(preview(otherId).contains(other))
        }
        reveal(quote)
        assertTrue(nodes(body).isNotEmpty())
        assertEquals(0, nodes(unavailable).size)
        lateinit var otherRow: View
        instrumentation.runOnMainSync { otherRow = checkNotNull(rows.findViewWithTag(otherId)) }
        reveal(otherRow)
        assertTrue(nodes(other).isNotEmpty())

        click(screen, R.id.latest_close_original)
        await("normal latest Close clears the original and leaves the shortcut available") {
            !quote.isShown && quote.text.isEmpty() && !notice.isShown && !close.isShown && latest.isShown
        }
    }

    fun testSearchRefusalRemovesFeedLatestAndSearchButKeepsAnotherOriginal() {
        refuseFromShortcut(OriginalEntry.SEARCH)
    }

    fun testQuestionRefusalRemovesFeedLatestSearchAndQuestionOriginal() {
        refuseFromShortcut(OriginalEntry.QUESTION)
    }

    private enum class OriginalEntry(val noticeId: Int) {
        LATEST(R.id.latest_original_status), SEARCH(R.id.memory_status), QUESTION(R.id.question_original_status)
    }

    private fun refuseFromShortcut(entry: OriginalEntry) {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "shortcut" + UUID.randomUUID().toString().replace("-", "")
        val oldToken = "revoked$token"
        val otherToken = "retained$token"
        val body = "Synthetic $token $oldToken protected original"
        val otherBody = "Synthetic $token $otherToken unrelated original"
        val (id, otherId) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val other = saveNote(otherBody, timestamp = time - 1)
                saveNote(body, timestamp = time) to other
            }
        }
        val screen = launch()
        val root = screen.window.decorView
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val latestButton = screen.findViewById<View>(R.id.latest_open_original)
        val latestQuote = screen.findViewById<TextView>(R.id.latest_text_original)
        val questionQuote = screen.findViewById<TextView>(R.id.question_original)
        val search = screen.findViewById<View>(R.id.search_memories)
        val automation = instrumentation.uiAutomation
        fun textViews(view: View): List<TextView> = when (view) {
            is ViewGroup -> (0 until view.childCount).flatMap { textViews(view.getChildAt(it)) }
            is TextView -> listOf(view)
            else -> emptyList()
        }
        fun excerpt(text: String) = textViews(root).single { it.tag != null && it.text.toString() == text }
        fun reveal(view: View) {
            instrumentation.runOnMainSync {
                view.requestRectangleOnScreen(Rect(0, 0, view.width, view.height), true)
            }
            instrumentation.waitForIdleSync()
        }
        fun nodes(text: String) = checkNotNull(automation.rootInActiveWindow)
            .findAccessibilityNodeInfosByText(text)

        await("search controls ready") { search.isEnabled }
        instrumentation.runOnMainSync { screen.findViewById<TextView>(R.id.memory_query).text = token }
        click(screen, R.id.search_memories)
        await("both search excerpts and feed rows") {
            textViews(root).any { it.text.toString() == body } &&
                textViews(root).any { it.text.toString() == otherBody } &&
                rows.findViewWithTag<View>(id)?.isEnabled == true && rows.findViewWithTag<View>(otherId) != null
        }
        lateinit var oldExcerpt: TextView
        lateinit var oldSearchOriginal: View
        instrumentation.runOnMainSync {
            oldExcerpt = excerpt(body)
            val results = oldExcerpt.parent as ViewGroup
            oldSearchOriginal = results.getChildAt(results.indexOfChild(oldExcerpt) + 1)
        }
        reveal(oldExcerpt)
        assertTrue(nodes(body).isNotEmpty())
        click(screen, R.id.latest_open_original)
        await("latest original") { latestQuote.isShown && latestQuote.text.toString() == body && search.isEnabled }
        if (entry == OriginalEntry.QUESTION) {
            reveal(latestQuote)
            assertTrue(nodes(oldToken).isNotEmpty())
            lateinit var oldRow: View
            instrumentation.runOnMainSync { oldRow = rows.findViewWithTag(id) }
            reveal(oldRow)
            assertTrue(nodes(oldToken).isNotEmpty())
        }
        val questionInput = screen.findViewById<TextView>(R.id.question_input)
        val questionSubmit = screen.findViewById<View>(R.id.question_submit)
        val keepsQuestionOriginal = entry == OriginalEntry.SEARCH
        val questionPassage = if (keepsQuestionOriginal) otherToken else oldToken
        instrumentation.runOnMainSync { questionInput.text = questionPassage }
        click(screen, R.id.question_submit)
        await("saved question with local result") {
            questionSubmit.isEnabled && screen.findViewById<View>(R.id.question_open_original)?.isEnabled == true
        }
        click(screen, R.id.question_open_original)
        await("open question original") { questionQuote.isShown && questionQuote.text.toString() == questionPassage }
        if (entry == OriginalEntry.QUESTION) {
            click(screen, R.id.question_close_original)
            await("normal question Close clears the passage") {
                !questionQuote.isShown && questionQuote.text.isEmpty() &&
                    screen.findViewById<View>(R.id.question_open_original).isShown
            }
            click(screen, R.id.question_open_original)
            await("reopened question original") { questionQuote.isShown && questionQuote.text.toString() == oldToken }
        }
        reveal(questionQuote)
        assertTrue(nodes(questionPassage).isNotEmpty())

        revokeFromAnotherStore(screen, id)
        when (entry) {
            OriginalEntry.LATEST -> click(screen, R.id.latest_open_original)
            OriginalEntry.SEARCH -> instrumentation.runOnMainSync { oldSearchOriginal.performClick() }
            OriginalEntry.QUESTION -> click(screen, R.id.question_open_original)
        }
        val notice = screen.findViewById<TextView>(entry.noticeId)
        await("revocation removes old text and reports unavailable") {
            notice.isShown && notice.text.toString() == screen.getString(R.string.original_unavailable) &&
                search.isEnabled && rows.findViewWithTag<View>(id) == null &&
                rows.findViewWithTag<View>(otherId) != null && textViews(root).none { it.text.contains(oldToken) }
        }
        lateinit var otherExcerpt: TextView
        lateinit var otherRow: View
        instrumentation.runOnMainSync {
            assertTrue(latestQuote.text.isEmpty())
            assertEquals(keepsQuestionOriginal, questionQuote.isShown)
            assertEquals(if (keepsQuestionOriginal) otherToken else "", questionQuote.text.toString())
            otherExcerpt = excerpt(otherBody)
            otherRow = rows.findViewWithTag(otherId)
        }
        for (view in listOf(notice, latestButton, questionQuote, otherExcerpt, otherRow).filter { it.isShown }) {
            reveal(view)
            assertEquals(0, nodes(oldToken).size)
            if (view === otherExcerpt || view === otherRow) assertTrue(nodes(otherBody).isNotEmpty())
        }
    }

    private fun refuseWhileAway(backgrounded: Boolean) {
        val screen = launch()
        val application = screen.application as NavigationTestApplication
        val token = "refused" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic $token protected body"
        val newerBody = "Synthetic replacement " + UUID.randomUUID()
        val id = runBlocking { application.useStore { saveNote(body) } }
        val root = screen.window.decorView
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val scroll = screen.findViewById<ScrollView>(R.id.memory_scroll)
        val query = screen.findViewById<TextView>(R.id.memory_query)
        val search = screen.findViewById<View>(R.id.search_memories)
        val automation = instrumentation.uiAutomation
        fun countBody(view: View): Int =
            (if ((view as? TextView)?.text?.contains(body) == true) 1 else 0) +
                (if (view is ViewGroup) (0 until view.childCount).sumOf { countBody(view.getChildAt(it)) } else 0)
        await("search ready") { search.isEnabled }
        instrumentation.runOnMainSync { query.text = token }
        click(screen, R.id.search_memories)
        await("both feed and search show the old body") {
            rows.findViewWithTag<View>(id)?.isEnabled == true &&
                screen.findViewById<TextView>(R.id.memory_result)?.text?.contains(body) == true &&
                countBody(root) == 2
        }
        val fixture = FeedReadFixture(id)
        application.feedRead = fixture
        try {
            instrumentation.runOnMainSync { assertTrue(checkNotNull(rows.findViewWithTag<View>(id)).performClick()) }
            runBlocking { withTimeout(10_000) { fixture.started.await() } }
            if (backgrounded) {
                ParcelFileDescriptor.AutoCloseInputStream(automation.executeShellCommand("input keyevent KEYCODE_HOME"))
                    .use { it.readBytes() }
                await("Memories is stopped behind Home") { !root.hasWindowFocus() && root.windowVisibility != View.VISIBLE }
            } else {
                instrumentation.runOnMainSync { screen.findViewById<View>(R.id.preparation_tab).performClick() }
                await("Preparation is shown") { root.hasWindowFocus() && !rows.isShown }
            }
            revokeFromAnotherStore(screen, id)
            fixture.release.complete(Unit)
            await("refusal cleared hidden feed and search without a dialog") {
                search.isEnabled && rows.findViewWithTag<View>(id) == null && countBody(root) == 0 &&
                    (backgrounded || root.hasWindowFocus())
            }
            val replacement = runBlocking { application.useStore { saveNote(newerBody) } }
            if (backgrounded) {
                val context = instrumentation.targetContext
                val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            } else {
                instrumentation.runOnMainSync { screen.findViewById<View>(R.id.memory_tab).performClick() }
            }
            await("return reloaded the current feed without revealing revoked text") {
                root.hasWindowFocus() && rows.isShown && rows.findViewWithTag<View>(replacement)?.isEnabled == true &&
                    rows.findViewWithTag<View>(id) == null && countBody(root) == 0
            }
            instrumentation.runOnMainSync {
                val row = checkNotNull(rows.findViewWithTag<View>(replacement))
                val rectangle = Rect(0, 0, row.width, row.height)
                scroll.offsetDescendantRectToMyCoords(row, rectangle)
                scroll.scrollTo(0, rectangle.top)
            }
            instrumentation.waitForIdleSync()
            val nodes = checkNotNull(automation.rootInActiveWindow)
            assertTrue(nodes.findAccessibilityNodeInfosByText(newerBody).isNotEmpty())
            assertEquals(0, nodes.findAccessibilityNodeInfosByText(body).size)
            assertTrue(nodes.findAccessibilityNodeInfosByText(screen.getString(R.string.original_unavailable)).isEmpty())
        } finally {
            application.feedRead = null
            fixture.release.complete(Unit)
        }
    }

    fun testTimelineRestartsAfterCorrectionAndRevocationThenReturnsToOriginalRow() {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "timelinerecord" + UUID.randomUUID().toString().replace("-", "")
        val original = "Synthetic original $token"
        val (evidence, revoked, olderId) = runBlocking {
            application.useStore {
                val time = System.currentTimeMillis()
                val older = saveNote("Synthetic older timeline original", timestamp = time - 1)
                saveNote(original, timestamp = time)
                val evidence = search(token).cards.single()
                repeat(128) { saveNote("Synthetic timeline fixture ${it + 1}", timestamp = time + 1) }
                val initial = feedPage()
                assertFalse(initial.records.any { it.id == evidence.sourceId })
                assertNotNull(initial.next)
                Triple(evidence, initial.records[1], older)
            }
        }
        val screen = launch()
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val scroll = screen.findViewById<ScrollView>(R.id.memory_scroll)
        fun row(id: String) = rows.findViewWithTag<View>(id)
        fun dialogNode(id: String) = instrumentation.uiAutomation.rootInActiveWindow
            ?.findAccessibilityNodeInfosByViewId("${screen.packageName}:id/$id")?.firstOrNull()
        instrumentation.uiAutomation.serviceInfo = instrumentation.uiAutomation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        fun awaitDialogText(id: String, expected: String) {
            val limit = SystemClock.uptimeMillis() + 10_000
            do {
                if (dialogNode(id)?.text?.toString() == expected) return
                SystemClock.sleep(25)
            } while (SystemClock.uptimeMillis() < limit)
            fail("Timeline original dialog did not show $id")
        }
        fun closeDialog() {
            assertTrue(checkNotNull(dialogNode("feed_close_original")).performAction(AccessibilityNodeInfo.ACTION_CLICK))
        }
        await("128 timeline rows") { rows.childCount == 128 && row(revoked.id)?.isEnabled == true }
        runBlocking { application.useStore { correct(evidence, "Corrected synthetic $token") } }
        revokeFromAnotherStore(screen, revoked.id)
        click(screen, R.id.memory_feed_older)
        await("timeline refreshed rather than appending stale rows") {
            rows.getChildAt(0)?.tag == evidence.sourceId && row(revoked.id) == null
        }
        val selection = runBlocking {
            application.useStore { feedPage().records.first { it.id == evidence.sourceId } }
        }
        assertEquals("Corrected synthetic $token", selection.preview)
        assertTrue(selection.recordedAtMs > revoked.recordedAtMs)
        instrumentation.runOnMainSync { assertTrue(checkNotNull(row(selection.id)).performClick()) }
        awaitDialogText("feed_text_original", original)
        closeDialog()
        await("corrected row original dialog closed") { row(selection.id)?.hasFocus() == true }
        click(screen, R.id.memory_feed_older)
        await("older row on page two") { row(olderId)?.isEnabled == true }
        val identity = checkNotNull(row(olderId))
        val loadedCount = rows.childCount
        for (back in listOf(false, true)) {
            var offset = 0
            var top = 0
            instrumentation.runOnMainSync {
                val relative = android.graphics.Rect()
                identity.getDrawingRect(relative)
                scroll.offsetDescendantRectToMyCoords(identity, relative)
                scroll.scrollTo(0, relative.top - 30)
                offset = scroll.scrollY
                top = IntArray(2).also(identity::getLocationOnScreen)[1]
                assertTrue(offset > 0)
                assertTrue(identity.performClick())
            }
            awaitDialogText("feed_text_original", "Synthetic older timeline original")
            if (back) instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK) else closeDialog()
            await("opener gets focus after closing with back=$back") { identity.hasWindowFocus() && identity.hasFocus() }
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync {
                assertSame(identity, row(olderId))
                assertEquals(loadedCount, rows.childCount)
                assertEquals(offset.toDouble(), scroll.scrollY.toDouble(), 2.0)
                assertEquals(top.toDouble(), IntArray(2).also(identity::getLocationOnScreen)[1].toDouble(), 2.0)
            }
        }
    }

    private fun click(screen: Activity, id: Int) {
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(id).performClick()) }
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

    private fun revokeFromAnotherStore(screen: Activity, id: String) {
        ProtectedStore(screen.applicationContext, AppServices.OWNER).use { store ->
            store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
            runBlocking { revoke(store, id) }
        }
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
