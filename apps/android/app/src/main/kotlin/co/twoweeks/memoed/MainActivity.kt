package co.twoweeks.memoed

import android.Manifest
import android.app.Activity
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.StoreException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlin.math.roundToInt

class MainActivity : Activity() {
    private val screenScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var memory: MemoryView
    private lateinit var heading: TextView
    private lateinit var preparation: PreparationView
    private lateinit var tabs: RadioGroup
    private lateinit var content: ScrollView
    private var feedCursor: ProtectedStore.LocalSourceCursor? = null
    private var feedPages = 1
    private val feedRequests = FeedRequests()
    private var pendingFeedReload: Long? = null
    private var feedOriginal: Pair<String, Dialog>? = null
    private var restoreFeedFocus: (() -> Unit)? = null
    private var showingPreparation = false
    private var hasSources: Boolean? = null
    private var busy = false
    private var noteWrite: Deferred<String>? = null
    private var mediaWrite: Deferred<MediaWriteResult>? = null
    private var mediaFailureMessage = R.string.media_import_failed
    private var cameraOutput: CameraOutput? = null
    private var activeRecording: RecordingSession? = null
    private var foreground = false
    private var startOnResume = false
    private var voiceOnResume = false
    private var voiceCapture: VoiceQuestionSession? = null
    private data class ScreenState(
        val draft: MemoryView.Draft,
        val write: Deferred<String>?,
        val media: Deferred<MediaWriteResult>?,
        val mediaFailureMessage: Int,
    )
    private val memoed get() = application as MemoedApplication

    @Suppress("DEPRECATION")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val navigation = getPreferences(MODE_PRIVATE)
        val savedTab = navigation.getBoolean(SELECTED_PREPARATION, false)
        val retained = lastNonConfigurationInstance as? ScreenState
        cameraOutput = memoed.cameraOutputs.restoreAndPrune(savedInstanceState?.getBundle(PENDING_CAMERA))

        heading = TextView(this).apply {
            id = R.id.screen_heading
            textSize = 28f
            setPadding(dp(24), dp(32), dp(24), dp(24))
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        }
        preparation = PreparationView(this)
        memory = MemoryView(
            context = this,
            pickMedia = ::pickMedia,
            captureMedia = ::captureMedia,
            toggleRecording = ::toggleRecording,
            question = QuestionView(this, ::submitQuestion, ::toggleVoiceQuestion, ::cancelVoiceQuestion,
                ::setPurposeConsent, ::openQuestionOriginal, ::startVoiceHold, ::finishVoiceHold),
            save = { body, reference, draft ->
                perform(R.string.note_save_failed) {
                    finishNoteWrite(memoed.writeNote(body, reference, draft))
                }
            },
            search = { query ->
                perform(R.string.search_failed) {
                    memory.clearResults()
                    val results = memoed.useStore { search(query) }
                    refreshFeed()
                    memory.showResults(results)
                }
            },
            openOriginal = ::openSearchOriginal,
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
                    memory.question.closeOriginal()
                    val corrected = try {
                        memoed.correct(evidence, body)
                        true
                    } catch (_: AppServices.SavedSearchPending) {
                        false
                    }
                    memory.clearResults()
                    refreshFeed()
                    if (corrected) preparation.show(memoed.useStore { preparations() })
                    else preparation.showUnavailable()
                    renderTab()
                    memory.showStatus(if (corrected) R.string.correction_saved else R.string.note_saved_search_pending)
                }
            },
            openLatest = ::openLatest,
            openFeedOriginal = ::openFeedOriginal,
            loadOlder = ::loadOlder,
        )
        retained?.draft?.let(memory::restore)
        val section = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(heading, MATCH_PARENT, WRAP_CONTENT)
            addView(memory, MATCH_PARENT, WRAP_CONTENT)
            addView(preparation, MATCH_PARENT, WRAP_CONTENT)
        }
        content = ScrollView(this).apply {
            id = R.id.memory_scroll
            addView(section, MATCH_PARENT, WRAP_CONTENT)
        }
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
        screenScope.launch {
            try {
                memory.question.purposes(memoed.useStore { purposeConsent() })
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                memory.question.status(R.string.question_failed)
            }
        }
        val resumedWrite = retained?.write
        if (resumedWrite != null) {
            perform(R.string.note_save_failed) {
                try {
                    finishNoteWrite(resumedWrite)
                } finally {
                    if (hasSources != true) refreshFeed()
                }
            }
        } else {
            perform(R.string.store_unavailable) {
                val (saved, items, recoveryStatus) = memoed.useStore {
                    Triple(hasSavedSources(), preparations(), when {
                        unresolvedCaptures > 0 -> R.string.capture_recovery_pending
                        recoveredCaptures > 0 -> R.string.capture_recovered
                        else -> null
                    })
                }
                hasSources = saved
                preparation.show(items)
                refreshFeed()
                memory.question.show(memoed.useStore { questions.restore() })
                renderTab()
                recoveryStatus?.let(memory::showStatus)
            }
        }
        retained?.media?.let { observeMediaWrite(it, retained.mediaFailureMessage) }
        if (cameraOutput != null) memory.setMediaWriting(true)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        cameraOutput?.let { outState.putBundle(PENDING_CAMERA, it.state()) }
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onRetainNonConfigurationInstance(): Any =
        ScreenState(memory.draft(), noteWrite, mediaWrite, mediaFailureMessage)

    override fun onResume() {
        super.onResume()
        foreground = true
        reloadRefusedFeedIfActive()
        if (startOnResume) {
            startOnResume = false
            startRecording()
        }
        if (voiceOnResume) {
            voiceOnResume = false
            startVoiceQuestion()
        }
    }

    override fun onPause() {
        foreground = false
        restoreFeedFocus = null
        stopRecording(interrupted = true)
        interruptVoiceQuestion()
        feedOriginal?.second?.dismiss()
        memory.clearLatestOriginal()
        memory.question.closeOriginal()
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) restoreFeedFocus?.invoke()
    }

    @Suppress("DEPRECATION")
    private fun pickMedia() {
        try {
            startActivityForResult(CaptureCoordinator.picker(), PICK_MEDIA)
        } catch (_: ActivityNotFoundException) {
            memory.showStatus(R.string.media_picker_unavailable)
        }
    }

    @Suppress("DEPRECATION")
    private fun captureMedia(kind: MediaKind) {
        if (busy || mediaWrite != null || cameraOutput != null) return
        try {
            val output = memoed.cameraOutputs.create(kind)
            cameraOutput = output
            memory.setMediaWriting(true)
            startActivityForResult(memoed.cameraIntent(output.intent(this)), CAPTURE_CAMERA)
        } catch (_: Exception) {
            val output = cameraOutput
            cameraOutput = null
            output?.let(memoed.cameraOutputs::release)
            memory.setMediaWriting(false)
            pickMedia()
        }
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == CAPTURE_CAMERA) {
            val output = cameraOutput
            cameraOutput = null
            when {
                resultCode != RESULT_OK -> {
                    output?.let(memoed.cameraOutputs::release)
                    memory.setMediaWriting(false)
                    memory.showStatus(R.string.media_picker_cancelled)
                }
                output == null -> {
                    memory.setMediaWriting(false)
                    memory.showStatus(R.string.camera_save_failed)
                }
                else -> observeMediaWrite(memoed.saveCameraOutput(output), R.string.camera_save_failed)
            }
            return
        }
        if (requestCode != PICK_MEDIA) return
        if (resultCode != RESULT_OK) {
            memory.showStatus(R.string.media_picker_cancelled)
            return
        }
        val uri = data?.data
        if (uri == null) memory.showStatus(R.string.media_import_failed)
        else observeMediaWrite(memoed.importMedia(uri))
    }

    private fun toggleRecording() {
        if (activeRecording != null) stopRecording()
        else if (hasMicrophone()) startRecording()
        else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), RECORD_AUDIO)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == VOICE_AUDIO || requestCode == HOLD_VOICE_AUDIO) {
            if (grantResults.firstOrNull() != PackageManager.PERMISSION_GRANTED || !hasMicrophone()) {
                memory.question.status(R.string.microphone_denied)
            } else if (requestCode == VOICE_AUDIO) {
                if (foreground) startVoiceQuestion() else voiceOnResume = true
            }
            return
        }
        if (requestCode != RECORD_AUDIO) return
        if (grantResults.isEmpty() || !hasMicrophone()) memory.showStatus(R.string.microphone_denied)
        else if (foreground) startRecording() else startOnResume = true
    }

    private fun startRecording() {
        if (!foreground || showingPreparation || !hasMicrophone() || mediaWrite != null) return
        val session = RecordingSession()
        activeRecording = session
        memory.recording(true)
        observeMediaWrite(memoed.record(session))
    }

    private fun stopRecording(interrupted: Boolean = false) {
        activeRecording?.let {
            it.stop(interrupted)
            memory.recording(false)
        }
    }

    private fun submitQuestion(input: String) {
        perform(R.string.question_failed) {
            memory.question.clearLocalResults()
            val locale = resources.configuration.locales[0].language
            memory.question.show(memoed.askText(input, locale), clearInput = true)
        }
    }

    private fun openQuestionOriginal(match: Questions.LocalOriginal) {
        if (!memory.question.hasOriginal(match)) return
        perform(R.string.original_unavailable) {
            var epoch = feedRequests.current
            memory.question.closeOriginal()
            val quote = try {
                memoed.useStore { openOriginalText(match.evidence) }
            } catch (failure: Exception) {
                epoch = refuseOriginal(match.evidence.sourceId, epoch, failure) ?: return@perform
                null
            }
            if (canShowOriginal(epoch)) memory.question.showOriginal(match, quote)
        }
    }

    private fun toggleVoiceQuestion() {
        val current = voiceCapture
        if (current != null) {
            if (!current.hold) finishVoiceQuestion(current)
            return
        }
        if (hasMicrophone()) startVoiceQuestion()
        else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), VOICE_AUDIO)
    }

    private fun startVoiceHold() {
        if (voiceCapture != null) return
        if (hasMicrophone()) startVoiceQuestion(hold = true)
        else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), HOLD_VOICE_AUDIO)
    }

    private fun finishVoiceHold(cancelled: Boolean) {
        voiceCapture?.let {
            if (it.hold) finishVoiceQuestion(it, if (cancelled) VoiceQuestionEnd.INTERRUPTED else VoiceQuestionEnd.SUBMIT)
            else if (!cancelled) finishVoiceQuestion(it)
        }
    }

    private fun startVoiceQuestion(hold: Boolean = false) {
        if (!foreground || showingPreparation || !hasMicrophone() || mediaWrite != null || busy || voiceCapture != null) return
        val capture = VoiceQuestionSession(hold)
        voiceCapture = capture
        memory.setBusy(true)
        memory.question.clearLocalResults()
        memory.question.recording(true, hold)
        val write = memoed.askVoice(resources.configuration.locales[0].language, capture)
        screenScope.launch {
            try {
                val result = write.await()
                val message = voiceEndMessage(capture)
                when {
                    message != null -> memory.question.status(message)
                    result != null -> memory.question.show(result)
                    else -> memory.question.status(R.string.recording_empty)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: VoiceQuestionInterrupted) {
                memory.question.status(voiceEndMessage(capture) ?: R.string.question_interrupted)
            } catch (_: Exception) {
                memory.question.status(voiceEndMessage(capture) ?: R.string.question_failed)
            } finally {
                voiceCapture = null
                memory.question.recording(false)
                memory.setBusy(false)
            }
        }
    }

    private fun cancelVoiceQuestion() {
        voiceCapture?.let { finishVoiceQuestion(it, VoiceQuestionEnd.CANCELLED) }
    }

    private fun interruptVoiceQuestion() {
        voiceCapture?.let {
            finishVoiceQuestion(it, if (it.hold) VoiceQuestionEnd.INTERRUPTED else VoiceQuestionEnd.CANCELLED)
        }
    }

    private fun finishVoiceQuestion(capture: VoiceQuestionSession, end: VoiceQuestionEnd = VoiceQuestionEnd.SUBMIT) {
        if (capture.finish(end)) memory.question.recording(false)
    }

    private suspend fun voiceEndMessage(capture: VoiceQuestionSession): Int? = when (capture.endIfDecided()) {
        VoiceQuestionEnd.CANCELLED -> R.string.question_cancelled
        VoiceQuestionEnd.INTERRUPTED -> R.string.question_interrupted
        else -> null
    }

    private fun setPurposeConsent(purpose: String, allowed: Boolean) {
        screenScope.launch {
            try {
                memory.question.purposes(memoed.useStore { setPurposeConsent(purpose, allowed) })
                memory.question.status(if (allowed) R.string.purpose_saved else R.string.purpose_revoked)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                memory.question.status(R.string.question_failed)
            }
        }
    }

    private fun observeMediaWrite(write: Deferred<MediaWriteResult>, failureMessage: Int = R.string.media_import_failed) {
        mediaWrite = write
        mediaFailureMessage = failureMessage
        memory.setMediaWriting(true)
        screenScope.launch {
            try {
                val result = write.await()
                if (result.id != null) {
                    hasSources = true
                    renderTab()
                }
                if (result.id != null) refreshFeed()
                memory.showStatus(result.status())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                memory.showStatus(failureMessage)
            } finally {
                activeRecording = null
                mediaWrite = null
                memory.recording(false)
                memory.setMediaWriting(false)
            }
        }
    }

    private suspend fun refreshFeed() {
        val epoch = feedRequests.invalidate()
        clearFeed()
        loadFeed(epoch)
    }

    private fun clearFeed() {
        pendingFeedReload = null
        feedCursor = null
        feedPages = 1
        feedOriginal?.second?.dismiss()
        memory.clearLatestOriginal()
        memory.feed.show(emptyList(), false)
    }

    private suspend fun loadFeed(epoch: Long, afterRefusal: Boolean = false) {
        if (!feedRequests.isCurrent(epoch)) return
        val pagesToLoad = if (afterRefusal) feedPages else 1
        val (page, pageCount) = try {
            memoed.useStore {
                var page = feedPage()
                var count = 1
                while (count < pagesToLoad) {
                    val cursor = page.next ?: break
                    val next = feedPage(cursor)
                    if (next.restarted) {
                        page = next
                        count = 1
                        break
                    }
                    page = next.copy(records = page.records + next.records)
                    count++
                }
                page to count
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (afterRefusal) return
            null to 1
        }
        if (!feedRequests.isCurrent(epoch)) return
        memory.showLatest(page?.records?.firstOrNull())
        memory.feed.show(page?.records.orEmpty(), page?.next != null, keepHeadingVisible = afterRefusal)
        feedCursor = page?.next
        feedPages = pageCount
    }

    private fun reloadRefusedFeedIfActive() {
        if (!memoriesActive()) return
        val epoch = pendingFeedReload ?: return
        pendingFeedReload = null
        screenScope.launch { loadFeed(epoch, afterRefusal = true) }
    }

    private fun memoriesActive() = foreground && !showingPreparation

    private fun canShowOriginal(epoch: Long) = memoriesActive() && feedRequests.isCurrent(epoch)

    private suspend fun refuseOriginal(sourceId: String, epoch: Long, failure: Exception): Long? {
        if (failure is CancellationException) throw failure
        if (!feedRequests.isCurrent(epoch)) return null
        when ((failure as? StoreException)?.code) {
            "ORIGINAL_UNAVAILABLE", "STALE_ORIGINAL", "STALE_WORK_GENERATION" -> Unit
            else -> return epoch
        }
        val refreshedEpoch = feedRequests.invalidateIfCurrent(epoch) ?: return null
        memory.invalidateOriginalSource(sourceId)
        feedOriginal?.takeIf { it.first == sourceId }?.second?.dismiss()
        if (memoriesActive()) loadFeed(refreshedEpoch, afterRefusal = true)
        else pendingFeedReload = refreshedEpoch
        return refreshedEpoch
    }

    private fun loadOlder() {
        val cursor = feedCursor ?: return
        perform(R.string.store_unavailable) {
            val epoch = feedRequests.current
            val page = try {
                memoed.useStore { feedPage(cursor) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (feedRequests.isCurrent(epoch)) refreshFeed()
                throw failure
            }
            if (!feedRequests.isCurrent(epoch)) return@perform
            if (page.restarted) memory.showLatest(page.records.firstOrNull())
            memory.feed.show(page.records, page.next != null, append = !page.restarted)
            feedCursor = page.next
            feedPages = if (page.restarted) 1 else feedPages + 1
        }
    }

    private fun openFeedOriginal(record: AppServices.LatestRecord, row: View) {
        val offset = content.scrollY
        val index = memory.feed.rowIndex(row)
        val accessibilityFocused = row.isAccessibilityFocused
        perform(R.string.original_unavailable) {
            var epoch = feedRequests.current
            val text = OriginalView(this, quoteId = R.id.feed_text_original)
            val media = MediaOriginalView(this, R.id.feed_media_original, View.NO_ID)
            val status = TextView(this).apply { id = R.id.feed_original_status }
            val dialog = Dialog(this)
            val close = Button(this).apply {
                id = R.id.feed_close_original
                setText(R.string.question_close_original)
                setOnClickListener { dialog.dismiss() }
            }
            fun canOpen() = canShowOriginal(epoch)
            var refused = false
            var pendingReader: ProtectedStore.MediaReader? = null
            try {
                val selection = record.media
                if (selection == null) {
                    val original = memoed.readFeedTextOriginal(record)
                    if (!canOpen()) return@perform
                    text.show(null, original)
                } else {
                    val reader = memoed.useStore {
                        openMedia(selection, JSONObject(record.version)).also { pendingReader = it }
                    }
                    if (!canOpen()) return@perform
                    pendingReader = null
                    media.show(selection.kind, reader)
                }
            } catch (failure: Exception) {
                epoch = refuseOriginal(record.id, epoch, failure) ?: return@perform
                if (!canOpen()) return@perform
                refused = true
                status.setText(R.string.original_unavailable)
            } finally {
                pendingReader?.close()
            }
            dialog.setTitle(record.label)
            dialog.setContentView(ScrollView(this).apply {
                addView(LinearLayout(this@MainActivity).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(dp(20), dp(16), dp(20), dp(16))
                    listOf(close, status, text, media).forEach(::addView)
                }, MATCH_PARENT, WRAP_CONTENT)
            })
            feedOriginal = record.id to dialog
            dialog.setOnDismissListener {
                media.clear()
                text.clear()
                feedOriginal = null
                restoreFeedFocus = {
                    restoreFeedFocus = null
                    if (canOpen() && refused) {
                        memory.feed.focusAfterRefusal(record.id, index, accessibilityFocused)
                    } else if (canOpen() && row.isAttachedToWindow) {
                        row.isFocusableInTouchMode = true
                        row.requestFocus()
                        content.scrollTo(0, offset)
                        content.postOnAnimation {
                            if (canOpen() && row.hasFocus() && feedOriginal == null) content.scrollTo(0, offset)
                        }
                        if (accessibilityFocused) row.performAccessibilityAction(
                            android.view.accessibility.AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null)
                    }
                }
                if (hasWindowFocus()) restoreFeedFocus?.invoke()
            }
            dialog.show()
            dialog.window?.setLayout(MATCH_PARENT, WRAP_CONTENT)
            close.requestFocus()
        }
    }

    private fun openLatest(record: AppServices.LatestRecord) {
        perform(R.string.original_unavailable) {
            val epoch = feedRequests.current
            try {
                val media = record.media
                if (media == null) {
                    val text = memoed.useStore { openOriginalText(record) }
                    if (canShowOriginal(epoch)) memory.showLatestText(text)
                } else {
                    val reader = memoed.useStore { openMedia(media, JSONObject(record.version)) }
                    if (canShowOriginal(epoch)) memory.showLatestMedia(media.kind, reader) else reader.close()
                }
            } catch (failure: Exception) {
                val current = refuseOriginal(record.id, epoch, failure) ?: return@perform
                if (canShowOriginal(current)) memory.showLatestUnavailable()
            }
        }
    }

    private fun openSearchOriginal(evidence: AppServices.Evidence) {
        perform(R.string.original_unavailable) {
            val epoch = feedRequests.current
            memory.clearSearchOriginal(evidence.sourceId)
            try {
                val text = memoed.useStore { openOriginalText(evidence) }
                if (canShowOriginal(epoch)) memory.showOriginal(evidence, text)
            } catch (failure: Exception) {
                val current = refuseOriginal(evidence.sourceId, epoch, failure) ?: return@perform
                if (canShowOriginal(current)) memory.showStatus(R.string.original_unavailable)
            }
        }
    }

    private suspend fun finishNoteWrite(write: Deferred<String>) {
        noteWrite = write
        try {
            val searchable = try {
                write.await()
                true
            } catch (_: AppServices.SavedSearchPending) {
                false
            }
            refreshFeed()
            hasSources = true
            renderTab()
            memory.noteSaved(searchable)
        } finally {
            noteWrite = null
        }
    }

    override fun onDestroy() {
        if (isFinishing) cameraOutput?.let(memoed.cameraOutputs::release)
        screenScope.cancel()
        super.onDestroy()
    }

    private fun renderTab() {
        if (showingPreparation) {
            stopRecording(interrupted = true)
            interruptVoiceQuestion()
            feedOriginal?.second?.dismiss()
            memory.clearLatestOriginal()
            memory.question.closeOriginal()
        }
        memory.visibility = if (showingPreparation) View.GONE else View.VISIBLE
        preparation.visibility = if (showingPreparation) View.VISIBLE else View.GONE
        heading.setText(when {
            showingPreparation && preparation.hasItems == false -> R.string.preparation_empty
            showingPreparation -> R.string.preparation_tab
            hasSources == false -> R.string.memory_empty
            else -> R.string.memory_tab
        })
        reloadRefusedFeedIfActive()
    }

    private fun perform(failureMessage: Int, action: suspend () -> Unit) {
        if (busy || voiceCapture != null) return
        busy = true
        memory.setBusy(true)
        screenScope.launch {
            try {
                action()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                if (failureMessage == R.string.question_failed) memory.question.status(failureMessage)
                else memory.showStatus(failureMessage)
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
        const val PICK_MEDIA = 101
        const val RECORD_AUDIO = 102
        const val VOICE_AUDIO = 103
        const val HOLD_VOICE_AUDIO = 104
        const val CAPTURE_CAMERA = 105
        const val PENDING_CAMERA = "pendingCamera"
    }
}
