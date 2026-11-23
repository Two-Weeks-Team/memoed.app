package co.twoweeks.memoed

import android.content.Context
import android.text.InputType
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout

internal class CorrectionView(context: Context, save: (AppServices.Evidence, String) -> Unit) : LinearLayout(context) {
    private var evidence: AppServices.Evidence? = null
    private val editor = EditText(context).apply {
        id = R.id.correction_input
        setHint(R.string.correction_hint)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
        minLines = 2
        isSaveEnabled = false
    }
    private val saveButton = Button(context).apply {
        id = R.id.save_correction
        setText(R.string.save_correction)
        setOnClickListener {
            evidence?.let { save(it, editor.text.toString()) }
        }
    }

    init {
        visibility = GONE
        orientation = VERTICAL
        addView(editor)
        addView(saveButton)
    }

    fun show(selection: AppServices.Evidence) {
        evidence = selection
        visibility = VISIBLE
        editor.requestFocus()
    }

    fun clear() {
        evidence = null
        editor.text.clear()
        visibility = GONE
    }

    fun setBusy(busy: Boolean) {
        editor.isEnabled = !busy
        saveButton.isEnabled = !busy
    }
}
