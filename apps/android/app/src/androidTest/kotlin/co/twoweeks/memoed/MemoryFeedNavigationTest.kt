package co.twoweeks.memoed

import android.accessibilityservice.AccessibilityServiceInfo
import android.app.Activity
import android.content.Intent
import android.graphics.Rect
import android.os.Bundle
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
        val body = "Synthetic revoked preview ${UUID.randomUUID()}"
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
        await("one visible page with the original preview") {
            rows.childCount == count && !older.isShown && rows.findViewWithTag<View>(revoked)?.isEnabled == true
        }
        instrumentation.runOnMainSync {
            assertEquals(1, occurrences(root))
            val row = checkNotNull(rows.findViewWithTag<View>(revoked))
            row.requestRectangleOnScreen(Rect(0, 0, row.width, row.height), true)
        }
        instrumentation.waitForIdleSync()
        revokeFromAnotherStore(screen, revoked)
        val staleNodes = checkNotNull(automation.rootInActiveWindow).findAccessibilityNodeInfosByText(body)
        assertEquals(1, staleNodes.size)
        assertTrue(staleNodes.single().performAction(AccessibilityNodeInfo.ACTION_CLICK))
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

    fun testTimelineRestartsAfterCorrectionAndRevocationThenReturnsToOriginalRow() {
        val screen = launch()
        val application = screen.application as MemoedApplication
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
        await("initial memory screen ready") { screen.findViewById<View>(R.id.search_memories).isEnabled }
        click(screen, R.id.search_memories)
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
