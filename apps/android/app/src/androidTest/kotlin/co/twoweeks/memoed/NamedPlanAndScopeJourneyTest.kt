package co.twoweeks.memoed

import android.app.Activity
import android.content.Intent
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.View
import android.view.ViewGroup
import android.view.inspector.WindowInspector
import android.widget.EditText
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import kotlinx.coroutines.runBlocking
import java.util.UUID

@Suppress("DEPRECATION")
class NamedPlanAndScopeJourneyTest : InstrumentationTestCase() {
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

    private fun <T : View> findInAllWindows(id: Int): T? =
        WindowInspector.getGlobalWindowViews().asReversed().firstNotNullOfOrNull { it.findViewById<T>(id) }

    private fun collectTexts(view: View): List<String> = buildList {
        if (view is TextView) add(view.text.toString())
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) addAll(collectTexts(view.getChildAt(i)))
        }
    }

    fun testThreePlansIndependentReviewSingleAckAndLegacyPreservation() {
        val screen = launch()
        val application = screen.application as MemoedApplication
        val token = "plan3" + UUID.randomUUID().toString().take(8)
        runBlocking {
            application.useStore {
                val idA = saveNote("합성 원문 A $token")
                val idB = saveNote("합성 원문 B $token")
                val idC = saveNote("합성 참고 C $token", reference = true)
                val recA = checkNotNull(currentRecord(idA))
                val recB = checkNotNull(currentRecord(idB))
                val recC = checkNotNull(currentRecord(idC))

                // Preserve legacy local_preparation alongside named plans
                prepareRecord(recA)
                assertTrue(preparations().any { it.sourceId == idA })

                // Scoped search & scoped feed distinguish mine vs saved reading
                assertEquals(setOf(idA, idB), search(token, ProtectedStore.LocalSourceScope.MINE).cards.map { it.sourceId }.toSet())
                assertEquals(setOf(idC), search(token, ProtectedStore.LocalSourceScope.SAVED).cards.map { it.sourceId }.toSet())
                assertEquals(setOf(idA, idB, idC), search(token, ProtectedStore.LocalSourceScope.ALL).cards.map { it.sourceId }.toSet())

                val p1 = createPlan(title = "계획1 $token", goal = "A+B 묶음", records = listOf(recA, recB))
                val p2 = createPlan(title = "계획2 $token", goal = "A+C 묶음", records = listOf(recA, recC))
                val p3 = createPlan(title = "계획3 $token", goal = "C만 포함", records = listOf(recC))

                // Correct ONLY recA
                correctRecord(recA, "정정된 A $token")

                val afterCorrect = plans().associateBy { it.id }
                assertEquals(1, afterCorrect.getValue(p1).needsReviewCount)
                assertEquals(1, afterCorrect.getValue(p2).needsReviewCount)
                assertEquals(0, afterCorrect.getValue(p3).needsReviewCount)

                // Acknowledge recA ONLY in p1 -> p2 MUST remain needsReviewCount == 1!
                val freshA = checkNotNull(currentRecord(idA))
                acknowledgePlanRecord(p1, freshA)

                val afterAck = plans().associateBy { it.id }
                assertEquals(0, afterAck.getValue(p1).needsReviewCount)
                assertEquals(1, afterAck.getValue(p2).needsReviewCount)
                assertEquals(0, afterAck.getValue(p3).needsReviewCount)

                // Untouched original text remains distinct from correction!
                assertEquals("합성 원문 A $token", freshA.originalBody)
                assertEquals("정정된 A $token", freshA.correctionBody)
            }
        }
    }

    fun testPlanCreateEditCancelAndEditSaveInUi() {
        val screen = launch()
        val token = "uiplan" + UUID.randomUUID().toString().take(8)
        val initialTitle = "초기 준비 $token"
        val initialGoal = "초기 목표"
        val cancelledTitle = "취소할 제목"
        val updatedTitle = "수정된 준비 $token"
        val updatedGoal = "수정된 목표"

        await("capture ready") { screen.findViewById<View>(R.id.preparation_tab)?.isEnabled == true }
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.preparation_tab).performClick()) }
        await("create plan button shown") {
            screen.findViewById<View>(R.id.preparation_create_button)?.let { it.isShown && it.isEnabled } == true
        }
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.preparation_create_button).performClick()) }
        await("create plan sheet visible") { findInAllWindows<EditText>(R.id.plan_edit_title) != null }
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.plan_edit_title)).setText(initialTitle)
            checkNotNull(findInAllWindows<EditText>(R.id.plan_edit_goal)).setText(initialGoal)
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.plan_edit_save)).performClick())
        }
        await("plan detail opened with created title") {
            screen.findViewById<View>(R.id.plan_detail_edit)?.isShown == true &&
                collectTexts(screen.window.decorView).contains(initialTitle)
        }

        // Open Edit -> change text -> Cancel -> original title must remain untouched
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.plan_detail_edit).performClick()) }
        await("edit plan sheet visible") { findInAllWindows<EditText>(R.id.plan_edit_title) != null }
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.plan_edit_title)).setText(cancelledTitle)
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.plan_edit_cancel)).performClick())
        }
        await("cancel preserved initial title") {
            findInAllWindows<EditText>(R.id.plan_edit_title) == null &&
                collectTexts(screen.window.decorView).contains(initialTitle) &&
                !collectTexts(screen.window.decorView).contains(cancelledTitle)
        }

        // Open Edit -> change title & goal -> Save -> updated title & goal shown
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.plan_detail_edit).performClick()) }
        await("edit plan sheet reopened") { findInAllWindows<EditText>(R.id.plan_edit_title) != null }
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.plan_edit_title)).setText(updatedTitle)
            checkNotNull(findInAllWindows<EditText>(R.id.plan_edit_goal)).setText(updatedGoal)
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.plan_edit_save)).performClick())
        }
        await("updated title and goal persisted in detail view") {
            val texts = collectTexts(screen.window.decorView)
            texts.contains(updatedTitle) && texts.contains(updatedGoal)
        }
    }

    /** Verifies no 24/40 hard cut in plan memory pickers AND creating a plan from an older page-2 record (>128 items). */
    fun testPlanCreationSupportsBeyondFortyRecordsAndOlderPageOriginal() {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "olderplan" + UUID.randomUUID().toString().take(8)
        val oldestBody = "가장 오래된 합성 기록 $token"
        val oldestId = runBlocking {
            application.useStore {
                val now = System.currentTimeMillis()
                val old = saveNote(oldestBody, timestamp = now - 500_000L)
                // Insert 132 newer notes so oldestId sits strictly on page 2 (> 128)!
                repeat(132) { idx ->
                    saveNote("신규 합성 기록 ${idx + 1} $token", timestamp = now - (132 - idx) * 1_000L)
                }
                old
            }
        }

        val screen = launch()
        await("capture ready") { screen.findViewById<View>(R.id.preparation_tab)?.isEnabled == true }

        // 1. Check Create Plan sheet renders > 40 rows (no 24/40 hard cut) AND offers "이전 기억 더 보기"
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.preparation_tab).performClick()) }
        await("create plan button shown and enabled") {
            screen.findViewById<View>(R.id.preparation_create_button)?.let { it.isShown && it.isEnabled } == true
        }
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.preparation_create_button).performClick()) }
        await("create plan sheet opened with >= 45 items and load-more") {
            val cancelBtn = findInAllWindows<View>(R.id.plan_edit_cancel) ?: return@await false
            val root = cancelBtn.rootView ?: return@await false
            val texts = collectTexts(root)
            texts.count { it.contains("신규 합성 기록") } >= 45 &&
                texts.contains(screen.getString(R.string.memory_feed_older))
        }
        instrumentation.runOnMainSync {
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.plan_edit_cancel)).performClick())
        }

        // 2. Open page 2 in Memories feed, open oldestId Original, tap "준비에 담기" -> "새 준비 만들기", verify oldestId is saved!
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.memory_tab).performClick()) }
        await("memories page 1 loaded with older button") {
            screen.findViewById<View>(R.id.memory_feed_older)?.isShown == true
        }
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.memory_feed_older).performClick()) }
        await("oldestId loaded on page 2") {
            screen.findViewById<ViewGroup>(R.id.memory_feed_rows).findViewWithTag<View>(oldestId)?.isEnabled == true
        }
        instrumentation.runOnMainSync {
            val row = checkNotNull(screen.findViewById<ViewGroup>(R.id.memory_feed_rows).findViewWithTag<View>(oldestId))
            assertTrue(row.performClick())
        }
        await("oldest original detail opened") {
            screen.findViewById<TextView>(R.id.feed_text_original)?.text?.toString() == oldestBody
        }
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.original_add_to_plan).performClick()) }
        val createLabel = screen.getString(R.string.create_plan)
        await("add-to-plan sheet shows create plan") {
            WindowInspector.getGlobalWindowViews().any { collectTexts(it).contains(createLabel) }
        }
        instrumentation.runOnMainSync {
            val btn = WindowInspector.getGlobalWindowViews().asReversed().firstNotNullOf { win ->
                fun findByText(v: View): View? {
                    if (v is TextView && v.text.toString() == createLabel) return v.parent as? View ?: v
                    if (v is ViewGroup) {
                        for (i in 0 until v.childCount) findByText(v.getChildAt(i))?.let { return it }
                    }
                    return null
                }
                findByText(win)
            }
            assertTrue(btn.performClick())
        }
        await("create plan sheet preselected oldestId") {
            findInAllWindows<EditText>(R.id.plan_edit_title) != null &&
                WindowInspector.getGlobalWindowViews().any { it.findViewWithTag<View>(oldestId) != null }
        }
        val planTitle = "오래된 자료 준비 $token"
        instrumentation.runOnMainSync {
            checkNotNull(findInAllWindows<EditText>(R.id.plan_edit_title)).setText(planTitle)
            assertTrue(checkNotNull(findInAllWindows<View>(R.id.plan_edit_save)).performClick())
        }
        await("new plan detail opens with oldestId included") {
            screen.findViewById<View>(R.id.plan_detail_edit)?.isShown == true &&
                collectTexts(screen.window.decorView).any { it.contains(oldestBody) }
        }
        runBlocking {
            application.useStore {
                val created = plans().single { it.title == planTitle }
                assertEquals(listOf(oldestId), created.records.map { it.id })
            }
        }
    }

    /** Verifies Preparation -> Plan Detail -> Open Original -> Back returns cleanly to Plan Detail! */
    fun testPreparationPlanOriginalOpensAndReturnsToPlanDetail() {
        val application = instrumentation.targetContext.applicationContext as MemoedApplication
        val token = "preporig" + UUID.randomUUID().toString().take(8)
        val body = "준비에서 열 원본 텍스트 $token"
        val planTitle = "원본 확인 준비 $token"
        val planId = runBlocking {
            application.useStore {
                val srcId = saveNote(body)
                val rec = checkNotNull(currentRecord(srcId))
                createPlan(title = planTitle, goal = "원본 열기 검증", records = listOf(rec))
            }
        }

        val screen = launch()
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.preparation_tab).performClick()) }
        await("plan row ready and enabled in Preparation") {
            screen.findViewById<ViewGroup>(R.id.preparation_list)
                ?.findViewWithTag<View>(planId)?.let { it.isShown && it.isEnabled } == true
        }
        instrumentation.runOnMainSync {
            val row = checkNotNull(screen.findViewById<ViewGroup>(R.id.preparation_list).findViewWithTag<View>(planId))
            assertTrue(row.performClick())
        }
        await("plan detail opened with open-original button enabled") {
            screen.findViewById<View>(R.id.plan_detail_edit)?.isShown == true &&
                collectTexts(screen.window.decorView).contains(screen.getString(R.string.open_original))
        }
        val openLabel = screen.getString(R.string.open_original)
        instrumentation.runOnMainSync {
            fun findClickableText(v: View): View? {
                if (v is TextView && v.text.toString() == openLabel && v.isShown) {
                    var p: View? = v
                    while (p != null && !p.isClickable) p = p.parent as? View
                    return p
                }
                if (v is ViewGroup) {
                    for (i in 0 until v.childCount) findClickableText(v.getChildAt(i))?.let { return it }
                }
                return null
            }
            val openBtn = checkNotNull(findClickableText(screen.window.decorView))
            assertTrue(openBtn.isEnabled)
            assertTrue(openBtn.performClick())
        }
        await("original detail opened from Preparation plan") {
            screen.findViewById<TextView>(R.id.feed_text_original)?.let {
                it.isShown && it.text.toString() == body
            } == true
        }
        instrumentation.runOnMainSync { assertTrue(screen.findViewById<View>(R.id.feed_close_original).performClick()) }
        await("closing original returns cleanly to PlanDetailView") {
            screen.findViewById<View>(R.id.feed_text_original) == null &&
                screen.findViewById<View>(R.id.plan_detail_edit)?.isShown == true &&
                collectTexts(screen.window.decorView).contains(planTitle)
        }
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
}
