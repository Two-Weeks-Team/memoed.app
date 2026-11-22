package co.twoweeks.memoed

import android.content.Intent
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.View
import android.widget.EditText
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import kotlinx.coroutines.runBlocking
import java.util.UUID

@Suppress("DEPRECATION")
class FirstValueJourneyTest : InstrumentationTestCase() {
    fun testProductUsesItsOwnInstallNamespace() {
        val context = instrumentation.targetContext

        assertEquals("co.twoweeks.memoedagent.debug", context.packageName)
        assertNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    }

    fun testNoteSearchAndOriginalSurviveStoreReopen() = runBlocking {
        val context = instrumentation.targetContext
        val token = "memoed" + UUID.randomUUID().toString().take(8)
        val body = "합성 메모 🏖️ é $token"
        val id = UUID.randomUUID()
        AppServices.open(context).use { services ->
            assertEquals(id.toString(), services.saveNote(body, id = id))
        }
        AppServices.open(context).use { services ->
            val found = services.search(token).cards.single()
            assertEquals(id.toString(), found.sourceId)
            assertTrue(services.openOriginalText(found).contains(token))
        }
        ProtectedStore(context, AppServices.OWNER).use { store ->
            assertEquals(body, store.original(id.toString()).decodeToString())
        }
    }

    fun testNativeNoteSearchOpensOriginal() {
        val context = instrumentation.targetContext
        val launch = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        val activity = instrumentation.startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            val runner = instrumentation as NavigationTestRunner
            val config = activity.resources.configuration
            runner.expectedLanguage?.let { assertEquals(it, config.locales[0].language) }
            runner.fontScale?.let { assertEquals(it, config.fontScale, 0.01f) }

            fun find(name: String): View? =
                activity.findViewById(activity.resources.getIdentifier(name, "id", context.packageName))

            fun view(name: String): View = checkNotNull(find(name)) { "Missing product control: $name" }

            fun await(description: String, check: () -> Boolean) {
                val end = SystemClock.uptimeMillis() + 5_000
                do {
                    var satisfied = false
                    instrumentation.runOnMainSync { satisfied = check() }
                    if (satisfied) return
                    SystemClock.sleep(25)
                } while (SystemClock.uptimeMillis() < end)
                fail("Timed out waiting for $description")
            }

            fun awaitText(name: String, expected: String) =
                await(name) { (find(name) as? TextView)?.text?.contains(expected) == true }

            val token = "memoed" + UUID.randomUUID().toString().take(8)
            val body = "합성 원본 🏖️ $token"
            val noteInput = view("note_input") as EditText
            val saveNote = view("save_note")
            await("local Store") { saveNote.isEnabled }
            instrumentation.runOnMainSync {
                noteInput.setText(body)
                saveNote.performClick()
            }
            awaitText("memory_status", activity.getString(activity.resources.getIdentifier("note_saved", "string", context.packageName)))
            instrumentation.runOnMainSync {
                (view("memory_query") as EditText).setText(token)
                view("search_memories").performClick()
            }
            awaitText("memory_result", token)
            val openOriginal = view("open_original")
            instrumentation.runOnMainSync { openOriginal.performClick() }
            awaitText("memory_original", token)
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
