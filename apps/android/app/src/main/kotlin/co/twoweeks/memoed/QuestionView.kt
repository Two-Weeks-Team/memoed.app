package co.twoweeks.memoed

import android.app.AlertDialog
import android.content.Context
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import org.json.JSONObject

internal class QuestionView(
    context: Context,
    submit: (String) -> Unit,
    voice: () -> Unit,
    cancel: () -> Unit,
    private val consent: (String, Boolean) -> Unit,
) : LinearLayout(context) {
    private val input = EditText(context).apply {
        id = R.id.question_input
        setHint(R.string.question_hint)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
    }
    private val label = TextView(context).apply {
        id = R.id.question_label
        labelFor = R.id.question_input
        setText(R.string.question_hint)
        if (android.os.Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }
    private val send = button(R.id.question_submit, R.string.question_submit) { submit(input.text.toString()) }
    private val mic = button(R.id.question_voice, R.string.question_voice, voice)
    private val stop = button(R.id.question_cancel, R.string.question_cancel, cancel).apply { visibility = GONE }
    private val status = TextView(context).apply {
        id = R.id.question_status
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = GONE
    }
    private var voiceActive = false
    private var locked = false
    private var purposes: ProtectedStore.PurposeConsent? = null
    private val items = listOf(
        Triple("sync", R.string.purpose_sync, R.string.purpose_sync_reason),
        Triple("cloudAi", R.string.purpose_ai, R.string.purpose_ai_reason),
        Triple("share", R.string.purpose_share, R.string.purpose_share_reason),
    )
    private val settings = button(R.id.question_purposes, R.string.question_purposes, ::showPurposes)

    init {
        orientation = VERTICAL
        listOf(label, input, send, mic, stop, status, settings).forEach(::addView)
        updateControls()
    }

    fun lock(value: Boolean) {
        locked = value
        updateControls()
    }

    fun recording(active: Boolean) {
        voiceActive = active
        mic.setText(if (active) R.string.question_finish_voice else R.string.question_voice)
        stop.visibility = if (active) VISIBLE else GONE
        if (active) status(R.string.question_recording_voice)
        updateControls()
    }

    fun show(result: Questions.Result?, clearInput: Boolean = false) {
        if (clearInput) input.text.clear()
        if (result == null) return
        val artifact = result.artifact?.let(::artifactText)
        if (artifact.isNullOrBlank()) {
            status(if (result.kind == "ptt_goal") R.string.question_voice_saved else R.string.question_text_saved)
        } else {
            status.visibility = VISIBLE
            status.text = artifact
        }
    }

    fun status(message: Int) {
        status.visibility = VISIBLE
        status.setText(message)
    }

    fun purposes(new: ProtectedStore.PurposeConsent) {
        purposes = new
        updateControls()
    }

    private fun updateControls() {
        send.isEnabled = !locked && !voiceActive
        input.isEnabled = !locked && !voiceActive
        mic.isEnabled = !locked || voiceActive
        settings.isEnabled = !locked && !voiceActive && purposes != null
    }

    private fun showPurposes() {
        val current = purposes ?: return
        val enabled = listOf(current.sync, current.cloudAi, current.share)
        val labels = items.mapIndexed { index, (_, title, _) ->
            resources.getString(R.string.purpose_state, resources.getString(title),
                resources.getString(if (enabled[index]) R.string.purpose_allowed else R.string.purpose_not_allowed))
        }
        AlertDialog.Builder(context).setTitle(R.string.question_purposes).setItems(labels.toTypedArray()) { _, index ->
            val (key, title, reason) = items[index]
            AlertDialog.Builder(context).setTitle(title).setMessage(reason)
                .setPositiveButton(if (enabled[index]) R.string.purpose_revoke else R.string.purpose_allow) { _, _ ->
                    consent(key, !enabled[index])
                }
                .setNegativeButton(if (enabled[index]) R.string.purpose_keep_current else R.string.purpose_deny) { _, _ ->
                    if (!enabled[index]) status(R.string.purpose_denied)
                }.show()
        }.setNegativeButton(android.R.string.cancel, null).show()
    }

    private fun artifactText(raw: String): String? = buildList {
        val artifact = JSONObject(raw)
        artifact.optJSONArray("transcripts")?.let { transcripts ->
            for (i in 0 until transcripts.length()) add(transcripts.getJSONObject(i).getString("text"))
        }
        artifact.optJSONObject("answer")?.getString("message")?.let(::add)
    }.filter(String::isNotBlank).joinToString("\n").ifBlank { null }

    private fun button(key: Int, label: Int, activate: () -> Unit) = Button(context).apply {
        id = key
        setText(label)
        setOnClickListener { activate() }
    }
}
