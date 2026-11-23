package co.twoweeks.memoed

import co.twoweeks.memoed.store.ProtectedStore

import android.content.Context
import android.os.Build
import android.os.SystemClock
import android.text.InputType
import android.view.View
import android.widget.Button
import android.widget.CheckBox
import android.widget.Chronometer
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import java.util.UUID
import java.util.Date

internal class MemoryView(
    context: Context,
    pickMedia: () -> Unit,
    captureMedia: (MediaKind) -> Unit,
    toggleRecording: () -> Unit,
    save: (String, Boolean, UUID) -> Unit,
    search: (String) -> Unit,
    val question: QuestionView,
    private val openOriginal: (AppServices.Evidence) -> Unit,
    private val prepare: (AppServices.Evidence) -> Unit,
    correct: (AppServices.Evidence, String) -> Unit,
    private val openLatest: (AppServices.LatestRecord) -> Unit = {},
    openFeedOriginal: (AppServices.LatestRecord, View) -> Unit,
    loadOlder: () -> Unit,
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
    private val pickButton = Button(context).apply {
        id = R.id.pick_media
        setText(R.string.pick_media)
        setOnClickListener { pickMedia() }
    }
    private val photoButton = Button(context).apply {
        id = R.id.capture_photo
        setText(R.string.capture_photo)
        setOnClickListener { captureMedia(MediaKind.PHOTO) }
    }
    private val videoButton = Button(context).apply {
        id = R.id.capture_video
        setText(R.string.capture_video)
        setOnClickListener { captureMedia(MediaKind.VIDEO) }
    }
    private val recordButton = Button(context).apply {
        id = R.id.record_media
        setText(R.string.record_media)
        setOnClickListener { toggleRecording() }
    }
    private val timer = Chronometer(context).apply {
        id = R.id.recording_timer
        format = resources.getString(R.string.recording_timer_format)
        visibility = GONE
    }
    val feed = MemoryFeedView(context, openFeedOriginal, loadOlder)
    private val latestHeading = TextView(context).apply {
        setText(R.string.latest_record)
        textSize = 18f
        if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }
    private val latestButton = Button(context).apply { id = R.id.latest_open_original }
    private var latestRecord: AppServices.LatestRecord? = null
    private val latestClose = Button(context).apply {
        id = R.id.latest_close_original
        setText(R.string.question_close_original)
        setOnClickListener {
            clearLatestOriginal()
            if (latestRecord != null) latestButton.requestFocus()
        }
        visibility = GONE
    }
    private val latestStatus = TextView(context).apply {
        id = R.id.latest_original_status
        setText(R.string.original_unavailable)
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        visibility = GONE
    }
    private val latestText = OriginalView(context, quoteId = R.id.latest_text_original)
    private val latestMedia = MediaOriginalView(context, R.id.latest_media_original, View.NO_ID)
    private val latest = LinearLayout(context).apply {
        id = R.id.latest_record
        orientation = VERTICAL
        visibility = GONE
        listOf(latestHeading, latestButton, latestClose, latestStatus, latestText, latestMedia).forEach(::addView)
    }
    private var recording = false
    private var mediaWriting = false
    private var busy = false

    init {
        orientation = VERTICAL
        val inset = (24 * resources.displayMetrics.density).toInt()
        setPadding(inset, 0, inset, inset)
        val camera = LinearLayout(context).apply {
            addView(photoButton, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
            addView(videoButton, LayoutParams(0, LayoutParams.WRAP_CONTENT, 1f))
        }
        listOf(note, reference, saveButton, recordButton, camera, pickButton, timer, query, searchButton,
            status, latest, question, results, original, feed).forEach(::addView)
    }

    fun setBusy(busy: Boolean) {
        this.busy = busy
        updateCaptureControls()
        query.isEnabled = !busy
        note.isEnabled = !busy
        reference.isEnabled = !busy
        original.setBusy(busy)
        saveButton.isEnabled = !busy
        searchButton.isEnabled = !busy
        latestButton.isEnabled = !busy
        feed.setBusy(busy || mediaWriting)
        question.lock(busy || mediaWriting)
    }

    fun setMediaWriting(writing: Boolean) {
        mediaWriting = writing
        feed.setBusy(busy || mediaWriting)
        question.lock(busy || mediaWriting)
        updateCaptureControls()
    }

    fun recording(active: Boolean) {
        if (recording == active) return
        recording = active
        recordButton.setText(if (active) R.string.stop_recording else R.string.record_media)
        timer.visibility = if (active) VISIBLE else GONE
        if (active) {
            timer.base = SystemClock.elapsedRealtime()
            timer.start()
            showStatus(R.string.recording_started)
        } else timer.stop()
        updateCaptureControls()
    }

    private fun updateCaptureControls() {
        pickButton.isEnabled = !busy && !mediaWriting
        photoButton.isEnabled = pickButton.isEnabled
        videoButton.isEnabled = pickButton.isEnabled
        recordButton.isEnabled = recording || (!busy && !mediaWriting)
    }

    fun showLatest(record: AppServices.LatestRecord?) {
        if (latestRecord == record) return
        clearLatestOriginal()
        latestRecord = record
        latest.visibility = if (record == null) GONE else VISIBLE
        latestButton.visibility = latest.visibility
        latestButton.setOnClickListener(null)
        if (record != null) {
            val date = Date(record.recordedAtMs)
            latestButton.text = resources.getString(R.string.media_original_label, resources.getString(record.label),
                android.text.format.DateFormat.getDateFormat(context).format(date),
                android.text.format.DateFormat.getTimeFormat(context).format(date))
            latestButton.setOnClickListener { openLatest(record) }
        } else latestButton.text = ""
    }

    fun showLatestText(text: String) {
        clearLatestOriginal()
        latestClose.visibility = VISIBLE
        latestText.show(null, text)
    }

    fun showLatestMedia(kind: MediaKind, reader: ProtectedStore.MediaReader) {
        clearLatestOriginal()
        latestMedia.show(kind, reader)
        latestClose.visibility = VISIBLE
    }

    fun showLatestUnavailable() {
        clearLatestOriginal()
        latestButton.visibility = if (latestRecord == null) GONE else VISIBLE
        latest.visibility = VISIBLE
        latestStatus.visibility = VISIBLE
        latestClose.visibility = VISIBLE
    }

    fun clearLatestOriginal() {
        latestClose.visibility = GONE
        latestStatus.visibility = GONE
        latestText.clear()
        latestMedia.clear()
        if (latestRecord == null) latest.visibility = GONE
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

    fun clearOriginal() {
        original.clear()
        clearLatestOriginal()
    }

    fun invalidateOriginalSource(sourceId: String) {
        feed.removeSource(sourceId)
        if (latestRecord?.id == sourceId) showLatest(null)
        question.clearOriginalSource(sourceId)
        for (index in results.childCount - 1 downTo 0) {
            if (results.getChildAt(index).tag == sourceId) results.removeViewAt(index)
        }
        results.getChildAt(1)?.id = R.id.memory_result
        results.getChildAt(2)?.id = R.id.open_original
        results.getChildAt(3)?.id = R.id.prepare_memory
        clearSearchOriginal(sourceId)
    }

    fun clearSearchOriginal(sourceId: String) {
        original.clearSource(sourceId)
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
                tag = evidence.sourceId
                setText(memoryPurposeLabel(evidence.purpose))
            })
            results.addView(TextView(context).apply {
                tag = evidence.sourceId
                if (index == 0) id = R.id.memory_result
                text = evidence.excerpt
                textSize = 18f
            })
            results.addView(Button(context).apply {
                tag = evidence.sourceId
                if (index == 0) id = R.id.open_original
                setText(R.string.open_original)
                setOnClickListener { openOriginal(evidence) }
            })
            results.addView(Button(context).apply {
                tag = evidence.sourceId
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
