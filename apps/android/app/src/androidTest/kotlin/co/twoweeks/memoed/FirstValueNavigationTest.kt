package co.twoweeks.memoed

import android.app.Activity
import android.content.Intent
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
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
}
