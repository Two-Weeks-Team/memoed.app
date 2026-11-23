package co.twoweeks.memoed

import android.app.AlertDialog
import android.content.Context
import android.text.InputType
import android.view.KeyEvent
import android.view.MotionEvent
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
    private val open: (Questions.LocalOriginal) -> Unit = {},
    private val startHold: () -> Unit,
    private val finishHold: (Boolean) -> Unit,
) : LinearLayout(context) {
    private val input = EditText(context).apply {
        id = R.id.question_input
        setHint(R.string.question_hint)
        inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
        isSaveEnabled = false
    }
    private val label = TextView(context).apply {
        id = R.id.question_label
        labelFor = R.id.question_input
        setText(R.string.question_hint)
        if (android.os.Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }
    private val send = button(R.id.question_submit, R.string.question_submit) { submit(input.text.toString()) }
    private val mic = button(R.id.question_voice, R.string.question_hold_voice, voice).apply {
        var pointer = -1
        setOnTouchListener { view, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    pointer = event.getPointerId(0)
                    view.isPressed = true
                    startHold()
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP, MotionEvent.ACTION_CANCEL -> {
                    val cancelled = event.actionMasked == MotionEvent.ACTION_CANCEL
                    if (pointer != -1 && (cancelled || event.getPointerId(event.actionIndex) == pointer)) {
                        pointer = -1
                        view.isPressed = false
                        finishHold(cancelled)
                    }
                }
            }
            true
        }
        setOnKeyListener { view, key, event ->
            if (key != KeyEvent.KEYCODE_SPACE) false
            else {
                if (event.action == KeyEvent.ACTION_UP && !event.isCanceled) view.performClick()
                true
            }
        }
    }
    private val tapToggle = button(R.id.question_voice_toggle, R.string.question_voice, voice)
    private val stop = button(R.id.question_cancel, R.string.question_cancel, cancel).apply { visibility = GONE }
    private val status = TextView(context).apply {
        id = R.id.question_status
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = GONE
    }
    private var voiceActive = false
    private var voiceHoldActive = false
    private var locked = false
    private var purposes: ProtectedStore.PurposeConsent? = null
    private val items = listOf(
        Triple("sync", R.string.purpose_sync, R.string.purpose_sync_reason),
        Triple("cloudAi", R.string.purpose_ai, R.string.purpose_ai_reason),
        Triple("share", R.string.purpose_share, R.string.purpose_share_reason),
    )
    private val settings = button(R.id.question_purposes, R.string.question_purposes, ::showPurposes)
    private val localResults = LinearLayout(context).apply {
        id = R.id.question_local_results
        orientation = VERTICAL
        visibility = GONE
    }
    private val original = OriginalView(context, quoteId = R.id.question_original)
    private val originalStatus = TextView(context).apply {
        id = R.id.question_original_status
        accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = GONE
    }
    private val close = button(R.id.question_close_original, R.string.question_close_original, ::closeOriginal)
        .apply { visibility = GONE }
    private var originals: List<Questions.LocalOriginal> = emptyList()

    init {
        orientation = VERTICAL
        listOf(label, input, send, mic, tapToggle, stop, status, settings, localResults, original, originalStatus, close).forEach(::addView)
        updateControls()
    }

    fun lock(value: Boolean) {
        locked = value
        updateControls()
    }

    fun recording(active: Boolean, hold: Boolean = false) {
        voiceActive = active
        voiceHoldActive = active && hold
        mic.setText(when {
            voiceHoldActive -> R.string.question_release_voice
            active -> R.string.question_finish_voice
            else -> R.string.question_hold_voice
        })
        tapToggle.setText(if (active && !hold) R.string.question_finish_voice else R.string.question_voice)
        stop.visibility = if (active) VISIBLE else GONE
        if (active) status(R.string.question_recording_voice)
        updateControls()
    }

    fun show(result: Questions.Result?, clearInput: Boolean = false) {
        if (clearInput) input.text.clear()
        clearLocalResults()
        if (result == null) return
        val artifact = result.artifact?.let(::artifactText)
        if (artifact.isNullOrBlank()) {
            status(if (result.kind == "ptt_goal") R.string.question_voice_saved else R.string.question_text_saved)
        } else {
            status.visibility = VISIBLE
            status.text = artifact
        }
        originals = result.localOriginals.filter { it.runId == result.id }
        if (originals.isEmpty()) return
        localResults.visibility = VISIBLE
        localResults.addView(TextView(context).apply {
            setText(R.string.question_local_results)
            if (android.os.Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        })
        originals.forEachIndexed { index, match ->
            localResults.addView(Button(context).apply {
                if (index == 0) id = R.id.question_open_original
                text = resources.getString(R.string.question_open_original, index + 1)
                setOnClickListener { open(match) }
            })
        }
        updateControls()
    }

    fun clearLocalResults() {
        closeOriginal()
        originals = emptyList()
        localResults.removeAllViews()
        localResults.visibility = GONE
    }

    fun hasOriginal(match: Questions.LocalOriginal): Boolean = match in originals

    fun showOriginal(match: Questions.LocalOriginal, quote: String?) {
        closeOriginal()
        if (!hasOriginal(match)) return
        if (quote == null) {
            originalStatus.setText(R.string.original_unavailable)
            originalStatus.visibility = VISIBLE
        } else {
            original.show(match.evidence, quote)
            close.visibility = VISIBLE
        }
    }

    fun closeOriginal() {
        original.clear()
        hideOriginalControls()
    }

    fun clearOriginalSource(sourceId: String) {
        if (original.clearSource(sourceId)) hideOriginalControls()
    }

    private fun hideOriginalControls() {
        originalStatus.text = ""
        originalStatus.visibility = GONE
        close.visibility = GONE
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
        tapToggle.isEnabled = !locked || (voiceActive && !voiceHoldActive)
        settings.isEnabled = !voiceActive && purposes != null
        for (index in 0 until localResults.childCount) {
            localResults.getChildAt(index).isEnabled = !locked && !voiceActive
        }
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
