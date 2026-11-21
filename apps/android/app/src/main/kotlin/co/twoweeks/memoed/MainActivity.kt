package co.twoweeks.memoed

import android.app.Activity
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import kotlin.math.roundToInt

class MainActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val navigation = getPreferences(MODE_PRIVATE)
        val savedTab = navigation.getBoolean(SELECTED_PREPARATION, false)

        val heading = TextView(this).apply {
            id = R.id.screen_heading
            textSize = 28f
            setPadding(dp(24), dp(32), dp(24), dp(24))
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        }
        val content = ScrollView(this).apply { addView(heading, MATCH_PARENT, WRAP_CONTENT) }
        val tabs = RadioGroup(this).apply {
            orientation = RadioGroup.HORIZONTAL
            addTab(R.id.memory_tab, R.string.memory_tab)
            addTab(R.id.preparation_tab, R.string.preparation_tab)
            setOnCheckedChangeListener { _, tab ->
                val showingPreparation = tab == R.id.preparation_tab
                navigation.edit().putBoolean(SELECTED_PREPARATION, showingPreparation).apply()
                heading.setText(
                    if (showingPreparation) R.string.preparation_empty else R.string.memory_empty
                )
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
