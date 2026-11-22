package co.twoweeks.memoed

import android.app.Activity
import android.content.Intent
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.View
import android.widget.RadioButton
import android.widget.TextView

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
        val korean = language == "ko"

        assertTrue("Launch opens Memories", memory.isChecked)
        val emptyMemory = if (korean) "저장한 기억이 없어요" else "No memories yet"
        val end = SystemClock.uptimeMillis() + 5_000
        do {
            var ready = false
            instrumentation.runOnMainSync { ready = heading.text.toString() == emptyMemory }
            if (ready) break
            SystemClock.sleep(25)
        } while (SystemClock.uptimeMillis() < end)
        assertEquals(emptyMemory, heading.text.toString())

        instrumentation.runOnMainSync { preparation.performClick() }
        assertTrue(preparation.isChecked)
        assertFalse(memory.isChecked)
        assertEquals(if (korean) "준비한 항목이 없어요" else "Nothing in preparation yet", heading.text.toString())

        instrumentation.runOnMainSync { memory.performClick() }
        assertTrue(memory.isChecked)
        assertFalse(preparation.isChecked)
        assertEquals(if (korean) "저장한 기억이 없어요" else "No memories yet", heading.text.toString())
    }
}
