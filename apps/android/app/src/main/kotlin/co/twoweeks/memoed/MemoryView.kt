package co.twoweeks.memoed

import android.content.Context
import android.graphics.Rect
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.util.UUID

internal class MemoryView(
    context: Context,
    save: (String, UUID) -> Unit,
    search: (String) -> Unit,
    private val openOriginal: (AppServices.Evidence) -> Unit,
) : LinearLayout(context) {
    private var noteId = UUID.randomUUID()
    private var submittedNote: String? = null
    private val query = EditText(context).apply {
        id = R.id.memory_query
        setHint(R.string.search_memories)
        inputType = InputType.TYPE_CLASS_TEXT
        isSingleLine = true
        isSaveEnabled = false
    }
    private val searchButton = Button(context).apply {
        id = R.id.search_memories
        setText(R.string.search_button)
        setOnClickListener { search(query.text.toString()) }
    }
    private val note = EditText(context).apply {
        id = R.id.note_input
        setHint(R.string.note_hint)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
        minLines = 2
        isSaveEnabled = false
    }
    private val saveButton = Button(context).apply {
        id = R.id.save_note
        setText(R.string.save_note)
        setOnClickListener {
            val body = note.text.toString()
            if (body != submittedNote) noteId = UUID.randomUUID()
            submittedNote = body
            save(body, noteId)
        }
    }
    private val status = TextView(context).apply {
        id = R.id.memory_status
        textSize = 16f
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = View.GONE
    }
    private val results = LinearLayout(context).apply { orientation = VERTICAL }
    private val original = TextView(context).apply {
        id = R.id.memory_original
        textSize = 18f
        setTextIsSelectable(true)
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = View.GONE
    }

    init {
        orientation = VERTICAL
        val inset = (24 * resources.displayMetrics.density).toInt()
        setPadding(inset, 0, inset, inset)
        listOf(query, searchButton, note, saveButton, status, results, original).forEach(::addView)
    }

    fun setBusy(busy: Boolean) {
        query.isEnabled = !busy
        note.isEnabled = !busy
        saveButton.isEnabled = !busy
        searchButton.isEnabled = !busy
    }

    fun showStatus(message: Int) {
        status.setText(message)
        status.visibility = View.VISIBLE
    }

    fun noteSaved() {
        note.text.clear()
        submittedNote = null
        showStatus(R.string.note_saved)
    }

    fun clearResults() {
        results.removeAllViews()
        clearOriginal()
    }

    fun clearOriginal() {
        original.text = ""
        original.visibility = View.GONE
    }

    fun showResults(lookup: AppServices.Lookup) {
        if (lookup.cards.isEmpty()) {
            showStatus(if (lookup.missingText == 0) R.string.search_empty else R.string.search_missing_text)
        } else {
            status.text = resources.getQuantityString(R.plurals.search_scope, lookup.checked, lookup.checked)
            status.visibility = View.VISIBLE
        }
        if (lookup.truncated) status.append("\n" + context.getString(R.string.search_truncated))
        lookup.cards.forEachIndexed { index, evidence ->
            results.addView(TextView(context).apply {
                if (index == 0) id = R.id.memory_result
                text = evidence.excerpt
                textSize = 18f
            })
            results.addView(Button(context).apply {
                if (index == 0) id = R.id.open_original
                setText(R.string.open_original)
                setOnClickListener { openOriginal(evidence) }
            })
        }
    }

    fun showOriginal(text: String) {
        original.text = text
        original.visibility = View.VISIBLE
        original.post {
            original.requestRectangleOnScreen(Rect(0, 0, original.width, original.lineHeight))
        }
    }
}
