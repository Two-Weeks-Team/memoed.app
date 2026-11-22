package co.twoweeks.memoed

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

class MainActivity : Activity() {
    private val screenScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var memory: MemoryView
    private lateinit var heading: TextView
    private var showingPreparation = false
    private var hasSources: Boolean? = null
    private var busy = false
    private val memoed get() = application as MemoedApplication

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val navigation = getPreferences(MODE_PRIVATE)
        val savedTab = navigation.getBoolean(SELECTED_PREPARATION, false)

        heading = TextView(this).apply {
            id = R.id.screen_heading
            textSize = 28f
            setPadding(dp(24), dp(32), dp(24), dp(24))
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        }
        memory = MemoryView(
            context = this,
            save = { body, draft ->
                perform(R.string.note_save_failed) {
                    memoed.useStore { saveNote(body, id = draft) }
                    hasSources = true
                    renderTab()
                    memory.noteSaved()
                }
            },
            search = { query ->
                perform(R.string.search_failed) {
                    memory.clearResults()
                    memory.showResults(memoed.useStore { search(query) })
                }
            },
            openOriginal = { evidence ->
                perform(R.string.original_unavailable) {
                    memory.clearOriginal()
                    memory.showOriginal(memoed.useStore { openOriginalText(evidence) })
                }
            },
        )
        val section = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(heading, MATCH_PARENT, WRAP_CONTENT)
            addView(memory, MATCH_PARENT, WRAP_CONTENT)
        }
        val content = ScrollView(this).apply { addView(section, MATCH_PARENT, WRAP_CONTENT) }
        val tabs = RadioGroup(this).apply {
            orientation = RadioGroup.HORIZONTAL
            addTab(R.id.memory_tab, R.string.memory_tab)
            addTab(R.id.preparation_tab, R.string.preparation_tab)
            setOnCheckedChangeListener { _, tab ->
                showingPreparation = tab == R.id.preparation_tab
                navigation.edit().putBoolean(SELECTED_PREPARATION, showingPreparation).apply()
                renderTab()
            }
            check(if (savedTab) R.id.preparation_tab else R.id.memory_tab)
        }
        val layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(content, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(tabs, MATCH_PARENT, WRAP_CONTENT)
        }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            layout.setOnApplyWindowInsetsListener { view, insets ->
                val safeArea = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout()
                )
                view.setPadding(safeArea.left, safeArea.top, safeArea.right, safeArea.bottom)
                insets
            }
        }
        setContentView(layout)
        perform(R.string.store_unavailable) {
            hasSources = memoed.useStore { hasSavedSources() }
            renderTab()
        }
    }

    override fun onDestroy() {
        screenScope.cancel()
        super.onDestroy()
    }

    private fun renderTab() {
        memory.visibility = if (showingPreparation) View.GONE else View.VISIBLE
        heading.setText(when {
            showingPreparation -> R.string.preparation_empty
            hasSources == false -> R.string.memory_empty
            else -> R.string.memory_tab
        })
    }

    private fun perform(failureMessage: Int, action: suspend () -> Unit) {
        if (busy) return
        busy = true
        memory.setBusy(true)
        screenScope.launch {
            try {
                action()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                memory.showStatus(failureMessage)
            } finally {
                busy = false
                memory.setBusy(false)
            }
        }
    }

    private fun RadioGroup.addTab(viewId: Int, label: Int) {
        val tab = RadioButton(context).apply {
            id = viewId
            setText(label)
            minHeight = dp(48)
            gravity = Gravity.CENTER_VERTICAL
            textSize = 16f
            isSaveEnabled = false
        }
        addView(tab, RadioGroup.LayoutParams(0, WRAP_CONTENT, 1f))
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).roundToInt()

    private companion object {
        const val SELECTED_PREPARATION = "selectedPreparation"
    }
}
