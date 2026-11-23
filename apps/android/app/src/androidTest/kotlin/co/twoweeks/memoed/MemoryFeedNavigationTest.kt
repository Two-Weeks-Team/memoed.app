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

    fun testLatestOriginalRetryAfterCorrectionClearsUnavailableNotice() {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "latestretry" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic original $token"
        val corrected = "Synthetic corrected $token"
        val other = "Synthetic unrelated $token"
        val (evidence, otherId) = runBlocking {
            application.useStore {
                val baseTime = maxOf(
                    System.currentTimeMillis(),
                    (feedPage().records.firstOrNull()?.recordedAtMs ?: 0L) + 10L,
                )
                val otherId = saveNote(other, timestamp = baseTime)
                val id = saveNote(body, timestamp = baseTime + 1)
                search(token).cards.single { it.sourceId == id } to otherId
            }
        }
        val screen = launch()
        enableViewIdReporting()
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val scroll = screen.findViewById<ScrollView>(R.id.memory_scroll)
        val unavailable = screen.getString(R.string.original_unavailable)

        await("latest card and both feed previews loaded") {
            val latest = screen.findViewById<View>(R.id.latest_open_original)
            val idRow = rows.findViewWithTag<View>(evidence.sourceId)
            val otherRow = rows.findViewWithTag<View>(otherId)
            latest != null && latest.isShown && latest.isEnabled &&
                collectTexts(latest).any { it.contains(body) } &&
                idRow != null && collectTexts(idRow).any { it.contains(body) } &&
                otherRow != null && collectTexts(otherRow).any { it.contains(other) }
        }

        runBlocking { application.useStore { correct(evidence, corrected) } }
        click(screen, R.id.latest_open_original)
        await("stale latest refused and feed refreshed with correction") {
            val status = screen.findViewById<TextView>(R.id.feed_original_status)
            val idRow = rows.findViewWithTag<View>(evidence.sourceId)
            val otherRow = rows.findViewWithTag<View>(otherId)
            status != null && status.isShown && status.text.toString() == unavailable &&
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                idRow != null && collectTexts(idRow).any { it.contains(corrected) } &&
                otherRow != null && collectTexts(otherRow).any { it.contains(other) }
        }
        lateinit var statusView: View
        instrumentation.runOnMainSync { statusView = checkNotNull(screen.findViewById(R.id.feed_original_status)) }
        reveal(statusView)
        assertEquals(1, nodes(unavailable).size)
        assertEquals(0, nodes(body).size)

        click(screen, R.id.feed_close_original)
        await("closing refusal returns to Capture with refreshed latest card") {
            val latest = screen.findViewById<View>(R.id.latest_open_original)
            screen.findViewById<View>(R.id.feed_original_status) == null &&
                latest != null && latest.isShown && latest.isEnabled &&
                collectTexts(latest).any { it.contains(corrected) }
        }
        instrumentation.waitForIdleSync()
        assertEquals(0, nodes(unavailable).size)

        click(screen, R.id.latest_open_original)
        await("retried latest opens untouched original without unavailable status") {
            val quote = screen.findViewById<TextView>(R.id.feed_text_original)
            quote != null && quote.isShown && quote.text.toString() == body &&
                screen.findViewById<View>(R.id.feed_original_status) == null
        }
        lateinit var quoteView: View
        instrumentation.runOnMainSync { quoteView = checkNotNull(screen.findViewById(R.id.feed_text_original)) }
        reveal(quoteView)
        assertTrue(nodes(body).isNotEmpty())
        assertEquals(0, nodes(unavailable).size)

        click(screen, R.id.feed_close_original)
        await("closing retried original leaves latest card available without error notice") {
            screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.findViewById<View>(R.id.feed_original_status) == null &&
                screen.findViewById<View>(R.id.latest_open_original)?.isShown == true
        }
        instrumentation.waitForIdleSync()
        assertEquals(0, nodes(unavailable).size)

        click(screen, R.id.memory_tab)
        await("Memories timeline retains unrelated record and corrected entry") {
            rows.isShown &&
                rows.findViewWithTag<View>(otherId)?.isEnabled == true &&
                rows.findViewWithTag<View>(evidence.sourceId)?.let { row ->
                    collectTexts(row).any { it.contains(corrected) }
                } == true
        }
        lateinit var otherRow: View
        instrumentation.runOnMainSync { otherRow = checkNotNull(rows.findViewWithTag(otherId)) }
        scrollToRow(scroll, otherRow)
        assertTrue(nodes(other).isNotEmpty())
        assertEquals(0, nodes(unavailable).size)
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
        val suffix = UUID.randomUUID().toString().replace("-", "").take(6)
        val token = "sc" + UUID.randomUUID().toString().replace("-", "").take(8)
        val secretTag = "rv$suffix"
        val otherTag = "kp$suffix"
        val body = "$secretTag $token body"
        val otherBody = "$otherTag $token body"
        val (id, otherId) = runBlocking {
            application.useStore {
                val baseTime = maxOf(
                    System.currentTimeMillis(),
                    (feedPage().records.firstOrNull()?.recordedAtMs ?: 0L) + 10L,
                )
                val other = saveNote(otherBody, timestamp = baseTime)
                saveNote(body, timestamp = baseTime + 1) to other
            }
        }
        val screen = launch()
        enableViewIdReporting()
        val root = screen.window.decorView
        val captureScroll = screen.findViewById<ScrollView>(R.id.capture_scroll)
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val unavailable = screen.getString(R.string.original_unavailable)
        val openLabel = screen.getString(R.string.open_original)

        await("capture ready") { screen.findViewById<View>(R.id.open_note_composer).isEnabled }

        // Populate saved question:
        // - SEARCH keeps a question linked to the unrelated record (otherId)
        // - LATEST and QUESTION match both id and otherId so refusal removes only id's link
        val questionQuery = if (entry == OriginalEntry.SEARCH) otherTag else token
        instrumentation.runOnMainSync {
            val q = screen.findViewById<TextView>(R.id.memory_query)
            q.requestFocus()
            q.text = questionQuery
        }
        await("ask button enabled") { screen.findViewById<View>(R.id.question_submit).isEnabled }
        click(screen, R.id.question_submit)
        await("question saved with expected local original link(s)") {
            val localBox = screen.findViewById<ViewGroup>(R.id.question_local_results)
            val hasOther = localBox != null && findClickableWithText(localBox, otherTag) != null
            val hasTarget = localBox != null && findClickableWithText(localBox, secretTag) != null
            localBox != null && localBox.isShown && hasOther &&
                (entry == OriginalEntry.SEARCH || hasTarget)
        }

        if (entry == OriginalEntry.QUESTION) {
            lateinit var targetQuestionBtn: View
            instrumentation.runOnMainSync {
                val localBox = checkNotNull(screen.findViewById<ViewGroup>(R.id.question_local_results))
                targetQuestionBtn = checkNotNull(findClickableWithText(localBox, secretTag))
            }
            clickView(targetQuestionBtn)
            await("question original opens verified quote for target source before revocation") {
                screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                    it.isShown && it.text.toString() == token && openedOriginalRecordId(it) == id
                } == true
            }
            lateinit var preRevokeQuote: View
            instrumentation.runOnMainSync { preRevokeQuote = checkNotNull(screen.findViewById(R.id.feed_text_original)) }
            reveal(preRevokeQuote)
            assertTrue(nodes(token).isNotEmpty())
            click(screen, R.id.feed_close_original)
            await("normal close clears opened original and keeps question links") {
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                    screen.findViewById<ViewGroup>(R.id.question_local_results)?.let {
                        it.isShown && findClickableWithText(it, secretTag) != null && findClickableWithText(it, otherTag) != null
                    } == true
            }
        }

        // Populate search results with both records for SEARCH and QUESTION
        // (Latest card is shown on Capture home outside search mode).
        if (entry != OriginalEntry.LATEST) {
            instrumentation.runOnMainSync {
                val q = screen.findViewById<TextView>(R.id.memory_query)
                q.requestFocus()
                q.text = token
            }
            await("search enabled") { screen.findViewById<View>(R.id.search_memories).isEnabled }
            click(screen, R.id.search_memories)
            await("search results show both revoked target and retained record") {
                captureScroll.findViewWithTag<View>(id)?.isShown == true &&
                    captureScroll.findViewWithTag<View>(otherId)?.isShown == true &&
                    textViews(root).any { it.text.contains(secretTag) } &&
                    textViews(root).any { it.text.contains(otherTag) }
            }
        } else {
            await("latest card shows target before revocation") {
                screen.findViewById<View>(R.id.latest_open_original)?.let {
                    it.isShown && it.isEnabled && collectTexts(it).any { text -> text.contains(secretTag) }
                } == true
            }
        }

        await("feed holds both records") {
            rows.findViewWithTag<View>(id) != null && rows.findViewWithTag<View>(otherId) != null
        }

        // Revoke target source from an independent ProtectedStore instance
        revokeFromAnotherStore(screen, id)

        when (entry) {
            OriginalEntry.LATEST -> click(screen, R.id.latest_open_original)
            OriginalEntry.SEARCH -> {
                lateinit var openBtn: View
                instrumentation.runOnMainSync {
                    val card = checkNotNull(captureScroll.findViewWithTag<ViewGroup>(id))
                    openBtn = checkNotNull(findClickableWithText(card, openLabel))
                }
                clickView(openBtn)
            }
            OriginalEntry.QUESTION -> {
                lateinit var targetLink: View
                instrumentation.runOnMainSync {
                    val localBox = checkNotNull(screen.findViewById<ViewGroup>(R.id.question_local_results))
                    targetLink = checkNotNull(findClickableWithText(localBox, secretTag))
                }
                clickView(targetLink)
            }
        }

        await("refusal purges only revoked source while preserving unrelated search card, question link, and feed row") {
            val noticeVisible = if (entry == OriginalEntry.LATEST) {
                screen.findViewById<TextView>(R.id.feed_original_status)?.let {
                    it.isShown && it.text.toString() == unavailable
                } == true
            } else {
                screen.findViewById<TextView>(R.id.memory_status)?.let {
                    it.isShown && it.text.toString() == unavailable
                } == true
            }
            val searchRetained = if (entry == OriginalEntry.LATEST) {
                true
            } else {
                captureScroll.findViewWithTag<View>(id) == null &&
                    captureScroll.findViewWithTag<View>(otherId)?.let {
                        it.isShown && collectTexts(it).any { text -> text.contains(otherBody) }
                    } == true
            }
            val questionRetained = screen.findViewById<ViewGroup>(R.id.question_local_results)?.let { localBox ->
                findClickableWithText(localBox, secretTag) == null &&
                    findClickableWithText(localBox, otherTag) != null
            } == true
            noticeVisible &&
                searchRetained &&
                questionRetained &&
                rows.findViewWithTag<View>(id) == null &&
                rows.findViewWithTag<View>(otherId) != null &&
                textViews(root).none { it.text.contains(secretTag) }
        }

        if (entry == OriginalEntry.LATEST) {
            lateinit var statusView: View
            instrumentation.runOnMainSync { statusView = checkNotNull(screen.findViewById(R.id.feed_original_status)) }
            reveal(statusView)
            assertEquals(1, nodes(unavailable).size)
            assertEquals(0, nodes(secretTag).size)

            click(screen, R.id.feed_close_original)
            await("latest card refreshed to remaining record and question link preserved") {
                val latest = screen.findViewById<View>(R.id.latest_open_original)
                val localBox = screen.findViewById<ViewGroup>(R.id.question_local_results)
                screen.findViewById<View>(R.id.feed_original_status) == null &&
                    latest != null && latest.isShown && latest.isEnabled &&
                    collectTexts(latest).any { it.contains(otherBody) } &&
                    localBox != null && localBox.isShown &&
                    findClickableWithText(localBox, otherTag) != null
            }

            // Reopen valid latest original and close; refusal notice and accessibility node remain absent
            click(screen, R.id.latest_open_original)
            await("reopening refreshed latest shows retained original") {
                screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                    it.isShown && it.text.toString() == otherBody
                } == true && screen.findViewById<View>(R.id.feed_original_status) == null
            }
            lateinit var quoteView: View
            instrumentation.runOnMainSync { quoteView = checkNotNull(screen.findViewById(R.id.feed_text_original)) }
            reveal(quoteView)
            assertTrue(nodes(otherBody).isNotEmpty())
            assertEquals(0, nodes(unavailable).size)
            assertEquals(0, nodes(secretTag).size)

            click(screen, R.id.feed_close_original)
            await("returning to Capture keeps retained latest card and question link without notice") {
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                    screen.findViewById<View>(R.id.feed_original_status) == null &&
                    screen.findViewById<View>(R.id.latest_open_original)?.isShown == true &&
                    screen.findViewById<View>(R.id.question_open_original)?.isShown == true
            }
            instrumentation.runOnMainSync { captureScroll.scrollTo(0, 0) }
            instrumentation.waitForIdleSync()
            assertEquals(0, nodes(unavailable).size)
            assertEquals(0, nodes(secretTag).size)
        } else {
            lateinit var statusView: View
            lateinit var otherCard: View
            instrumentation.runOnMainSync {
                statusView = checkNotNull(screen.findViewById(R.id.memory_status))
                otherCard = checkNotNull(captureScroll.findViewWithTag(otherId))
            }
            reveal(statusView)
            assertTrue(nodes(unavailable).isNotEmpty())
            assertEquals(0, nodes(secretTag).size)
            reveal(otherCard)
            assertTrue(nodes(otherBody).isNotEmpty())
            assertEquals(0, nodes(secretTag).size)

            // Open the retained valid original through the same shortcut family, then close:
            // refusal status banner and its accessibility node must disappear.
            lateinit var reopenBtn: View
            instrumentation.runOnMainSync {
                reopenBtn = if (entry == OriginalEntry.SEARCH) {
                    val card = checkNotNull(captureScroll.findViewWithTag<ViewGroup>(otherId))
                    checkNotNull(findClickableWithText(card, openLabel))
                } else {
                    val localBox = checkNotNull(screen.findViewById<ViewGroup>(R.id.question_local_results))
                    checkNotNull(findClickableWithText(localBox, otherTag))
                }
            }
            clickView(reopenBtn)
            await("reopening valid retained original shows verified quote for retained source") {
                screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                    it.isShown && it.text.toString() == token && openedOriginalRecordId(it) == otherId
                } == true && screen.findViewById<View>(R.id.feed_original_status) == null
            }
            lateinit var quoteView: View
            instrumentation.runOnMainSync { quoteView = checkNotNull(screen.findViewById(R.id.feed_text_original)) }
            reveal(quoteView)
            assertTrue(nodes(token).isNotEmpty())
            assertEquals(0, nodes(secretTag).size)
            assertEquals(0, nodes(unavailable).size)

            click(screen, R.id.feed_close_original)
            await("closing reopened valid original clears refusal banner and keeps retained cards") {
                screen.findViewById<View>(R.id.feed_text_original) == null &&
                    screen.findViewById<View>(R.id.memory_status)?.isShown != true &&
                    captureScroll.findViewWithTag<View>(otherId)?.isShown == true &&
                    screen.findViewById<View>(R.id.question_open_original)?.isShown == true
            }
            instrumentation.runOnMainSync { captureScroll.scrollTo(0, 0) }
            instrumentation.waitForIdleSync()
            assertEquals(0, nodes(unavailable).size)
            assertEquals(0, nodes(secretTag).size)
            instrumentation.runOnMainSync { otherCard = checkNotNull(captureScroll.findViewWithTag(otherId)) }
            reveal(otherCard)
            assertTrue(nodes(otherBody).isNotEmpty())

            // Exit search mode to confirm Latest shortcut also moved to the retained record without notice
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
            await("exiting search shows refreshed latest card without refusal banner") {
                val latest = screen.findViewById<View>(R.id.latest_open_original)
                latest != null && latest.isShown &&
                    collectTexts(latest).any { it.contains(otherBody) } &&
                    screen.findViewById<View>(R.id.memory_status)?.isShown != true
            }
            instrumentation.runOnMainSync { captureScroll.scrollTo(0, 0) }
            instrumentation.waitForIdleSync()
            assertEquals(0, nodes(unavailable).size)
            assertEquals(0, nodes(secretTag).size)
        }
    }

    private fun refuseWhileAway(backgrounded: Boolean) {
        val application = instrumentation.targetContext.applicationContext as NavigationTestApplication
        val token = "refused" + UUID.randomUUID().toString().replace("-", "")
        val body = "Synthetic $token revoked protected body"
        val otherBody = "Synthetic $token retained page one body"
        val pageTwoBody = "Synthetic pageTwo$token retained older body"
        val newerBody = "Synthetic replacement " + UUID.randomUUID()
        val (id, otherId, pageTwoId) = runBlocking {
            application.useStore {
                val baseTime = maxOf(
                    System.currentTimeMillis(),
                    (feedPage().records.firstOrNull()?.recordedAtMs ?: 0L) + 10L,
                )
                val pageTwo = saveNote(pageTwoBody, timestamp = baseTime)
                repeat(126) { saveNote("Synthetic page filler ${it + 1}", timestamp = baseTime + 1) }
                val other = saveNote(otherBody, timestamp = baseTime + 2)
                val target = saveNote(body, timestamp = baseTime + 3)
                val p1 = feedPage()
                assertTrue(p1.records.any { it.id == target } && p1.records.any { it.id == other })
                assertFalse(p1.records.any { it.id == pageTwo })
                val p2 = feedPage(checkNotNull(p1.next))
                assertTrue(p2.records.any { it.id == pageTwo })
                Triple(target, other, pageTwo)
            }
        }
        val screen = launch()
        enableViewIdReporting()
        val root = screen.window.decorView
        val captureScroll = screen.findViewById<ScrollView>(R.id.capture_scroll)
        val rows = screen.findViewById<ViewGroup>(R.id.memory_feed_rows)
        val scroll = screen.findViewById<ScrollView>(R.id.memory_scroll)
        val query = screen.findViewById<TextView>(R.id.memory_query)
        val search = screen.findViewById<View>(R.id.search_memories)
        val automation = instrumentation.uiAutomation
        val unavailable = screen.getString(R.string.original_unavailable)

        fun countBody(view: View): Int =
            textViews(view).count { it.text.contains(body) }

        await("capture ready") { screen.findViewById<View>(R.id.open_note_composer).isEnabled }
        instrumentation.runOnMainSync {
            query.requestFocus()
            query.text = token
        }
        await("search button ready") { search.isEnabled }
        click(screen, R.id.search_memories)
        await("search shows revoked target and retained record") {
            captureScroll.findViewWithTag<View>(id)?.isShown == true &&
                captureScroll.findViewWithTag<View>(otherId)?.isShown == true
        }
        click(screen, R.id.memory_tab)
        await("feed page one loaded with target and retained row") {
            rows.isShown &&
                rows.findViewWithTag<View>(id)?.isEnabled == true &&
                rows.findViewWithTag<View>(otherId) != null &&
                rows.findViewWithTag<View>(pageTwoId) == null &&
                screen.findViewById<View>(R.id.memory_feed_older).isShown
        }
        click(screen, R.id.memory_feed_older)
        await("feed page two loaded before opening original") {
            rows.findViewWithTag<View>(pageTwoId) != null &&
                rows.findViewWithTag<View>(id)?.isEnabled == true &&
                rows.findViewWithTag<View>(otherId) != null
        }

        val fixture = FeedReadFixture(id)
        application.feedRead = fixture
        try {
            lateinit var targetRow: View
            instrumentation.runOnMainSync { targetRow = checkNotNull(rows.findViewWithTag(id)) }
            clickView(targetRow)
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
            await("refusal removed revoked target while retaining valid page-one row, page-two row, and valid search card") {
                rows.findViewWithTag<View>(id) == null &&
                    rows.findViewWithTag<View>(otherId) != null &&
                    rows.findViewWithTag<View>(pageTwoId) != null &&
                    captureScroll.findViewWithTag<View>(id) == null &&
                    captureScroll.findViewWithTag<View>(otherId) != null &&
                    countBody(root) == 0 &&
                    screen.findViewById<View>(R.id.feed_original_status) == null &&
                    (backgrounded || root.hasWindowFocus())
            }
            val replacement = runBlocking {
                application.useStore {
                    val nextTime = maxOf(
                        System.currentTimeMillis(),
                        (feedPage().records.firstOrNull()?.recordedAtMs ?: 0L) + 1L,
                    )
                    saveNote(newerBody, timestamp = nextTime)
                }
            }
            if (backgrounded) {
                val context = instrumentation.targetContext
                val intent = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
                context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            } else {
                click(screen, R.id.memory_tab)
            }
            await("return reloaded both pages without revealing revoked text") {
                root.hasWindowFocus() && rows.isShown &&
                    rows.findViewWithTag<View>(replacement)?.isEnabled == true &&
                    rows.findViewWithTag<View>(otherId) != null &&
                    rows.findViewWithTag<View>(pageTwoId) != null &&
                    rows.findViewWithTag<View>(id) == null &&
                    countBody(root) == 0
            }
            lateinit var replacementRow: View
            lateinit var pageTwoRow: View
            instrumentation.runOnMainSync {
                replacementRow = checkNotNull(rows.findViewWithTag(replacement))
                pageTwoRow = checkNotNull(rows.findViewWithTag(pageTwoId))
            }
            scrollToRow(scroll, replacementRow)
            assertTrue(nodes(newerBody).isNotEmpty())
            assertEquals(0, nodes(body).size)
            assertTrue(nodes(unavailable).isEmpty())

            scrollToRow(scroll, pageTwoRow)
            assertTrue(nodes(pageTwoBody).isNotEmpty())
            assertEquals(0, nodes(body).size)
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
        var clicked = false
        instrumentation.runOnMainSync { clicked = screen.findViewById<View>(id)?.performClick() == true }
        assertTrue("Click failed for view id=$id", clicked)
    }

    private fun clickView(view: View) {
        var clicked = false
        instrumentation.runOnMainSync { clicked = view.performClick() }
        assertTrue("Click failed for view", clicked)
    }

    private fun textViews(view: View): List<TextView> = when (view) {
        is ViewGroup -> (0 until view.childCount).flatMap { textViews(view.getChildAt(it)) }
        is TextView -> listOf(view)
        else -> emptyList()
    }

    private fun collectTexts(view: View): List<String> = textViews(view).map { it.text.toString() }

    private fun openedOriginalRecordId(quote: View): String? {
        var current: View? = quote
        while (current != null && current !is OriginalDetailView) {
            current = current.parent as? View
        }
        return (current as? OriginalDetailView)?.currentRecordId
    }

    private fun findClickableWithText(view: View, substring: String): View? {
        if (view is TextView && view.text.toString().contains(substring)) {
            var current: View? = view
            while (current != null && !current.isClickable) current = current.parent as? View
            return current
        }
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) {
                findClickableWithText(view.getChildAt(i), substring)?.let { return it }
            }
        }
        return null
    }

    private fun enableViewIdReporting() {
        val automation = instrumentation.uiAutomation
        automation.serviceInfo = automation.serviceInfo.apply {
            flags = flags or AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
        }
    }

    private fun reveal(view: View) {
        instrumentation.runOnMainSync {
            view.requestRectangleOnScreen(Rect(0, 0, view.width, view.height), true)
        }
        instrumentation.waitForIdleSync()
    }

    private fun scrollToRow(scroll: ScrollView, row: View) {
        instrumentation.runOnMainSync {
            val rect = Rect(0, 0, row.width, row.height)
            scroll.offsetDescendantRectToMyCoords(row, rect)
            scroll.scrollTo(0, rect.top)
        }
        instrumentation.waitForIdleSync()
    }

    private fun nodes(text: String): List<AccessibilityNodeInfo> =
        checkNotNull(instrumentation.uiAutomation.rootInActiveWindow).findAccessibilityNodeInfosByText(text)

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
