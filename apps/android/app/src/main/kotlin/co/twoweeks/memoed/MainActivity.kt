package co.twoweeks.memoed

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.StoreException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.UUID

class MainActivity : Activity() {
    private enum class AppTab(val prefValue: String) {
        CAPTURE("capture"),
        MEMORY("memory"),
        PREPARATION("preparation");

        companion object {
            fun fromPref(raw: String?): AppTab = entries.firstOrNull { it.prefValue == raw } ?: CAPTURE
        }
    }

    private data class DraftNote(
        val id: UUID,
        val body: String,
        val reference: Boolean,
        val composerOpen: Boolean,
    )

    private data class ScreenState(
        val draft: DraftNote?,
        val write: Deferred<String>?,
        val media: Deferred<MediaWriteResult>?,
        val mediaFailureMessage: Int,
        val searchScope: ProtectedStore.LocalSourceScope,
        val feedScope: ProtectedStore.LocalSourceScope,
        val openPlanId: String?,
    )

    private data class FeedReturnState(
        val scrollY: Int,
        val rowIndex: Int,
        val recordId: String,
        val accessibilityFocused: Boolean,
        val row: View?,
    )

    private data class OriginalOrigin(
        val tab: AppTab,
        val planId: String?,
    )

    private data class StartupSnapshot(
        val recoveryStatus: Int?,
        val latest: AppServices.LatestRecord?,
        val page: AppServices.FeedPage?,
        val plans: List<AppServices.Plan>?,
        val preparations: List<AppServices.Preparation>?,
        val restoredQuestion: Questions.Result?,
        val purposes: ProtectedStore.PurposeConsent?,
    )

    private val screenScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private lateinit var palette: MemoedPalette
    private lateinit var captureTab: CaptureTabView
    private lateinit var memoryFeed: MemoryFeedView
    private lateinit var preparationView: PreparationView
    private lateinit var planDetailView: PlanDetailView
    private lateinit var originalDetailView: OriginalDetailView
    private lateinit var excerptShareAction: View
    private var shareEvidence: AppServices.Evidence? = null
    private var shareDialog: AlertDialog? = null
    private lateinit var bottomBarContainer: LinearLayout
    private lateinit var tabItems: Map<AppTab, TabNavItem>

    private var selectedTab = AppTab.CAPTURE
    private var searchScope = ProtectedStore.LocalSourceScope.ALL
    private var queuedScopedSearch: String? = null
    private var feedScope = ProtectedStore.LocalSourceScope.ALL
    private var largerReadingText = false

    private var feedCursor: ProtectedStore.LocalSourceCursor? = null
    private var feedPages = 1
    private val feedRequests = FeedRequests()
    private var pendingFeedReload: Long? = null
    private var feedReturnState: FeedReturnState? = null
    private var restoreFeedFocus: (() -> Unit)? = null
    private var cachedFeedRecords: List<AppServices.LatestRecord> = emptyList()
    private var cachedPlans: List<AppServices.Plan> = emptyList()
    private var cachedPreparations: List<AppServices.Preparation> = emptyList()
    private var cachedPurposes: ProtectedStore.PurposeConsent? = null

    private var activeSheetDialog: Dialog? = null
    private var noteDraft: DraftNote? = null
    private var openPlanId: String? = null
    private var originalOpen = false

    private var busy = false
    private var noteWrite: Deferred<String>? = null
    private var mediaWrite: Deferred<MediaWriteResult>? = null
    private var mediaFailureMessage = R.string.media_import_failed
    private var cameraOutput: CameraOutput? = null
    private var activeRecording: RecordingSession? = null
    private var voiceCapture: VoiceQuestionSession? = null
    // Counts Cloud AI revocations on the main thread. A question started before one shows its Cloud AI result withdrawn.
    private var cloudAiWithdrawals = 0L
    private var foreground = false
    private var startOnResume = false
    private var voiceOnResume = false
    private var backCallback: OnBackInvokedCallback? = null

    private val memoed get() = application as MemoedApplication

    private class TabNavItem(
        val root: LinearLayout,
        val pill: FrameLayout,
        val icon: ImageView,
        val label: TextView,
        val badge: TextView?,
    )

    @Suppress("DEPRECATION")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        palette = MemoedPalette(this)
        val prefs = getPreferences(MODE_PRIVATE)
        largerReadingText = prefs.getBoolean(LARGER_READING_TEXT, false)

        // Fresh launcher start opens Capture (`기록`) by default.
        // Rotation, OS Activity restoration, and returning from external camera preserve context via savedInstanceState.
        selectedTab = savedInstanceState?.getString(SELECTED_TAB)?.let(AppTab::fromPref) ?: AppTab.CAPTURE
        savedInstanceState?.getString(SEARCH_SCOPE)?.let { name ->
            ProtectedStore.LocalSourceScope.entries.firstOrNull { it.name == name }?.let { searchScope = it }
        }
        savedInstanceState?.getString(FEED_SCOPE)?.let { name ->
            ProtectedStore.LocalSourceScope.entries.firstOrNull { it.name == name }?.let { feedScope = it }
        }
        openPlanId = savedInstanceState?.getString(OPEN_PLAN_ID)

        val retained = lastNonConfigurationInstance as? ScreenState
        if (retained != null) {
            searchScope = retained.searchScope
            feedScope = retained.feedScope
            noteDraft = retained.draft
            openPlanId = retained.openPlanId ?: openPlanId
        }
        cameraOutput = memoed.cameraOutputs.restoreAndPrune(savedInstanceState?.getBundle(PENDING_CAMERA))
        startOnResume = savedInstanceState?.getBoolean(PENDING_RECORD_RESUME, false) == true
        voiceOnResume = savedInstanceState?.getBoolean(PENDING_VOICE_RESUME, false) == true

        buildViews()
        configureSystemBars()
        registerBackNavigation()

        captureTab.setScope(searchScope)
        memoryFeed.setScope(feedScope)
        applyLargerReadingText(largerReadingText)

        val resumedWrite = retained?.write
        if (resumedWrite != null) {
            screenScope.launch {
                try {
                    cachedPurposes = memoed.useStore { purposeConsent() }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (_: Exception) {
                    // Handled gracefully when user opens Settings
                }
            }
            perform(R.string.note_save_failed) {
                try {
                    finishNoteWrite(resumedWrite, isReading = noteDraft?.reference == true)
                } finally {
                    refreshAllData()
                }
            }
        } else {
            perform(R.string.store_unavailable) {
                val epoch = feedRequests.invalidate()
                val snapshot = memoed.useStore {
                    val status = when {
                        unresolvedCaptures > 0 -> R.string.capture_recovery_pending
                        recoveredCaptures > 0 -> R.string.capture_recovered
                        else -> null
                    }
                    val page = runCatching { feedPage(after = null, scope = feedScope) }.getOrNull()
                    val latest = if (feedScope == ProtectedStore.LocalSourceScope.ALL) {
                        page?.records?.firstOrNull()
                    } else {
                        runCatching { latestRecord() }.getOrNull()
                    }
                    val plans = runCatching { plans() }.getOrNull()
                    val preps = runCatching { preparations() }.getOrNull()
                    val restoredQ = runCatching { questions.restore() }.getOrNull()
                    val consents = runCatching { purposeConsent() }.getOrNull()
                    StartupSnapshot(status, latest, page, plans, preps, restoredQ, consents)
                }
                cachedPurposes = snapshot.purposes
                if (feedRequests.isCurrent(epoch)) {
                    cachedFeedRecords = snapshot.page?.records.orEmpty()
                    captureTab.showLatest(snapshot.latest)
                    memoryFeed.show(cachedFeedRecords, snapshot.page?.next != null)
                    feedCursor = snapshot.page?.next
                    feedPages = 1
                }
                if (snapshot.plans != null && snapshot.preparations != null) {
                    cachedPlans = snapshot.plans
                    cachedPreparations = snapshot.preparations
                    preparationView.showAll(snapshot.plans, snapshot.preparations)
                } else {
                    preparationView.showUnavailable()
                }
                captureTab.showSavedQuestion(snapshot.restoredQuestion)
                snapshot.recoveryStatus?.let { captureTab.showStatus(it) }
                openPlanId?.let { pid ->
                    cachedPlans.firstOrNull { it.id == pid }?.let(planDetailView::show)
                        ?: run { openPlanId = null }
                }
                renderChrome()
            }
        }

        screenScope.launch {
            memoed.automaticMedia.state.collect { update ->
                if (foreground) renderAutomaticMedia(update)
            }
        }
        retained?.media?.let { observeMediaWrite(it, retained.mediaFailureMessage) }
        if (cameraOutput != null) captureTab.setMediaWriting(true)

        // Reopen draft composer sheet across Activity recreation if user had an unsent note/reading open
        val retainedDraft = noteDraft
        if (retainedDraft != null && retainedDraft.composerOpen && resumedWrite == null) {
            window.decorView.post {
                if (!isFinishing && !isDestroyed) {
                    openNoteOrReadingComposer(isReading = retainedDraft.reference, restoreDraft = retainedDraft)
                }
            }
        }
    }

    private fun buildViews() {
        captureTab = CaptureTabView(
            context = this,
            palette = palette,
            onSettings = ::openSettingsSheet,
            onToggleRecording = ::toggleRecording,
            onCapturePhoto = { captureMedia(MediaKind.PHOTO) },
            onCaptureVideo = { captureMedia(MediaKind.VIDEO) },
            onPickLibrary = ::pickMedia,
            onOpenNoteComposer = { openNoteOrReadingComposer(isReading = false) },
            onOpenReadingComposer = { openNoteOrReadingComposer(isReading = true) },
            onSearch = ::runKeywordSearch,
            onAskTextQuestion = ::submitTextQuestion,
            onToggleVoiceQuestion = ::toggleVoiceQuestion,
            onStartVoiceHold = ::startVoiceHold,
            onFinishVoiceHold = ::finishVoiceHold,
            onCancelVoiceQuestion = ::cancelVoiceQuestion,
            onOpenScopeSheet = ::openSearchScopeSheet,
            onClearScope = { changeSearchScope(ProtectedStore.LocalSourceScope.ALL) },
            onSeeAllMemories = { switchTab(AppTab.MEMORY) },
            onOpenLatest = { record -> openOriginalRecord(record, returnToFeed = null) },
            onOpenSearchOriginal = ::openSearchEvidenceOriginal,
            onAddEvidenceToPlan = ::openAddEvidenceToPlanSheet,
            onCorrectEvidence = ::openCorrectionForEvidence,
            onOpenQuestionOriginal = ::openQuestionOriginal,
            onOpenAppSettings = ::openAppSystemSettings,
            loadThumbnail = { record, cb -> decodeMediaPreviewAsync(record, maxDim = 256, cb = cb) },
            loadQuestionAudio = ::loadQuestionAudioAsync,
        )

        memoryFeed = MemoryFeedView(
            context = this,
            open = { record, row ->
                val ret = FeedReturnState(
                    scrollY = memoryFeed.scrollView.scrollY,
                    rowIndex = memoryFeed.rowIndex(row),
                    recordId = record.id,
                    accessibilityFocused = row.isAccessibilityFocused,
                    row = row,
                )
                openOriginalRecord(record, returnToFeed = ret)
            },
            loadOlder = ::loadOlderFeedPage,
            onScopeChanged = { newScope ->
                feedScope = newScope
                screenScope.launch { refreshFeed() }
            },
            onWriteNote = { openNoteOrReadingComposer(isReading = false) },
            onSaveReading = { openNoteOrReadingComposer(isReading = true) },
            onGoCapture = { switchTab(AppTab.CAPTURE) },
            onSettings = ::openSettingsSheet,
            loadFeedMedia = { record, cb -> decodeMediaPreviewAsync(record, maxDim = 1080, cb = cb) },
        )

        preparationView = PreparationView(
            context = this,
            onCreatePlan = { openCreatePlanSheet() },
            onOpenPlan = { plan ->
                openPlanId = plan.id
                planDetailView.show(plan)
                renderChrome()
            },
            onOpenPreparationOriginal = { prep ->
                val rec = prep.record
                if (rec != null) {
                    openOriginalRecord(rec, returnToFeed = null)
                } else {
                    perform(R.string.original_unavailable) {
                        val loaded = memoed.useStore { currentRecord(prep.sourceId) }
                        if (loaded != null) openOriginalRecord(loaded, returnToFeed = null)
                        else captureTab.showStatus(R.string.original_unavailable)
                    }
                }
            },
            onAddPreparationToPlan = ::openAddRecordToPlanSheet,
            onGoSearch = {
                switchTab(AppTab.CAPTURE)
                captureTab.focusSearch()
            },
            onSettings = ::openSettingsSheet,
        )

        planDetailView = PlanDetailView(
            context = this,
            palette = palette,
            onBack = ::closePlanDetail,
            onAddMemories = ::openAddMemoriesToPlanSheet,
            onEditPlan = ::openEditPlanSheet,
            onDeletePlan = ::confirmDeletePlan,
            onOpenRecord = { rec -> openOriginalRecord(rec, returnToFeed = null) },
            onRemoveRecord = ::removeRecordFromPlan,
            onAcknowledgeRecord = ::acknowledgePlanRecord,
            onPruneMissing = ::pruneUnavailablePlanRecords,
        )

        originalDetailView = OriginalDetailView(
            context = this,
            palette = palette,
            onBack = ::closeOriginalDetail,
            onAddToPlan = ::openAddRecordToPlanSheet,
            onCorrect = ::openCorrectionForRecord,
            onAnalyze = ::confirmMediaAnalysis,
        )

        val stage = FrameLayout(this).apply {
            addView(captureTab, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(memoryFeed, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(preparationView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(planDetailView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            addView(originalDetailView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        }

        bottomBarContainer = buildBottomNavigationBar()
        excerptShareAction = palette.textActionButton(getString(R.string.share_original_excerpt), onClick = ::previewExcerptShare).apply {
            id = R.id.share_original_excerpt
        }

        val rootLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(palette.paper)
            addView(stage, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
            addView(excerptShareAction, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                gravity = Gravity.END
                marginEnd = palette.dp(16)
            })
            addView(bottomBarContainer, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }

        if (Build.VERSION.SDK_INT >= 30) {
            WindowCompat.setDecorFitsSystemWindows(window, false)
            ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { view, insets ->
                val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
                view.setPadding(safe.left, safe.top, safe.right, maxOf(safe.bottom, ime.bottom))
                insets
            }
        } else {
            WindowCompat.setDecorFitsSystemWindows(window, true)
        }
        setContentView(rootLayout)
        renderChrome()
    }

    private fun buildBottomNavigationBar(): LinearLayout {
        val wrapper = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(palette.paper)
            addView(palette.hairline())
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(68)
            setPadding(palette.dp(8), palette.dp(6), palette.dp(8), palette.dp(8))
        }

        val items = mutableMapOf<AppTab, TabNavItem>()
        val specs = listOf(
            Triple(AppTab.CAPTURE, R.id.capture_tab, R.string.capture_tab),
            Triple(AppTab.MEMORY, R.id.memory_tab, R.string.memory_tab),
            Triple(AppTab.PREPARATION, R.id.preparation_tab, R.string.preparation_tab),
        )
        for ((tab, viewId, labelRes) in specs) {
            val icon = ImageView(this).apply {
                scaleType = ImageView.ScaleType.FIT_CENTER
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            }
            val pill = FrameLayout(this).apply {
                addView(icon, FrameLayout.LayoutParams(palette.dp(22), palette.dp(22), Gravity.CENTER))
            }
            var badge: TextView? = null
            val iconHost: View = if (tab == AppTab.PREPARATION) {
                badge = TextView(this).apply {
                    id = R.id.preparation_badge
                    setTextColor(palette.paper)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    gravity = Gravity.CENTER
                    background = palette.roundedBg(palette.cautionInk, 999f)
                    setPadding(palette.dp(5), palette.dp(1), palette.dp(5), palette.dp(1))
                    minWidth = palette.dp(18)
                    visibility = View.GONE
                }
                FrameLayout(this).apply {
                    addView(pill, FrameLayout.LayoutParams(palette.dp(56), palette.dp(32), Gravity.CENTER))
                    addView(
                        badge,
                        FrameLayout.LayoutParams(WRAP_CONTENT, palette.dp(18), Gravity.TOP or Gravity.END).apply {
                            marginEnd = palette.dp(4)
                        },
                    )
                }
            } else {
                pill.apply { layoutParams = LinearLayout.LayoutParams(palette.dp(56), palette.dp(32)) }
            }

            val label = TextView(this).apply {
                setText(labelRes)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                gravity = Gravity.CENTER
                maxLines = 1
            }
            val itemLayout = LinearLayout(this).apply {
                id = viewId
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                minimumHeight = palette.dp(56)
                isClickable = true
                isFocusable = true
                addView(iconHost, LinearLayout.LayoutParams(palette.dp(64), palette.dp(34)))
                addView(label, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = palette.dp(2) })
                setOnClickListener { switchTab(tab) }
            }
            row.addView(itemLayout, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            items[tab] = TabNavItem(itemLayout, pill, icon, label, badge)
        }
        tabItems = items
        wrapper.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        return wrapper
    }

    private fun configureSystemBars() {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = !palette.isDark
        controller.isAppearanceLightNavigationBars = !palette.isDark
    }

    private fun registerBackNavigation() {
        if (Build.VERSION.SDK_INT >= 33) {
            val cb = OnBackInvokedCallback { handleBackNavigation() }
            backCallback = cb
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, cb)
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        handleBackNavigation()
    }

    private fun handleBackNavigation() {
        when {
            originalOpen -> closeOriginalDetail()
            openPlanId != null -> closePlanDetail()
            selectedTab == AppTab.CAPTURE && captureTab.isInSearchMode -> captureTab.clearSearch()
            selectedTab != AppTab.CAPTURE -> switchTab(AppTab.CAPTURE)
            else -> finish()
        }
    }

    private fun switchTab(tab: AppTab) {
        if (tab != AppTab.CAPTURE) {
            stopRecording(interrupted = true)
            interruptVoiceQuestion()
            captureTab.stopQuestionAudio()
            captureTab.clearSearchFocus()
        }
        closeOriginalDetail(restoreFocus = false)
        closePlanDetail()
        selectedTab = tab
        renderChrome()
        reloadRefusedFeedIfActive()
    }

    private fun renderChrome() {
        val detailVisible = originalOpen || openPlanId != null
        captureTab.visibility = if (!detailVisible && selectedTab == AppTab.CAPTURE) View.VISIBLE else View.GONE
        memoryFeed.visibility = if (!detailVisible && selectedTab == AppTab.MEMORY) View.VISIBLE else View.GONE
        preparationView.visibility = if (!detailVisible && selectedTab == AppTab.PREPARATION) View.VISIBLE else View.GONE
        planDetailView.visibility = if (!originalOpen && openPlanId != null) View.VISIBLE else View.GONE
        originalDetailView.visibility = if (originalOpen) View.VISIBLE else View.GONE
        bottomBarContainer.visibility = if (detailVisible) View.GONE else View.VISIBLE
        excerptShareAction.visibility = if (shareEvidence?.let(::isCurrentShareEvidence) == true) View.VISIBLE else View.GONE

        val reviewCount = cachedPlans.sumOf { it.needsReviewCount }
        tabItems.forEach { (tab, nav) ->
            val active = tab == selectedTab
            val iconRes = when (tab) {
                AppTab.CAPTURE -> if (active) R.drawable.ic_add_circle_filled else R.drawable.ic_add_circle_outline
                AppTab.MEMORY -> if (active) R.drawable.ic_layers_filled else R.drawable.ic_layers_outline
                AppTab.PREPARATION -> if (active) R.drawable.ic_bookmark_filled else R.drawable.ic_bookmark_outline
            }
            val tint = if (active) palette.accent else palette.ink
            nav.pill.background = if (active) palette.roundedBg(palette.accentWash, 999f) else null
            nav.icon.setImageDrawable(palette.tintedIcon(iconRes, tint))
            nav.label.setTextColor(tint)
            nav.label.setTypeface(Typeface.SANS_SERIF, if (active) Typeface.BOLD else Typeface.NORMAL)
            nav.root.isSelected = active
            nav.badge?.apply {
                if (reviewCount > 0) {
                    text = reviewCount.toString()
                    visibility = View.VISIBLE
                } else {
                    visibility = View.GONE
                }
            }
        }
    }

    // ---------- Data Refresh ----------

    private suspend fun refreshAllData() {
        refreshFeed()
        refreshPreparations()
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
        cachedFeedRecords = emptyList()
        memoryFeed.show(emptyList(), hasOlder = false)
    }

    private suspend fun loadFeed(epoch: Long, afterRefusal: Boolean = false) {
        if (!feedRequests.isCurrent(epoch)) return
        val pagesToLoad = if (afterRefusal) feedPages else 1
        val (latest, page, pageCount) = try {
            memoed.useStore {
                var page = feedPage(after = null, scope = feedScope)
                var count = 1
                while (count < pagesToLoad) {
                    val cursor = page.next ?: break
                    val next = feedPage(cursor, feedScope)
                    if (next.restarted) {
                        page = next
                        count = 1
                        break
                    }
                    page = next.copy(records = page.records + next.records)
                    count++
                }
                val latest = if (feedScope == ProtectedStore.LocalSourceScope.ALL) {
                    page.records.firstOrNull()
                } else {
                    latestRecord()
                }
                Triple(latest, page, count)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            if (afterRefusal) return
            Triple(null, null, 1)
        }
        if (!feedRequests.isCurrent(epoch)) return
        cachedFeedRecords = page?.records.orEmpty()
        captureTab.showLatest(latest)
        memoryFeed.show(cachedFeedRecords, page?.next != null, keepHeadingVisible = afterRefusal)
        feedCursor = page?.next
        feedPages = pageCount
    }

    private suspend fun refreshPreparations() {
        val (plans, preps) = try {
            memoed.useStore { plans() to preparations() }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            preparationView.showUnavailable()
            return
        }
        cachedPlans = plans
        cachedPreparations = preps
        preparationView.showAll(plans, preps)
        openPlanId?.let { pid ->
            val current = plans.firstOrNull { it.id == pid }
            if (current != null) planDetailView.show(current) else closePlanDetail()
        }
        renderChrome()
    }

    private fun currentOrigin() = OriginalOrigin(selectedTab, openPlanId)

    private fun memoriesActive() = foreground && selectedTab != AppTab.PREPARATION

    private fun canShowOriginal(epoch: Long, origin: OriginalOrigin) =
        foreground && feedRequests.isCurrent(epoch) && currentOrigin() == origin

    private fun reloadRefusedFeedIfActive() {
        if (!memoriesActive()) return
        val epoch = pendingFeedReload ?: return
        pendingFeedReload = null
        screenScope.launch { loadFeed(epoch, afterRefusal = true) }
    }

    private suspend fun refuseOriginal(sourceId: String, revision: Long, epoch: Long, failure: Exception): Long? {
        if (failure is CancellationException) throw failure
        val requestIsCurrent = feedRequests.isCurrent(epoch)
        val code = (failure as? StoreException)?.code
        var throughRevision = when (code) {
            "STALE_ORIGINAL", "ORIGINAL_INTEGRITY_FAILED" -> revision
            "ORIGINAL_UNAVAILABLE", "STALE_WORK_GENERATION" -> null
            else -> return epoch.takeIf { requestIsCurrent }
        }
        // An older detail request cannot open, but a confirmed removal or newer version still applies to the current scope,
        // including previews pinned to versions between the refused and the current one.
        if (!requestIsCurrent) {
            val currentRevision = memoed.useStore { currentRecord(sourceId) }
                ?.let { JSONObject(it.version).getLong("rowRevision") }
            if (currentRevision != null && (code != "STALE_ORIGINAL" || currentRevision == revision)) return null
            throughRevision = currentRevision?.minus(1) // null: the source is gone, so every version is stale
        }

        val refusalEpoch = if (requestIsCurrent) epoch else feedRequests.current
        val refreshedEpoch = feedRequests.invalidateIfCurrent(refusalEpoch) ?: return null
        FeedMediaCache.invalidateAll()
        cachedFeedRecords = cachedFeedRecords.filterNot { it.id == sourceId }
        memoryFeed.removeSource(sourceId)
        captureTab.invalidateOriginalSource(sourceId, throughRevision)
        if (originalOpen && originalDetailView.currentRecordId == sourceId) {
            closeOriginalDetail(restoreFocus = false)
        }
        if (memoriesActive()) {
            loadFeed(refreshedEpoch, afterRefusal = true)
        } else {
            pendingFeedReload = refreshedEpoch
        }
        if (foreground) refreshPreparations()
        return refreshedEpoch.takeIf { requestIsCurrent }
    }

    private fun loadOlderFeedPage() {
        val cursor = feedCursor ?: return
        perform(R.string.store_unavailable) {
            val epoch = feedRequests.current
            val page = try {
                memoed.useStore { feedPage(cursor, feedScope) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                if (feedRequests.isCurrent(epoch)) refreshFeed()
                throw failure
            }
            if (!feedRequests.isCurrent(epoch)) return@perform
            cachedFeedRecords = if (page.restarted) page.records else cachedFeedRecords + page.records
            if (page.restarted) {
                val latest = runCatching { memoed.useStore { latestRecord() } }.getOrNull()
                if (!feedRequests.isCurrent(epoch)) return@perform
                captureTab.showLatest(latest)
            }
            memoryFeed.show(page.records, page.next != null, append = !page.restarted)
            feedCursor = page.next
            feedPages = if (page.restarted) 1 else feedPages + 1
        }
    }

    // ---------- Capture, Note, Reading, Camera, Library, Mic ----------

    private fun openNoteOrReadingComposer(isReading: Boolean, restoreDraft: DraftNote? = null) {
        activeSheetDialog?.dismiss()
        val draft = restoreDraft
            ?: noteDraft?.takeIf { it.reference == isReading }?.copy(composerOpen = true)
            ?: DraftNote(UUID.randomUUID(), "", isReading, composerOpen = true)
        noteDraft = draft
        activeSheetDialog = MemoedSheets.showNoteComposer(
            context = this,
            palette = palette,
            isReading = isReading,
            initialText = draft.body,
            onTextChanged = { updated ->
                noteDraft = noteDraft?.copy(body = updated)
            },
            onSave = { body ->
                val current = noteDraft ?: DraftNote(UUID.randomUUID(), body, isReading, composerOpen = false)
                noteDraft = current.copy(body = body, composerOpen = false)
                perform(R.string.note_save_failed) {
                    finishNoteWrite(memoed.writeNote(body, isReading, current.id), isReading = isReading)
                }
            },
            onCancel = {
                noteDraft = null
            },
        )
    }

    private suspend fun finishNoteWrite(write: Deferred<String>, isReading: Boolean) {
        noteWrite = write
        try {
            val searchable = try {
                write.await()
                true
            } catch (_: AppServices.SavedSearchPending) {
                false
            }
            noteDraft = null
            refreshAllData()
            captureTab.showStatus(
                when {
                    !searchable -> R.string.note_saved_search_pending
                    isReading -> R.string.reading_saved
                    else -> R.string.note_saved
                }
            )
        } finally {
            noteWrite = null
        }
    }

    @Suppress("DEPRECATION")
    private fun pickMedia() {
        try {
            startActivityForResult(CaptureCoordinator.picker(), PICK_MEDIA)
        } catch (_: ActivityNotFoundException) {
            captureTab.showStatus(R.string.media_picker_unavailable)
        }
    }

    @Suppress("DEPRECATION")
    private fun captureMedia(kind: MediaKind) {
        if (busy || mediaWrite != null || cameraOutput != null) return
        try {
            val output = memoed.cameraOutputs.create(kind)
            cameraOutput = output
            captureTab.setMediaWriting(true)
            startActivityForResult(memoed.cameraIntent(output.intent(this)), CAPTURE_CAMERA)
        } catch (_: Exception) {
            val output = cameraOutput
            cameraOutput = null
            output?.let(memoed.cameraOutputs::release)
            captureTab.setMediaWriting(false)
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
                    captureTab.setMediaWriting(false)
                    captureTab.showStatus(R.string.media_picker_cancelled)
                }
                output == null -> {
                    captureTab.setMediaWriting(false)
                    captureTab.showStatus(R.string.camera_save_failed)
                }
                else -> observeMediaWrite(memoed.saveCameraOutput(output), R.string.camera_save_failed)
            }
            return
        }
        if (requestCode != PICK_MEDIA) return
        if (resultCode != RESULT_OK) {
            captureTab.showStatus(R.string.media_picker_cancelled)
            return
        }
        val uri = data?.data
        if (uri == null) captureTab.showStatus(R.string.media_import_failed)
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
                captureTab.showStatus(R.string.microphone_denied, showAppSettings = true)
            } else if (requestCode == VOICE_AUDIO) {
                if (foreground) startVoiceQuestion() else voiceOnResume = true
            }
            return
        }
        if (requestCode != RECORD_AUDIO) return
        if (grantResults.isEmpty() || !hasMicrophone()) {
            captureTab.showStatus(R.string.microphone_denied, showAppSettings = true)
        } else if (foreground) {
            startRecording()
        } else {
            startOnResume = true
        }
    }

    private fun startRecording() {
        if (!foreground || selectedTab != AppTab.CAPTURE || !hasMicrophone() || mediaWrite != null) return
        val session = RecordingSession()
        activeRecording = session
        captureTab.setRecording(true)
        captureTab.showStatus(R.string.recording_started)
        observeMediaWrite(memoed.record(session))
    }

    private fun stopRecording(interrupted: Boolean = false) {
        activeRecording?.let {
            it.stop(interrupted)
            captureTab.setRecording(false)
        }
    }

    private fun observeMediaWrite(write: Deferred<MediaWriteResult>, failureMessage: Int = R.string.media_import_failed) {
        mediaWrite = write
        mediaFailureMessage = failureMessage
        captureTab.setMediaWriting(true)
        screenScope.launch {
            try {
                val result = write.await()
                if (result.id != null) refreshAllData()
                captureTab.showStatus(result.status())
                memoed.automaticMedia.state.value.takeIf { it.latest?.item?.id == result.id }?.let { renderAutomaticMedia(it) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                captureTab.showStatus(failureMessage)
            } finally {
                activeRecording = null
                mediaWrite = null
                captureTab.setRecording(false)
                captureTab.setMediaWriting(false)
            }
        }
    }

    // ---------- Search & Questions ----------

    private fun openSearchScopeSheet() {
        activeSheetDialog?.dismiss()
        activeSheetDialog = MemoedSheets.showSearchScope(this, palette, searchScope, ::changeSearchScope)
    }

    private fun changeSearchScope(scope: ProtectedStore.LocalSourceScope) {
        if (scope == searchScope) return
        searchScope = scope
        captureTab.setScope(scope)
        captureTab.activeKeywordQuery?.let { query ->
            if (busy || voiceCapture != null) queuedScopedSearch = query
            else runKeywordSearch(query)
        }
    }

    private fun runKeywordSearch(query: String) {
        perform(R.string.search_failed) {
            while (captureTab.activeKeywordQuery == query) {
                val requestedScope = searchScope
                val lookup = try {
                    memoed.useStore { search(query, requestedScope) }
                } catch (cancelled: CancellationException) {
                    throw cancelled
                } catch (failure: Exception) {
                    if (captureTab.activeKeywordQuery != query) return@perform
                    if (requestedScope != searchScope) continue
                    captureTab.clearSearch()
                    captureTab.showLatest(null)
                    clearFeed()
                    throw failure
                }
                if (requestedScope != searchScope || captureTab.activeKeywordQuery != query) continue
                if (queuedScopedSearch == query) queuedScopedSearch = null
                captureTab.showSearchResults(lookup)
                if (cachedFeedRecords.isEmpty() && lookup.cards.isNotEmpty()) refreshFeed()
                return@perform
            }
        }
    }

    private fun submitTextQuestion(input: String) {
        perform(R.string.question_failed) {
            val locale = resources.configuration.locales[0].language
            val withdrawals = cloudAiWithdrawals
            val result = memoed.askText(input, locale)
            captureTab.showSavedQuestion(result.withdrawnSince(withdrawals), clearInput = true)
        }
    }

    private fun Questions.Result.withdrawnSince(withdrawals: Long): Questions.Result =
        if (cloudAi && (artifact != null || localOriginals.isNotEmpty()) && withdrawals != cloudAiWithdrawals) {
            copy(status = "invalidated", artifact = null, localOriginals = emptyList())
        } else this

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
        if (!foreground || selectedTab != AppTab.CAPTURE || !hasMicrophone() || mediaWrite != null || busy || voiceCapture != null) return
        val capture = VoiceQuestionSession(hold)
        voiceCapture = capture
        captureTab.setVoiceQuestionRecording(true, hold)
        setAllBusy(true)
        val withdrawals = cloudAiWithdrawals
        val write = memoed.askVoice(resources.configuration.locales[0].language, capture)
        screenScope.launch {
            try {
                val result = write.await()
                val msg = voiceEndMessage(capture)
                when {
                    msg != null -> captureTab.showStatus(msg)
                    result != null -> captureTab.showSavedQuestion(result.withdrawnSince(withdrawals))
                    else -> captureTab.showStatus(R.string.recording_empty)
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: VoiceQuestionInterrupted) {
                captureTab.showStatus(voiceEndMessage(capture) ?: R.string.question_interrupted)
            } catch (_: Exception) {
                captureTab.showStatus(voiceEndMessage(capture) ?: R.string.question_failed)
            } finally {
                voiceCapture = null
                captureTab.setVoiceQuestionRecording(false)
                setAllBusy(false)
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
        if (capture.finish(end)) captureTab.setVoiceQuestionRecording(false)
    }

    private suspend fun voiceEndMessage(capture: VoiceQuestionSession): Int? = when (capture.endIfDecided()) {
        VoiceQuestionEnd.CANCELLED -> R.string.question_cancelled
        VoiceQuestionEnd.INTERRUPTED -> R.string.question_interrupted
        else -> null
    }

    private fun loadQuestionAudioAsync(result: Questions.Result, cb: (ByteArray?) -> Unit) {
        screenScope.launch {
            val bytes = try {
                memoed.useStore { questions.openVoiceAudio(result) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            if (foreground) cb(bytes) else bytes?.fill(0)
        }
    }

    // ---------- Originals & ProtectedStore Verification ----------

    private fun openOriginalRecord(record: AppServices.LatestRecord, returnToFeed: FeedReturnState?) {
        val origin = currentOrigin()
        feedReturnState = returnToFeed
        perform(R.string.original_unavailable) {
            var epoch = feedRequests.current
            fun canOpen() = canShowOriginal(epoch, origin)
            var pendingReader: ProtectedStore.MediaReader? = null
            try {
                val selection = record.media
                if (selection == null) {
                    val originalText = memoed.readFeedTextOriginal(record)
                    if (!canOpen()) return@perform
                    originalDetailView.showTextOriginal(record, originalText, largerReadingText)
                } else {
                    val (fresh, reader, didNotFinish) = memoed.useStore {
                        val current = currentRecord(record.id)?.takeIf {
                            it.generation == record.generation && it.version == record.version
                        } ?: throw StoreException("STALE_ORIGINAL")
                        val didNotFinish = current.originalBody.isNullOrBlank() && mediaAnalysis.hasRecordedRun(current)
                        Triple(current, openMedia(selection, JSONObject(record.version)).also { pendingReader = it }, didNotFinish)
                    }
                    if (!canOpen()) return@perform
                    pendingReader = null
                    originalDetailView.showMediaOriginal(fresh, selection.kind, reader, largerReadingText)
                    val automatic = memoed.automaticMedia.state.value.statusFor(fresh.id)
                    if (automatic != null || didNotFinish) {
                        originalDetailView.showAutomaticAnalysisStatus(automatic?.message() ?: R.string.analysis_unavailable,
                            automatic == AutomaticMediaAnalysis.Status.RUNNING)
                    }
                }
                shareEvidence = null
                originalOpen = true
                captureTab.clearOriginalUnavailableStatus()
                renderChrome()
            } catch (failure: Exception) {
                epoch = refuseOriginal(record.id, JSONObject(record.version).getLong("rowRevision"), epoch, failure) ?: return@perform
                if (!canOpen()) return@perform
                shareEvidence = null
                originalOpen = true
                originalDetailView.showUnavailable()
                renderChrome()
            } finally {
                pendingReader?.close()
            }
        }
    }

    private fun openSearchEvidenceOriginal(evidence: AppServices.Evidence) =
        openEvidenceOriginal(evidence, allowExcerptWithoutOriginal = true)

    private fun openEvidenceOriginal(evidence: AppServices.Evidence, allowExcerptWithoutOriginal: Boolean) {
        val origin = currentOrigin()
        perform(R.string.original_unavailable) {
            var epoch = feedRequests.current
            var openedMedia: co.twoweeks.memoed.store.ProtectedStore.MediaReader? = null
            try {
                val opened = memoed.readEvidenceOriginal(evidence, allowExcerptWithoutOriginal)
                val record = opened.record
                val verifiedText = opened.text
                openedMedia = opened.media
                if (!canShowOriginal(epoch, origin)) return@perform
                feedReturnState = null
                originalOpen = true
                shareEvidence = evidence
                if (openedMedia != null && record.media != null) {
                    val seek = opened.target?.let(::JSONObject)?.optLong("seekMs", 0)?.toInt() ?: 0
                    originalDetailView.showMediaOriginal(record, record.media.kind, checkNotNull(openedMedia), largerReadingText, seek)
                    openedMedia = null // OriginalDetailView owns the reader until its player closes.
                } else if (verifiedText == null) {
                    captureTab.invalidateQuestionOriginal(evidence.sourceId, evidence.version.getLong("rowRevision"))
                    originalDetailView.showUnavailable()
                } else {
                    originalDetailView.showTextOriginal(record, verifiedText, largerReadingText)
                }
                captureTab.clearOriginalUnavailableStatus()
                renderChrome()
            } catch (failure: Exception) {
                epoch = refuseOriginal(evidence.sourceId, evidence.version.getLong("rowRevision"), epoch, failure) ?: return@perform
                if (canShowOriginal(epoch, origin)) captureTab.showStatus(R.string.original_unavailable)
            } finally {
                openedMedia?.close()
            }
        }
    }

    private fun openQuestionOriginal(match: Questions.LocalOriginal) {
        openEvidenceOriginal(match.evidence, allowExcerptWithoutOriginal = false)
    }

    private fun isCurrentShareEvidence(evidence: AppServices.Evidence) =
        foreground && originalOpen && shareEvidence === evidence

    private fun previewExcerptShare() {
        val evidence = shareEvidence ?: return
        if (!isCurrentShareEvidence(evidence) || shareDialog != null) return
        perform(R.string.excerpt_share_unavailable) {
            try {
                val preview = memoed.useStore { excerptShare.preview(evidence) }
                if (!isCurrentShareEvidence(evidence)) return@perform
                showExcerptShareDialog(AlertDialog.Builder(this)
                    .setTitle(R.string.share_original_excerpt)
                    .setMessage(getString(R.string.excerpt_share_preview_message, preview.text))
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.excerpt_share_confirm) { _, _ -> handOffExcerpt(preview) }
                    .create())
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                showExcerptShareError(evidence, failure)
            }
        }
    }

    private fun handOffExcerpt(preview: ExcerptShare.Preview) {
        if (!isCurrentShareEvidence(preview.evidence)) return
        perform(R.string.excerpt_share_unavailable) {
            try {
                memoed.useStore {
                    val text = excerptShare.approve(preview)
                    withContext(Dispatchers.Main.immediate) {
                        if (isCurrentShareEvidence(preview.evidence)) {
                            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
                            startActivity(Intent.createChooser(send, null))
                        }
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (failure: Exception) {
                showExcerptShareError(preview.evidence, failure)
            }
        }
    }

    private fun showExcerptShareError(evidence: AppServices.Evidence, failure: Exception) {
        if (!isCurrentShareEvidence(evidence)) return
        val message = if ((failure as? StoreException)?.code == "SHARE_CONSENT_REQUIRED") {
            R.string.excerpt_share_consent
        } else {
            R.string.excerpt_share_unavailable
        }
        showExcerptShareDialog(AlertDialog.Builder(this)
            .setMessage(message)
            .setPositiveButton(android.R.string.ok, null)
            .create())
    }

    private fun showExcerptShareDialog(dialog: AlertDialog) {
        shareDialog?.dismiss()
        shareDialog = dialog
        dialog.setOnDismissListener { if (shareDialog === dialog) shareDialog = null }
        dialog.show()
    }

    private fun closeOriginalDetail(restoreFocus: Boolean = true) {
        if (!originalOpen) return
        originalOpen = false
        shareEvidence = null
        shareDialog?.dismiss()
        originalDetailView.close()
        renderChrome()
        val ret = feedReturnState
        feedReturnState = null
        if (restoreFocus && ret != null && selectedTab == AppTab.MEMORY) {
            restoreFeedFocus = {
                restoreFeedFocus = null
                val targetRow = ret.row?.takeIf { it.isAttachedToWindow } ?: memoryFeed.rowById(ret.recordId)
                if (targetRow != null) {
                    targetRow.isFocusableInTouchMode = true
                    targetRow.requestFocus()
                    memoryFeed.scrollView.scrollTo(0, ret.scrollY)
                    memoryFeed.scrollView.postOnAnimation {
                        if (!originalOpen && selectedTab == AppTab.MEMORY) {
                            memoryFeed.scrollView.scrollTo(0, ret.scrollY)
                        }
                    }
                    if (ret.accessibilityFocused) {
                        targetRow.performAccessibilityAction(
                            android.view.accessibility.AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS,
                            null,
                        )
                    }
                } else {
                    memoryFeed.focusAfterRefusal(ret.recordId, ret.rowIndex, ret.accessibilityFocused)
                }
            }
            if (hasWindowFocus()) restoreFeedFocus?.invoke()
        }
    }

    private fun decodeMediaPreviewAsync(record: AppServices.LatestRecord, maxDim: Int, cb: (Bitmap?) -> Unit) {
        val media = record.media ?: return cb(null)
        if (media.kind != MediaKind.PHOTO && media.kind != MediaKind.VIDEO) return cb(null)
        val cacheKey = record.mediaVersionKey
        FeedMediaCache.get(cacheKey)?.let { return cb(it) }
        val epoch = feedRequests.current
        screenScope.launch {
            val bitmap = try {
                memoed.useStore {
                    openMedia(media, JSONObject(record.version)).use { reader ->
                        if (media.kind == MediaKind.PHOTO) ProtectedMediaBitmaps.decodePhoto(reader, maxDim)
                        else ProtectedMediaBitmaps.decodeVideoPoster(reader)
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            if (bitmap != null && foreground && feedRequests.isCurrent(epoch)) {
                FeedMediaCache.put(cacheKey, bitmap)
                cb(bitmap)
            } else {
                cb(null)
            }
        }
    }

    // ---------- Preparations, Plans & Corrections ----------

    private fun loadNextPlanCandidatePage(cursor: ProtectedStore.LocalSourceCursor, cb: (AppServices.FeedPage?) -> Unit) {
        screenScope.launch {
            val page = try {
                memoed.useStore { feedPage(after = cursor, scope = ProtectedStore.LocalSourceScope.ALL) }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            if (foreground) cb(page)
        }
    }

    private fun openCreatePlanSheet(preselected: List<AppServices.LatestRecord> = emptyList()) {
        perform(R.string.prepare_failed) {
            val page = memoed.useStore { feedPage(after = null, scope = ProtectedStore.LocalSourceScope.ALL) }
            val freshPreselected = memoed.useStore {
                preselected.mapNotNull { currentRecord(it.id) }
            }
            if (!foreground) return@perform
            activeSheetDialog?.dismiss()
            activeSheetDialog = MemoedSheets.showCreatePlan(
                context = this,
                palette = palette,
                initialRecords = page.records,
                initialCursor = page.next,
                preselectedRecords = freshPreselected,
                loadMore = ::loadNextPlanCandidatePage,
            ) { title, goal, chosen ->
                perform(R.string.prepare_failed) {
                    val createdId = memoed.useStore { createPlan(title = title, goal = goal, records = chosen) }
                    refreshPreparations()
                    cachedPlans.firstOrNull { it.id == createdId }?.let { plan ->
                        closeOriginalDetail(restoreFocus = false)
                        selectedTab = AppTab.PREPARATION
                        openPlanId = plan.id
                        planDetailView.show(plan)
                        renderChrome()
                    }
                    captureTab.showStatus(R.string.plan_created)
                }
            }
        }
    }

    private fun openEditPlanSheet(plan: AppServices.Plan) {
        activeSheetDialog?.dismiss()
        activeSheetDialog = MemoedSheets.showEditPlan(this, palette, plan) { newTitle, newGoal ->
            perform(R.string.prepare_failed) {
                memoed.useStore { updatePlan(plan.id, newTitle, newGoal) }
                refreshPreparations()
                captureTab.showStatus(R.string.plan_updated)
            }
        }
    }

    private fun openAddMemoriesToPlanSheet(plan: AppServices.Plan) {
        perform(R.string.prepare_failed) {
            val page = memoed.useStore { feedPage(after = null, scope = ProtectedStore.LocalSourceScope.ALL) }
            if (!foreground) return@perform
            activeSheetDialog?.dismiss()
            activeSheetDialog = MemoedSheets.showAddMemoriesToPlan(
                context = this,
                palette = palette,
                plan = plan,
                initialRecords = page.records,
                initialCursor = page.next,
                loadMore = ::loadNextPlanCandidatePage,
            ) { chosen ->
                perform(R.string.prepare_failed) {
                    memoed.useStore { addRecordsToPlan(plan.id, chosen) }
                    refreshPreparations()
                    captureTab.showStatus(R.string.prepared_saved)
                }
            }
        }
    }

    private fun openAddRecordToPlanSheet(record: AppServices.LatestRecord) {
        activeSheetDialog?.dismiss()
        activeSheetDialog = MemoedSheets.showAddRecordToPlan(
            context = this,
            palette = palette,
            record = record,
            plans = cachedPlans,
            onTogglePlan = { plan, currentlyInPlan ->
                perform(R.string.prepare_failed) {
                    memoed.useStore {
                        if (currentlyInPlan) {
                            removeRecordFromPlan(plan.id, record.id)
                        } else {
                            val fresh = currentRecord(record.id) ?: record
                            addRecordsToPlan(plan.id, listOf(fresh))
                        }
                    }
                    refreshPreparations()
                    captureTab.showStatus(if (currentlyInPlan) R.string.plan_memory_removed else R.string.prepared_saved)
                }
            },
            onAddToLoosePrepared = {
                perform(R.string.prepare_failed) {
                    memoed.useStore {
                        val fresh = currentRecord(record.id) ?: record
                        prepareRecord(fresh)
                    }
                    refreshPreparations()
                    captureTab.showStatus(R.string.prepared_saved)
                }
            },
            onCreateNewPlanWithRecord = {
                openCreatePlanSheet(preselected = listOf(record))
            },
        )
    }

    private fun openAddEvidenceToPlanSheet(evidence: AppServices.Evidence) {
        perform(R.string.prepare_failed) {
            val rec = memoed.useStore { currentRecord(evidence.sourceId) }
            if (!foreground) return@perform
            if (rec != null) {
                openAddRecordToPlanSheet(rec)
            } else {
                memoed.useStore { prepare(evidence) }
                refreshPreparations()
                captureTab.showStatus(R.string.prepared_saved)
            }
        }
    }

    private fun removeRecordFromPlan(plan: AppServices.Plan, record: AppServices.LatestRecord) {
        perform(R.string.prepare_failed) {
            memoed.useStore { removeRecordFromPlan(plan.id, record.id) }
            refreshPreparations()
            captureTab.showStatus(R.string.plan_memory_removed)
        }
    }

    private fun acknowledgePlanRecord(plan: AppServices.Plan, record: AppServices.LatestRecord) {
        perform(R.string.prepare_failed) {
            memoed.useStore { acknowledgePlanRecord(plan.id, record) }
            refreshPreparations()
            captureTab.showStatus(R.string.plan_updated_item)
        }
    }

    private fun pruneUnavailablePlanRecords(plan: AppServices.Plan) {
        perform(R.string.prepare_failed) {
            memoed.useStore { pruneUnavailablePlanRecords(plan.id) }
            refreshPreparations()
        }
    }

    private fun confirmDeletePlan(plan: AppServices.Plan) {
        MemoedSheets.showDeletePlanConfirm(this, plan) {
            perform(R.string.prepare_failed) {
                memoed.useStore { deletePlan(plan.id) }
                closePlanDetail()
                refreshPreparations()
                captureTab.showStatus(R.string.plan_deleted)
            }
        }
    }

    private fun closePlanDetail() {
        openPlanId = null
        planDetailView.close()
        renderChrome()
    }

    private var mediaAnalysisJob: kotlinx.coroutines.Job? = null

    private var automaticMediaPrompt: AlertDialog? = null
    private var renderedAutomaticCompletion = 0L

    private fun AutomaticMediaAnalysis.Status.message() = when (this) {
        AutomaticMediaAnalysis.Status.NEEDS_CONSENT -> R.string.auto_media_needs_choice
        AutomaticMediaAnalysis.Status.DISABLED -> R.string.auto_media_disabled
        AutomaticMediaAnalysis.Status.WAITING_CLOUD -> R.string.auto_media_waiting_cloud
        AutomaticMediaAnalysis.Status.WAITING_NETWORK -> R.string.auto_media_waiting_network
        AutomaticMediaAnalysis.Status.RUNNING -> R.string.auto_media_running
        AutomaticMediaAnalysis.Status.COMPLETE -> R.string.auto_media_complete
        AutomaticMediaAnalysis.Status.FAILED -> R.string.analysis_unavailable
        AutomaticMediaAnalysis.Status.UNSUPPORTED -> R.string.auto_media_unsupported
    }

    private suspend fun renderAutomaticMedia(snapshot: AutomaticMediaAnalysis.Snapshot) {
        if (!foreground) return
        val update = snapshot.latest
        update?.let { captureTab.showStatus(it.status.message()) }
        originalDetailView.currentRecordId?.let(snapshot::statusFor)?.let { status ->
            originalDetailView.showAutomaticAnalysisStatus(status.message(), status == AutomaticMediaAnalysis.Status.RUNNING)
        }
        if (snapshot.completionRevision > renderedAutomaticCompletion) {
            renderedAutomaticCompletion = snapshot.completionRevision
            val unanalyzedOpenId = originalDetailView.currentRecordId?.takeIf {
                originalDetailView.findViewById<View>(R.id.media_correction_notice) != null
            }
            try { refreshAnalyzedMedia(unanalyzedOpenId) }
            catch (cancelled: CancellationException) { throw cancelled }
            catch (_: Exception) { captureTab.showStatus(R.string.original_unavailable) }
        }
        if (update?.status == AutomaticMediaAnalysis.Status.NEEDS_CONSENT && automaticMediaPrompt == null) {
            automaticMediaPrompt = AlertDialog.Builder(this).setTitle(R.string.auto_media_title).setMessage(R.string.auto_media_scope)
                .setPositiveButton(R.string.purpose_allow) { _, _ -> changeAutomaticMedia(true) }
                .setNegativeButton(R.string.purpose_deny) { _, _ -> changeAutomaticMedia(false) }
                .setOnCancelListener { changeAutomaticMedia(false) }
                .create().also { prompt ->
                    prompt.setOnDismissListener { if (automaticMediaPrompt === prompt) automaticMediaPrompt = null }
                    prompt.show()
                }
        }
    }

    private fun changeAutomaticMedia(allowed: Boolean) {
        screenScope.launch {
            try {
                memoed.chooseAutomaticMedia(allowed).await()?.let { cachedPurposes = it }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                captureTab.showStatus(R.string.analysis_unavailable)
            }
        }
    }

    private suspend fun refreshAnalyzedMedia(id: String?) {
        refreshAllData()
        if (id == null) return
        fun showingOriginal() = foreground && originalOpen && originalDetailView.currentRecordId == id
        if (!showingOriginal()) return
        val opened = memoed.useStore {
            val record = currentRecord(id)?.takeIf { !it.originalBody.isNullOrBlank() } ?: return@useStore null
            val media = record.media ?: return@useStore null
            record to openMedia(media, JSONObject(record.version))
        } ?: return
        if (showingOriginal()) originalDetailView.showMediaOriginal(opened.first, checkNotNull(opened.first.media).kind, opened.second, largerReadingText)
        else opened.second.close()
    }

    private fun confirmMediaAnalysis(record: AppServices.LatestRecord) {
        mediaAnalysisJob?.let { it.cancel(); return }
        if (memoed.automaticMedia.state.value.statusFor(record.id) == AutomaticMediaAnalysis.Status.RUNNING) return
        if (busy || voiceCapture != null) return
        AlertDialog.Builder(this).setTitle(R.string.analysis_action).setMessage(R.string.analysis_scope)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.analysis_action) { _, _ ->
                if (busy) return@setPositiveButton
                originalDetailView.setAnalysisRunning(true)
                setAllBusy(true)
                val job = screenScope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
                    try {
                        val result = memoed.analyzeMedia(record, resources.configuration.locales[0].language)
                        check(result.attached) { "ANALYSIS_INCOMPLETE" }
                        refreshAnalyzedMedia(record.id)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        if (foreground) AlertDialog.Builder(this@MainActivity).setTitle(R.string.analysis_unavailable)
                            .setMessage(R.string.analysis_unavailable_reason).setPositiveButton(android.R.string.ok, null).show()
                    } finally {
                        mediaAnalysisJob = null
                        originalDetailView.setAnalysisRunning(false)
                        setAllBusy(false)
                    }
                }
                mediaAnalysisJob = job
                job.start()
            }.show()
    }

    private fun openCorrectionForRecord(record: AppServices.LatestRecord) {
        val excerpt = record.originalBody ?: record.preview.orEmpty()
        activeSheetDialog?.dismiss()
        activeSheetDialog = MemoedSheets.showCorrection(this, palette, excerpt, record.correctionBody) { body ->
            perform(R.string.correction_failed) {
                val searchable = try {
                    memoed.correctRecord(record, body)
                    true
                } catch (_: AppServices.SavedSearchPending) {
                    false
                }
                captureTab.invalidateOriginalSource(record.id, JSONObject(record.version).getLong("rowRevision"))
                shareEvidence = null
                excerptShareAction.visibility = View.GONE
                refreshAllData()
                fun canRefreshOriginal() =
                    foreground && originalOpen && originalDetailView.currentRecordId == record.id
                if (canRefreshOriginal()) {
                    val fresh = memoed.useStore { currentRecord(record.id) }
                    if (fresh != null && canRefreshOriginal()) {
                        val media = fresh.media
                        if (media == null) {
                            val verifiedText = memoed.readFeedTextOriginal(fresh)
                            if (canRefreshOriginal()) {
                                originalDetailView.showTextOriginal(fresh, verifiedText, largerReadingText)
                            }
                        } else {
                            val reader = memoed.useStore { openMedia(media, JSONObject(fresh.version)) }
                            if (canRefreshOriginal()) {
                                originalDetailView.showMediaOriginal(fresh, media.kind, reader, largerReadingText)
                            } else {
                                reader.close()
                            }
                        }
                    } else if (fresh == null && canRefreshOriginal()) {
                        closeOriginalDetail(restoreFocus = false)
                    }
                }
                captureTab.showStatus(if (searchable) R.string.correction_saved else R.string.note_saved_search_pending)
            }
        }
    }

    private fun openCorrectionForEvidence(evidence: AppServices.Evidence) {
        activeSheetDialog?.dismiss()
        activeSheetDialog = MemoedSheets.showCorrection(this, palette, evidence.excerpt) { body ->
            perform(R.string.correction_failed) {
                val searchable = try {
                    memoed.correct(evidence, body)
                    true
                } catch (_: AppServices.SavedSearchPending) {
                    false
                }
                captureTab.invalidateQuestionOriginal(evidence.sourceId, evidence.version.getLong("rowRevision"))
                captureTab.clearSearch()
                refreshAllData()
                captureTab.showStatus(if (searchable) R.string.correction_saved else R.string.note_saved_search_pending)
            }
        }
    }

    // ---------- Settings & Purpose Consent ----------

    private fun openSettingsSheet() {
        activeSheetDialog?.dismiss()
        activeSheetDialog = MemoedSheets.showSettings(
            context = this,
            palette = palette,
            largerReading = largerReadingText,
            purposes = cachedPurposes,
            automaticMediaAllowed = memoed.automaticMediaAllowed(),
            onToggleLargerReading = { enabled ->
                largerReadingText = enabled
                getPreferences(MODE_PRIVATE).edit().putBoolean(LARGER_READING_TEXT, enabled).apply()
                applyLargerReadingText(enabled)
            },
            onUpdatePurpose = { purpose, allowed ->
                if (purpose == "automaticMedia") {
                    changeAutomaticMedia(allowed)
                    return@showSettings
                }
                if (purpose == "cloudAi" && !allowed) {
                    cloudAiWithdrawals++
                    cancelVoiceQuestion()
                    captureTab.withdrawCloudQuestion()
                }
                screenScope.launch {
                    try {
                        cachedPurposes = memoed.changePurposeConsent(purpose, allowed).await()
                        captureTab.showStatus(if (allowed) R.string.purpose_saved else R.string.purpose_revoked)
                    } catch (cancelled: CancellationException) {
                        throw cancelled
                    } catch (_: Exception) {
                        captureTab.showStatus(R.string.question_failed)
                    }
                }
            },
            onOpenAppSettings = ::openAppSystemSettings,
        )
    }

    private fun applyLargerReadingText(enabled: Boolean) {
        captureTab.setLargerReading(enabled)
        memoryFeed.setLargerReading(enabled)
        preparationView.setLargerReading(enabled)
        planDetailView.setLargerReading(enabled)
    }

    private fun openAppSystemSettings() {
        val intent = Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            Uri.fromParts("package", packageName, null),
        )
        runCatching { startActivity(intent) }
    }

    // ---------- Lifecycle ----------

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(SELECTED_TAB, selectedTab.prefValue)
        outState.putString(SEARCH_SCOPE, searchScope.name)
        outState.putString(FEED_SCOPE, feedScope.name)
        openPlanId?.let { outState.putString(OPEN_PLAN_ID, it) }
        cameraOutput?.let { outState.putBundle(PENDING_CAMERA, it.state()) }
        outState.putBoolean(PENDING_RECORD_RESUME, startOnResume)
        outState.putBoolean(PENDING_VOICE_RESUME, voiceOnResume)
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onRetainNonConfigurationInstance(): Any =
        ScreenState(noteDraft, noteWrite, mediaWrite, mediaFailureMessage, searchScope, feedScope, openPlanId)

    override fun onResume() {
        super.onResume()
        foreground = true
        memoed.resumeAutomaticMedia()
        screenScope.launch { renderAutomaticMedia(memoed.automaticMedia.state.value) }
        revalidateSavedQuestion()
        reloadRefusedFeedIfActive()
        maybeResumePendingMicAction()
    }

    private fun revalidateSavedQuestion() {
        val hidden = captureTab.withholdScopedQuestion() ?: return
        val withdrawals = cloudAiWithdrawals
        screenScope.launch {
            val result = try {
                memoed.useStore { questions.restore() }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                null
            }
            if (foreground) captureTab.showRevalidatedQuestion(hidden, result?.withdrawnSince(withdrawals))
        }
    }

    private fun maybeResumePendingMicAction() {
        if (!foreground || busy) return
        if (startOnResume) {
            startOnResume = false
            startRecording()
        } else if (voiceOnResume) {
            voiceOnResume = false
            startVoiceQuestion()
        }
    }

    override fun onPause() {
        foreground = false
        automaticMediaPrompt?.dismiss()
        restoreFeedFocus = null
        stopRecording(interrupted = true)
        interruptVoiceQuestion()
        captureTab.stopQuestionAudio()
        FeedMediaCache.invalidateAll()
        closeOriginalDetail(restoreFocus = false)
        super.onPause()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) restoreFeedFocus?.invoke()
    }

    override fun onDestroy() {
        activeSheetDialog?.dismiss()
        activeSheetDialog = null
        if (Build.VERSION.SDK_INT >= 33) {
            backCallback?.let { onBackInvokedDispatcher.unregisterOnBackInvokedCallback(it) }
        }
        if (isFinishing) cameraOutput?.let(memoed.cameraOutputs::release)
        screenScope.cancel()
        super.onDestroy()
    }

    private fun setAllBusy(value: Boolean) {
        busy = value
        captureTab.setBusy(value)
        memoryFeed.setBusy(value)
        preparationView.setBusy(value)
        planDetailView.setBusy(value)
        originalDetailView.setBusy(value)
        excerptShareAction.isEnabled = !value
        if (!value) {
            maybeResumePendingMicAction()
            if (!busy) {
                val queued = queuedScopedSearch
                queuedScopedSearch = null
                if (queued != null && captureTab.activeKeywordQuery == queued) runKeywordSearch(queued)
            }
        }
    }

    private fun perform(failureMessage: Int, action: suspend () -> Unit) {
        if (busy || voiceCapture != null) return
        setAllBusy(true)
        screenScope.launch {
            try {
                action()
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                captureTab.showStatus(failureMessage)
            } finally {
                setAllBusy(false)
            }
        }
    }

    private companion object {
        const val SELECTED_TAB = "selectedTab"
        const val SEARCH_SCOPE = "searchScope"
        const val FEED_SCOPE = "feedScope"
        const val OPEN_PLAN_ID = "openPlanId"
        const val LARGER_READING_TEXT = "memoed.largerReadingText"
        const val PICK_MEDIA = 101
        const val RECORD_AUDIO = 102
        const val VOICE_AUDIO = 103
        const val HOLD_VOICE_AUDIO = 104
        const val CAPTURE_CAMERA = 105
        const val PENDING_CAMERA = "pendingCamera"
        const val PENDING_RECORD_RESUME = "pendingRecordResume"
        const val PENDING_VOICE_RESUME = "pendingVoiceResume"
    }
}
