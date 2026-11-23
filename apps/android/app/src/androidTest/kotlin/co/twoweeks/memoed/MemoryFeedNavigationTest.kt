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

    private fun recordRowCount(rows: ViewGroup): Int =
        (0 until rows.childCount).count { rows.getChildAt(it).tag != null }

    private fun firstRecordRow(rows: ViewGroup): View? =
        (0 until rows.childCount).map(rows::getChildAt).firstOrNull { it.tag != null }

    fun testOnePageRevocationRemovesPreviewAndMovesFocus() {
        val screen = launch()
        val application = screen.application as MemoedApplication
        val token = "revokedpreview" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic $token foreground body"

        await("capture ready") { screen.findViewById<View>(R.id.open_note_composer).isEnabled }
        click(screen, R.id.open_note_composer)
        await("note composer sheet") {
            android.view.inspector.WindowInspector.getGlobalWindowViews().any {
                it.findViewById<View>(R.id.note_input) != null
            }
        }
        instrumentation.runOnMainSync {
            val win = android.view.inspector.WindowInspector.getGlobalWindowViews().asReversed()
                .first { it.findViewById<View>(R.id.note_input) != null }
            win.findViewById<TextView>(R.id.note_input).text = body
            assertTrue(win.findViewById<View>(R.id.save_note).performClick())
        }
        await("note saved via UI") {
            screen.findViewById<TextView>(R.id.memory_status).text.toString() == screen.getString(R.string.note_saved) &&
                screen.findViewById<View>(R.id.open_note_composer).isEnabled
        }

        // Open Capture search so both search result AND feed row hold previews before revocation
        val root = screen.window.decorView
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val older = screen.findViewById<View>(R.id.memory_feed_older)
        val query = screen.findViewById<TextView>(R.id.memory_query)

        instrumentation.runOnMainSync {
            query.requestFocus()
            query.text = token
        }
        await("search button ready") { screen.findViewById<View>(R.id.search_memories).isEnabled }
        click(screen, R.id.search_memories)
        await("search shows preview") {
            screen.findViewById<TextView>(R.id.memory_result)?.text?.contains(body) == true
        }

        // Switch to Memories tab
        click(screen, R.id.memory_tab)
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
        await("one visible page with the original preview") {
            recordRowCount(rows) == count && !older.isShown && rows.findViewWithTag<View>(revoked)?.isEnabled == true
        }

        fun occurrences(view: View): Int =
            (if ((view as? TextView)?.text?.contains(body) == true) 1 else 0) +
                (if (view is ViewGroup) (0 until view.childCount).sumOf { occurrences(view.getChildAt(it)) } else 0)

        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        instrumentation.runOnMainSync {
            val row = checkNotNull(rows.findViewWithTag<View>(revoked))
            row.requestRectangleOnScreen(Rect(0, 0, row.width, row.height), true)
        }
        instrumentation.waitForIdleSync()

        revokeFromAnotherStore(screen, revoked)
        instrumentation.runOnMainSync {
            assertTrue(checkNotNull(rows.findViewWithTag<View>(revoked)).performClick())
        }
        val notice = screen.getString(R.string.original_unavailable)
        await("unavailable detail shown and revoked body purged everywhere") {
            screen.findViewById<TextView>(R.id.feed_original_status)?.let {
                it.isShown && it.text.toString() == notice
            } == true &&
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                recordRowCount(rows) == count - 1 &&
                occurrences(root) == 0
        }

        click(screen, R.id.feed_close_original)
        await("revoked row removed and focus returned to the timeline") {
            val focus = screen.currentFocus
            rows.isShown && rows.hasWindowFocus() && rows.findViewWithTag<View>(revoked) == null && if (neighbor != null) {
                focus != null && focus === rows.findViewWithTag<View>(neighbor)
            } else {
                focus != null && (focus as? TextView)?.text?.toString() == screen.getString(R.string.memory_feed_title)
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

    fun testLatestRefusalRemovesFeedSearchAndQuestionPreview() {
        refuseFromShortcut(OriginalEntry.LATEST)
    }

    fun testSearchRefusalRemovesFeedLatestAndSearchPreview() {
        refuseFromShortcut(OriginalEntry.SEARCH)
    }

    fun testQuestionRefusalRemovesFeedLatestSearchAndQuestionPreview() {
        refuseFromShortcut(OriginalEntry.QUESTION)
    }

    private enum class OriginalEntry { LATEST, SEARCH, QUESTION }

    private fun refuseFromShortcut(entry: OriginalEntry) {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "shortcut" + UUID.randomUUID().toString().replace("-", "")
        val oldToken = "revoked$token"
        val secretBody = "secretbody$token"
        val otherToken = "retained$token"
        val body = "Synthetic $token $oldToken $secretBody protected original"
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
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
        fun textViews(view: View): List<TextView> = when (view) {
            is ViewGroup -> (0 until view.childCount).flatMap { textViews(view.getChildAt(it)) }
            is TextView -> listOf(view)
            else -> emptyList()
        }

        await("capture ready") { screen.findViewById<View>(R.id.open_note_composer).isEnabled }
        // Populate saved question matching oldToken
        instrumentation.runOnMainSync {
            val q = screen.findViewById<TextView>(R.id.memory_query)
            q.requestFocus()
            q.text = oldToken
        }
        await("ask button enabled") { screen.findViewById<View>(R.id.question_submit).isEnabled }
        click(screen, R.id.question_submit)
        await("question saved with local original link") {
            screen.findViewById<View>(R.id.question_open_original)?.isShown == true
        }

        // Populate search results containing both records (for SEARCH)
        if (entry == OriginalEntry.SEARCH) {
            instrumentation.runOnMainSync {
                val q = screen.findViewById<TextView>(R.id.memory_query)
                q.requestFocus()
                q.text = token
            }
            await("search enabled") { screen.findViewById<View>(R.id.search_memories).isEnabled }
            click(screen, R.id.search_memories)
            await("search results show revoked target") {
                textViews(root).any { it.text.contains(secretBody) } &&
                    textViews(root).any { it.text.contains(otherToken) }
            }
        }

        // Verify feed loaded both records
        await("feed holds both records") {
            rows.findViewWithTag<View>(id) != null && rows.findViewWithTag<View>(otherId) != null
        }

        // Revoke target source from an independent ProtectedStore instance
        revokeFromAnotherStore(screen, id)

        when (entry) {
            OriginalEntry.LATEST -> click(screen, R.id.latest_open_original)
            OriginalEntry.SEARCH -> {
                val openText = screen.getString(R.string.open_original)
                instrumentation.runOnMainSync {
                    val card = checkNotNull(screen.findViewById<ViewGroup>(R.id.capture_scroll).findViewWithTag<ViewGroup>(id))
                    fun findOpenButton(v: View): View? {
                        if (v is TextView && v.text.toString() == openText) {
                            var p: View? = v
                            while (p != null && !p.isClickable) p = p.parent as? View
                            return p
                        }
                        if (v is ViewGroup) {
                            for (i in 0 until v.childCount) findOpenButton(v.getChildAt(i))?.let { return it }
                        }
                        return null
                    }
                    val btn = checkNotNull(findOpenButton(card))
                    assertTrue(btn.performClick())
                }
            }
            OriginalEntry.QUESTION -> click(screen, R.id.question_open_original)
        }

        val expectedNotice = screen.getString(R.string.original_unavailable)
        await("refusal purges revoked source from feed, latest, search, and question without leaking text") {
            val noticeVisible = if (entry == OriginalEntry.LATEST) {
                screen.findViewById<TextView>(R.id.feed_original_status)?.let {
                    it.isShown && it.text.toString() == expectedNotice
                } == true
            } else {
                screen.findViewById<TextView>(R.id.memory_status)?.text?.toString() == expectedNotice
            }
            noticeVisible &&
                rows.findViewWithTag<View>(id) == null &&
                rows.findViewWithTag<View>(otherId) != null &&
                textViews(root).none { it.text.contains(secretBody) } &&
                screen.findViewById<View>(R.id.question_open_original) == null
        }
        if (entry == OriginalEntry.LATEST) {
            click(screen, R.id.feed_close_original)
            await("latest card refreshed to remaining record") {
                screen.findViewById<View>(R.id.latest_open_original)?.isShown == true &&
                    textViews(root).none { it.text.contains(secretBody) }
            }
        }
        val nodes = checkNotNull(automation.rootInActiveWindow)
        assertEquals(0, nodes.findAccessibilityNodeInfosByText(secretBody).size)
    }

    private fun refuseWhileAway(backgrounded: Boolean) {
        val application = instrumentation.targetContext.applicationContext as NavigationTestApplication
        val token = "refused" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic $token protected body"
        val newerBody = "Synthetic replacement " + UUID.randomUUID()
        val id = runBlocking { application.useStore { saveNote(body) } }
        val screen = launch()
        val root = screen.window.decorView
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val scroll = screen.findViewById<ScrollView>(R.id.memory_scroll)
        val query = screen.findViewById<TextView>(R.id.memory_query)
        val search = screen.findViewById<View>(R.id.search_memories)
        val automation = instrumentation.uiAutomation

        fun countBody(view: View): Int =
            (if ((view as? TextView)?.text?.contains(body) == true) 1 else 0) +
                (if (view is ViewGroup) (0 until view.childCount).sumOf { countBody(view.getChildAt(it)) } else 0)

        await("capture ready") { screen.findViewById<View>(R.id.open_note_composer).isEnabled }
        instrumentation.runOnMainSync {
            query.requestFocus()
            query.text = token
        }
        await("search button ready") { search.isEnabled }
        click(screen, R.id.search_memories)
        await("search shows old body") {
            screen.findViewById<TextView>(R.id.memory_result)?.text?.contains(body) == true
        }
        click(screen, R.id.memory_tab)
        await("feed shows old body") {
            rows.isShown && rows.findViewWithTag<View>(id)?.isEnabled == true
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
                click(screen, R.id.preparation_tab)
                await("Preparation is shown") { root.hasWindowFocus() && !rows.isShown }
            }
            revokeFromAnotherStore(screen, id)
            fixture.release.complete(Unit)
            await("refusal cleared hidden feed and search without opening original") {
                recordRowCount(rows) == 0 && countBody(root) == 0 &&
                    screen.findViewById<View>(R.id.feed_original_status) == null &&
                    (backgrounded || root.hasWindowFocus())
            }
            val replacement = runBlocking { application.useStore { saveNote(newerBody) } }
            if (backgrounded) {
                val context = instrumentation.targetContext
                val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            } else {
                click(screen, R.id.memory_tab)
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
        click(screen, R.id.memory_tab)
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val scroll = screen.findViewById<ScrollView>(R.id.memory_scroll)
        fun row(id: String) = rows.findViewWithTag<View>(id)

        await("128 timeline rows") { recordRowCount(rows) == 128 && row(revoked.id)?.isEnabled == true }
        runBlocking { application.useStore { correct(evidence, "Corrected synthetic $token") } }
        revokeFromAnotherStore(screen, revoked.id)
        click(screen, R.id.memory_feed_older)
        await("timeline refreshed rather than appending stale rows") {
            firstRecordRow(rows)?.tag == evidence.sourceId && row(revoked.id) == null
        }
        val selection = runBlocking {
            application.useStore { feedPage().records.first { it.id == evidence.sourceId } }
        }
        assertEquals("Corrected synthetic $token", selection.preview)
        assertTrue(selection.recordedAtMs > revoked.recordedAtMs)

        instrumentation.runOnMainSync { assertTrue(checkNotNull(row(selection.id)).performClick()) }
        await("original detail shows untouched original") {
            screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                it.isShown && it.text.toString() == original
            } == true
        }
        click(screen, R.id.feed_close_original)
        await("corrected row original closed and focus restored") {
            rows.isShown && row(selection.id)?.hasFocus() == true
        }

        click(screen, R.id.memory_feed_older)
        await("older row on page two") { row(olderId)?.isEnabled == true }
        val identity = checkNotNull(row(olderId))
        val loadedCount = recordRowCount(rows)
        for (back in listOf(false, true)) {
            var offset = 0
            var top = 0
            instrumentation.runOnMainSync {
                val relative = Rect()
                identity.getDrawingRect(relative)
                scroll.offsetDescendantRectToMyCoords(identity, relative)
                scroll.scrollTo(0, (relative.top - 30).coerceAtLeast(1))
                offset = scroll.scrollY
                top = IntArray(2).also(identity::getLocationOnScreen)[1]
                assertTrue(offset > 0)
                assertTrue(identity.performClick())
            }
            await("older original detail shown") {
                screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                    it.isShown && it.text.toString() == "Synthetic older timeline original"
                } == true
            }
            if (back) instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            else click(screen, R.id.feed_close_original)
            await("opener gets focus after closing with back=$back") {
                rows.isShown && identity.hasWindowFocus() && identity.hasFocus()
            }
            instrumentation.waitForIdleSync()
            instrumentation.runOnMainSync {
                assertSame(identity, row(olderId))
                assertEquals(loadedCount, recordRowCount(rows))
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
