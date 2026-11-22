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
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

class MainActivity : Activity() {
    private val screenScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var memory: MemoryView
    private lateinit var heading: TextView
    private lateinit var preparation: PreparationView
    private lateinit var tabs: RadioGroup
    private var showingPreparation = false
    private var hasSources: Boolean? = null
    private var busy = false
    private var noteWrite: Deferred<String>? = null
    private data class ScreenState(val draft: MemoryView.Draft, val write: Deferred<String>?)
    private val memoed get() = application as MemoedApplication

    @Suppress("DEPRECATION")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val navigation = getPreferences(MODE_PRIVATE)
        val savedTab = navigation.getBoolean(SELECTED_PREPARATION, false)
        val retained = lastNonConfigurationInstance as? ScreenState

        heading = TextView(this).apply {
            id = R.id.screen_heading
            textSize = 28f
            setPadding(dp(24), dp(32), dp(24), dp(24))
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        }
        preparation = PreparationView(this)
        memory = MemoryView(
            context = this,
            save = { body, reference, draft ->
                perform(R.string.note_save_failed) {
                    finishNoteWrite(memoed.writeNote(body, reference, draft))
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
                    memory.showOriginal(evidence, memoed.useStore { openOriginalText(evidence) })
                }
            },
            prepare = { evidence ->
                perform(R.string.prepare_failed) {
                    preparation.show(memoed.useStore {
                        prepare(evidence)
                        preparations()
                    })
                    tabs.check(R.id.preparation_tab)
                    renderTab()
                }
            },
            correct = { evidence, body ->
                perform(R.string.correction_failed) {
                    val corrected = try {
                        memoed.useStore { correct(evidence, body) }
                        true
                    } catch (_: AppServices.SavedSearchPending) {
                        false
                    }
                    memory.clearResults()
                    if (corrected) preparation.show(memoed.useStore { preparations() })
                    else preparation.showUnavailable()
                    renderTab()
                    memory.showStatus(if (corrected) R.string.correction_saved else R.string.note_saved_search_pending)
                }
            },
        )
        retained?.draft?.let(memory::restore)
        val section = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(heading, MATCH_PARENT, WRAP_CONTENT)
            addView(memory, MATCH_PARENT, WRAP_CONTENT)
            addView(preparation, MATCH_PARENT, WRAP_CONTENT)
        }
        val content = ScrollView(this).apply { addView(section, MATCH_PARENT, WRAP_CONTENT) }
        tabs = RadioGroup(this).apply {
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
        val resumedWrite = retained?.write
        if (resumedWrite != null) {
            perform(R.string.note_save_failed) { finishNoteWrite(resumedWrite) }
        } else {
            perform(R.string.store_unavailable) {
                val (saved, items, unresolved) = memoed.useStore {
                    Triple(hasSavedSources(), preparations(), unresolvedTextCaptures)
                }
                hasSources = saved
                preparation.show(items)
                renderTab()
                if (unresolved > 0) memory.showStatus(R.string.note_recovery_pending)
            }
        }
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onRetainNonConfigurationInstance(): Any = ScreenState(memory.draft(), noteWrite)

    private suspend fun finishNoteWrite(write: Deferred<String>) {
        noteWrite = write
        val searchable = try {
            write.await()
            true
        } catch (_: AppServices.SavedSearchPending) {
            false
        } finally {
            noteWrite = null
        }
        hasSources = true
        renderTab()
        memory.noteSaved(searchable)
    }

    override fun onDestroy() {
        screenScope.cancel()
        super.onDestroy()
    }

    private fun renderTab() {
        memory.visibility = if (showingPreparation) View.GONE else View.VISIBLE
        preparation.visibility = if (showingPreparation) View.VISIBLE else View.GONE
        heading.setText(when {
            showingPreparation && preparation.hasItems == false -> R.string.preparation_empty
            showingPreparation -> R.string.preparation_tab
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
