package co.twoweeks.memoed

import android.content.Context
import android.graphics.Rect
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

internal class OriginalView(context: Context, correct: (AppServices.Evidence, String) -> Unit) : LinearLayout(context) {
    private var evidence: AppServices.Evidence? = null
    private val quote = TextView(context).apply {
        id = R.id.memory_original
        textSize = 18f
        setTextIsSelectable(true)
        accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private val correctButton = Button(context).apply {
        id = R.id.correct_memory
        setText(R.string.correct_memory)
        setOnClickListener { evidence?.let(correction::show) }
    }
    private val correction = CorrectionView(context, correct)

    init {
        visibility = GONE
        orientation = VERTICAL
        addView(quote)
        addView(correctButton)
        addView(correction)
    }

    fun show(selection: AppServices.Evidence, text: String) {
        evidence = selection
        quote.text = text
        visibility = VISIBLE
        quote.post { quote.requestRectangleOnScreen(Rect(0, 0, quote.width, quote.lineHeight)) }
    }

    fun clear() {
        evidence = null
        quote.text = ""
        correction.clear()
        visibility = GONE
    }

    fun setBusy(busy: Boolean) {
        correctButton.isEnabled = !busy
        correction.setBusy(busy)
    }
}
