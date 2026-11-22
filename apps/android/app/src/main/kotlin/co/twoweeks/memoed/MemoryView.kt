package co.twoweeks.memoed

import android.content.Context
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.util.UUID

internal class MemoryView(
    context: Context,
    save: (String, Boolean, UUID) -> Unit,
    search: (String) -> Unit,
    private val openOriginal: (AppServices.Evidence) -> Unit,
    private val prepare: (AppServices.Evidence) -> Unit,
    correct: (AppServices.Evidence, String) -> Unit,
) : LinearLayout(context) {
    data class Draft(
        val id: UUID, val body: String, val reference: Boolean,
        val submission: Pair<String, Boolean>?, val query: String,
    )

    private var noteId = UUID.randomUUID()
    private var submission: Pair<String, Boolean>? = null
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
    private val reference = CheckBox(context).apply {
        id = R.id.note_reference
        setText(R.string.note_reference)
        isSaveEnabled = false
    }
    private val saveButton = Button(context).apply {
        id = R.id.save_note
        setText(R.string.save_note)
        setOnClickListener {
            val body = note.text.toString()
            val input = body to reference.isChecked
            if (input != submission) noteId = UUID.randomUUID()
            submission = input
            save(body, input.second, noteId)
        }
    }
    private val status = TextView(context).apply {
        id = R.id.memory_status
        textSize = 16f
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = View.GONE
    }
    private val results = LinearLayout(context).apply { orientation = VERTICAL }
    private val original = OriginalView(context, correct)

    init {
        orientation = VERTICAL
        val inset = (24 * resources.displayMetrics.density).toInt()
        setPadding(inset, 0, inset, inset)
        listOf(query, searchButton, note, reference, saveButton, status, results, original).forEach(::addView)
    }

    fun setBusy(busy: Boolean) {
        query.isEnabled = !busy
        note.isEnabled = !busy
        reference.isEnabled = !busy
        original.setBusy(busy)
        saveButton.isEnabled = !busy
        searchButton.isEnabled = !busy
    }

    fun showStatus(message: Int) {
        status.setText(message)
        status.visibility = View.VISIBLE
    }

    fun draft() = Draft(noteId, note.text.toString(), reference.isChecked, submission, query.text.toString())

    fun restore(draft: Draft) {
        noteId = draft.id
        submission = draft.submission
        reference.isChecked = draft.reference
        note.setText(draft.body)
        query.setText(draft.query)
    }

    fun noteSaved(searchable: Boolean) {
        note.text.clear()
        submission = null
        reference.isChecked = false
        showStatus(if (searchable) R.string.note_saved else R.string.note_saved_search_pending)
    }

    fun clearResults() {
        results.removeAllViews()
        clearOriginal()
    }

    fun clearOriginal() = original.clear()

    fun showResults(lookup: AppServices.Lookup) {
        if (lookup.cards.isEmpty()) {
            showStatus(if (lookup.missingText == 0) R.string.search_empty else R.string.search_missing_text)
        } else {
            status.text = resources.getQuantityString(R.plurals.search_scope, lookup.checked, lookup.checked)
            status.visibility = View.VISIBLE
        }
        if (lookup.truncated) status.append("\n" + context.getString(R.string.search_truncated))
        lookup.cards.forEachIndexed { index, evidence ->
            results.addView(TextView(context).apply { setText(memoryPurposeLabel(evidence.purpose)) })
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
            results.addView(Button(context).apply {
                if (index == 0) id = R.id.prepare_memory
                setText(R.string.prepare_memory)
                setOnClickListener { prepare(evidence) }
            })
        }
    }

    fun showOriginal(evidence: AppServices.Evidence, text: String) = original.show(evidence, text)
}

internal fun memoryPurposeLabel(purpose: String): Int = when (purpose) {
    "reference" -> R.string.memory_reference
    "plan" -> R.string.memory_plan
    else -> R.string.memory_own_record
}
