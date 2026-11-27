package co.twoweeks.memoed

import android.content.Context
import android.graphics.Typeface
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore

/**
 * Full-screen Editorial Original detail view backed strictly by ProtectedStore originals.
 * Preserves separation between untouched original media/text and user corrections, and
 * releases decrypted media readers/players immediately on close or pause.
 */
internal class OriginalDetailView(
    context: Context,
    private val palette: MemoedPalette,
    private val onBack: () -> Unit,
    private val onAddToPlan: (AppServices.LatestRecord) -> Unit,
    private val onCorrect: (AppServices.LatestRecord) -> Unit,
    private val onAnalyze: (AppServices.LatestRecord) -> Unit,
) : LinearLayout(context) {
    private val contentHost = LinearLayout(context).apply {
        orientation = VERTICAL
        setPadding(palette.dp(20), palette.dp(12), palette.dp(20), palette.dp(28))
    }
    private val scrollView = ScrollView(context).apply {
        addView(contentHost, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }
    private val bottomBar = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(palette.dp(16), palette.dp(10), palette.dp(16), palette.dp(12))
    }
    private var activePlayer: MediaPlayer? = null
    private var activeDataSource: ProtectedMediaDataSource? = null
    private var activeReader: ProtectedStore.MediaReader? = null
    private val progressHandler = Handler(Looper.getMainLooper())
    private var progressTick: Runnable? = null
    private var activeRecord: AppServices.LatestRecord? = null
    private var busy = false
    private var analysisRunning = false

    fun showAutomaticAnalysisStatus(message: Int, running: Boolean) {
        val notice = contentHost.findViewById<ViewGroup>(R.id.media_correction_notice)
        (notice?.getChildAt(0) as? TextView)?.setText(message)
        bottomBar.findViewById<View>(R.id.original_analyze_action)?.isEnabled = !running && !busy
    }

    fun setAnalysisRunning(value: Boolean) {
        analysisRunning = value
        bottomBar.findViewById<LinearLayout>(R.id.original_analyze_action)?.apply {
            for (index in 0 until childCount) (getChildAt(index) as? TextView)?.setText(
                if (value) R.string.analysis_cancel else R.string.analysis_action)
            isEnabled = value || !busy
        }
    }

    val currentRecordId: String? get() = activeRecord?.id

    fun setBusy(value: Boolean) {
        busy = value
        for (i in 0 until bottomBar.childCount) {
            val child = bottomBar.getChildAt(i)
            if (analysisRunning && child.id == R.id.original_analyze_action) {
                child.isEnabled = true
                child.alpha = 1f
                continue
            }
            child.isEnabled = !value || (analysisRunning && child.id == R.id.original_analyze_action)
            if (child.id != R.id.original_correct_action || !value) {
                child.alpha = if (value) 0.45f else if (child.tag == "correct_disabled") 0.62f else 1f
            }
        }
    }

    init {
        orientation = VERTICAL
        setBackgroundColor(palette.paper)
        visibility = GONE
        isClickable = true

        // Top app bar
        val topBar = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(56)
            setPadding(palette.dp(6), palette.dp(4), palette.dp(8), palette.dp(4))
            addView(
                palette.iconButton(R.drawable.ic_arrow_back, palette.ink, context.getString(R.string.back)) {
                    onBack()
                }.apply { id = R.id.feed_close_original }
            )
            addView(
                TextView(context).apply {
                    setText(R.string.original_title)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    setPadding(palette.dp(8), 0, 0, 0)
                    if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
                },
                LayoutParams(0, WRAP_CONTENT, 1f),
            )
        }
        addView(topBar, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addView(scrollView, LayoutParams(MATCH_PARENT, 0, 1f))
        addView(palette.hairline())
        addView(bottomBar, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    fun showTextOriginal(
        record: AppServices.LatestRecord,
        verifiedOriginalText: String,
        largerReading: Boolean,
    ) {
        clearMedia()
        activeRecord = record
        contentHost.removeAllViews()
        renderHeader(record)

        if (!record.correctionBody.isNullOrBlank()) {
            contentHost.addView(buildCorrectionCallout(record.correctionBody), LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                bottomMargin = palette.dp(18)
            })
        }

        contentHost.addView(
            palette.passageText(verifiedOriginalText, largerReading).apply {
                id = R.id.feed_text_original
                setTextIsSelectable(true)
                accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
            },
            LayoutParams(MATCH_PARENT, WRAP_CONTENT),
        )
        renderBottomBar(record, allowCorrect = true)
        visibility = VISIBLE
        scrollView.scrollTo(0, 0)
    }

    fun showMediaOriginal(
        record: AppServices.LatestRecord,
        kind: MediaKind,
        reader: ProtectedStore.MediaReader,
        largerReading: Boolean,
        startAtMs: Int = 0,
    ) {
        clearMedia()
        activeRecord = record
        contentHost.removeAllViews()
        renderHeader(record)

        val mediaContainer = LinearLayout(context).apply {
            id = R.id.feed_media_original
            orientation = VERTICAL
        }
        when (kind) {
            MediaKind.PHOTO -> {
                val bitmap = reader.use { ProtectedMediaBitmaps.decodePhoto(it, maxDimension = 2048) }
                if (bitmap != null) {
                    mediaContainer.addView(
                        ImageView(context).apply {
                            contentDescription = context.getString(R.string.media_photo)
                            adjustViewBounds = true
                            scaleType = ImageView.ScaleType.FIT_CENTER
                            setImageBitmap(bitmap)
                            background = palette.roundedBg(palette.surface, 12f, palette.line)
                            clipToOutline = true
                        },
                        LayoutParams(MATCH_PARENT, WRAP_CONTENT),
                    )
                } else {
                    mediaContainer.addView(unavailableText())
                }
            }
            MediaKind.VIDEO -> renderVideoPlayer(mediaContainer, reader)
            MediaKind.AUDIO -> renderAudioPlayer(mediaContainer, reader, startAtMs)
        }
        contentHost.addView(mediaContainer, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        val originalBody = record.originalBody
        val hasCorrectableText = !originalBody.isNullOrBlank()
        if (hasCorrectableText) {
            if (!record.correctionBody.isNullOrBlank()) {
                contentHost.addView(buildCorrectionCallout(record.correctionBody), LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                    topMargin = palette.dp(16)
                })
            }
            contentHost.addView(
                palette.passageText(originalBody, largerReading).apply {
                    id = R.id.feed_text_original
                    setTextIsSelectable(true)
                    setPadding(0, palette.dp(16), 0, 0)
                },
                LayoutParams(MATCH_PARENT, WRAP_CONTENT),
            )
        } else {
            val notice = LinearLayout(context).apply {
                id = R.id.media_correction_notice
                orientation = VERTICAL
                background = palette.roundedBg(palette.surface, 12f, palette.line)
                setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
                addView(TextView(context).apply {
                    setText(R.string.awaiting_analysis)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
                addView(TextView(context).apply {
                    setText(R.string.correction_media_unavailable_reason)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    setPadding(0, palette.dp(4), 0, 0)
                    palette.applyPhraseLineBreak(this)
                })
            }
            contentHost.addView(notice, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                topMargin = palette.dp(16)
            })
        }

        renderBottomBar(record, allowCorrect = hasCorrectableText)
        visibility = VISIBLE
        scrollView.scrollTo(0, 0)
    }

    fun showUnavailable() {
        clearMedia()
        activeRecord = null
        contentHost.removeAllViews()
        bottomBar.removeAllViews()
        contentHost.addView(
            TextView(context).apply {
                id = R.id.feed_original_status
                setText(R.string.original_unavailable)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
                setPadding(0, palette.dp(24), 0, palette.dp(24))
            }
        )
        visibility = VISIBLE
    }

    private fun renderHeader(record: AppServices.LatestRecord) {
        val originTint = if (record.isSavedReading) palette.accent else palette.muted
        val originRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(palette.iconView(MemoedFormatting.originIconRes(record), 16, originTint).apply {
                (layoutParams as LayoutParams).marginEnd = palette.dp(6)
            })
            addView(TextView(context).apply {
                text = MemoedFormatting.originLabel(context, record)
                setTextColor(originTint)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
        }
        contentHost.addView(originRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        contentHost.addView(
            TextView(context).apply {
                text = "${MemoedFormatting.shortDate(context, record.recordedAtMs)} · ${MemoedFormatting.timeOnly(context, record.recordedAtMs)}"
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setPadding(0, palette.dp(6), 0, palette.dp(10))
            }
        )

        val storageStrip = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(palette.iconView(R.drawable.ic_phone_android, 15, palette.muted).apply {
                (layoutParams as LayoutParams).marginEnd = palette.dp(5)
            })
            addView(TextView(context).apply {
                setText(R.string.stored_on_device)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            })
        }
        contentHost.addView(storageStrip, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        contentHost.addView(palette.hairline(thick = true), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            topMargin = palette.dp(16)
            bottomMargin = palette.dp(18)
        })
    }

    private fun buildCorrectionCallout(correctionBody: String): LinearLayout = LinearLayout(context).apply {
        orientation = VERTICAL
        background = palette.roundedBg(palette.accentWash, 12f, palette.accent)
        setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
        addView(TextView(context).apply {
            setText(R.string.correction_badge_applied)
            setTextColor(palette.accent)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        })
        addView(TextView(context).apply {
            text = correctionBody
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            setPadding(0, palette.dp(4), 0, 0)
            palette.applyPhraseLineBreak(this)
        })
    }

    private fun renderVideoPlayer(container: LinearLayout, reader: ProtectedStore.MediaReader) {
        val data = ProtectedMediaDataSource(reader)
        activeReader = reader
        activeDataSource = data
        val player = MediaPlayer()
        activePlayer = player
        var ready = false

        val surface = SurfaceView(context)
        val playLabel = TextView(context).apply {
            setText(R.string.play_original)
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        }
        val playIcon = palette.iconView(R.drawable.ic_play_arrow, 20, palette.ink)
        val playButton = LinearLayout(context).apply {
            id = R.id.play_original
            orientation = HORIZONTAL
            gravity = Gravity.CENTER
            minimumHeight = palette.dp(48)
            isEnabled = false
            isClickable = true
            isFocusable = true
            background = palette.roundedBg(palette.surface, 12f, palette.line, clickable = true)
            setPadding(palette.dp(14), palette.dp(10), palette.dp(14), palette.dp(10))
            addView(playIcon.apply { (layoutParams as LayoutParams).marginEnd = palette.dp(6) })
            addView(playLabel)
            setOnClickListener {
                if (!ready || activePlayer !== player) return@setOnClickListener
                if (player.isPlaying) {
                    player.pause()
                    playLabel.setText(R.string.play_original)
                    playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_play_arrow, palette.ink))
                } else {
                    player.start()
                    playLabel.setText(R.string.pause_original)
                    playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_pause, palette.ink))
                }
            }
        }

        surface.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) {
                if (activePlayer === player) player.setDisplay(holder)
            }
            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
            override fun surfaceDestroyed(holder: SurfaceHolder) {
                if (activePlayer === player) {
                    if (ready && player.isPlaying) player.pause()
                    player.setDisplay(null)
                    playLabel.setText(R.string.play_original)
                    playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_play_arrow, palette.ink))
                }
            }
        })

        container.addView(surface, LayoutParams(MATCH_PARENT, palette.dp(260)))
        container.addView(playButton, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(12)
        })

        try {
            player.setDataSource(data)
            player.setOnPreparedListener { mp ->
                if (activePlayer === mp) {
                    ready = true
                    playButton.isEnabled = true
                    runCatching { mp.seekTo(100) }
                }
            }
            player.setOnCompletionListener { mp ->
                if (activePlayer === mp) {
                    playLabel.setText(R.string.play_original)
                    playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_play_arrow, palette.ink))
                }
            }
            player.setOnErrorListener { mp, _, _ ->
                if (activePlayer === mp) {
                    clearMedia()
                    container.removeAllViews()
                    container.addView(unavailableText())
                }
                true
            }
            player.prepareAsync()
        } catch (_: Exception) {
            clearMedia()
            container.removeAllViews()
            container.addView(unavailableText())
        }
    }

    private fun renderAudioPlayer(container: LinearLayout, reader: ProtectedStore.MediaReader, startAtMs: Int) {
        val data = ProtectedMediaDataSource(reader)
        activeReader = reader
        activeDataSource = data
        val player = MediaPlayer()
        activePlayer = player
        var ready = false

        val card = LinearLayout(context).apply {
            orientation = VERTICAL
            background = palette.roundedBg(palette.surface, 14f, palette.line)
            setPadding(palette.dp(16), palette.dp(16), palette.dp(16), palette.dp(16))
        }
        val titleView = TextView(context).apply {
            setText(R.string.audio_original_title)
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        }
        val timeView = TextView(context).apply {
            text = "00:00 / --:--"
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setPadding(0, palette.dp(2), 0, 0)
        }
        val playIcon = palette.iconView(R.drawable.ic_play_arrow, 24, palette.paper)
        val playCircle = FrameLayout(context).apply {
            id = R.id.play_original
            background = palette.circleBg(palette.ink, clickable = true)
            isEnabled = false
            isClickable = true
            isFocusable = true
            contentDescription = context.getString(R.string.play_original)
            addView(playIcon, FrameLayout.LayoutParams(palette.dp(24), palette.dp(24), Gravity.CENTER))
        }
        val progress = ProgressBar(context, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 1000
            this.progress = 0
        }

        val topRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(playCircle, LayoutParams(palette.dp(48), palette.dp(48)).apply {
                marginEnd = palette.dp(12)
            })
            addView(LinearLayout(context).apply {
                orientation = VERTICAL
                addView(titleView)
                addView(timeView)
            }, LayoutParams(0, WRAP_CONTENT, 1f))
        }
        card.addView(topRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        card.addView(progress, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(12) })
        container.addView(card, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        fun stopTicker() {
            progressTick?.let(progressHandler::removeCallbacks)
            progressTick = null
        }

        fun startTicker() {
            stopTicker()
            val runnable = object : Runnable {
                override fun run() {
                    if (activePlayer !== player || !ready) return
                    val pos = runCatching { player.currentPosition }.getOrDefault(0)
                    val dur = runCatching { player.duration }.getOrDefault(1).coerceAtLeast(1)
                    progress.progress = ((pos.toLong() * 1000L) / dur).toInt().coerceIn(0, 1000)
                    timeView.text = "${MemoedFormatting.durationLabel(pos.toLong())} / ${MemoedFormatting.durationLabel(dur.toLong())}"
                    if (runCatching { player.isPlaying }.getOrDefault(false)) {
                        progressHandler.postDelayed(this, 200L)
                    }
                }
            }
            progressTick = runnable
            progressHandler.post(runnable)
        }

        playCircle.setOnClickListener {
            if (!ready || activePlayer !== player) return@setOnClickListener
            if (player.isPlaying) {
                player.pause()
                stopTicker()
                titleView.setText(R.string.audio_original_title)
                playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_play_arrow, palette.paper))
                playCircle.contentDescription = context.getString(R.string.play_original)
            } else {
                player.start()
                titleView.setText(R.string.audio_original_playing)
                playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_pause, palette.paper))
                playCircle.contentDescription = context.getString(R.string.pause_original)
                startTicker()
            }
        }

        try {
            player.setDataSource(data)
            player.setOnPreparedListener { mp ->
                if (activePlayer === mp) {
                    ready = true
                    playCircle.isEnabled = true
                    val dur = mp.duration.coerceAtLeast(1000)
                    val seek = startAtMs.coerceIn(0, (mp.duration - 1).coerceAtLeast(0))
                    if (seek > 0) mp.seekTo(seek.toLong(), MediaPlayer.SEEK_CLOSEST)
                    progress.progress = ((seek.toLong() * 1000L) / dur).toInt().coerceIn(0, 1000)
                    timeView.text = "${MemoedFormatting.durationLabel(seek.toLong())} / ${MemoedFormatting.durationLabel(dur.toLong())}"
                }
            }
            player.setOnCompletionListener { mp ->
                if (activePlayer === mp) {
                    stopTicker()
                    progress.progress = 0
                    titleView.setText(R.string.audio_original_title)
                    playIcon.setImageDrawable(palette.tintedIcon(R.drawable.ic_play_arrow, palette.paper))
                    playCircle.contentDescription = context.getString(R.string.play_original)
                }
            }
            player.setOnErrorListener { mp, _, _ ->
                if (activePlayer === mp) {
                    clearMedia()
                    container.removeAllViews()
                    container.addView(unavailableText())
                }
                true
            }
            player.prepareAsync()
        } catch (_: Exception) {
            clearMedia()
            container.removeAllViews()
            container.addView(unavailableText())
        }
    }

    private fun renderBottomBar(record: AppServices.LatestRecord, allowCorrect: Boolean) {
        bottomBar.removeAllViews()
        val addBtn = palette.pillButton(
            label = context.getString(R.string.add_to_plan),
            iconRes = R.drawable.ic_bookmark_add,
            filled = true,
        ) { onAddToPlan(record) }.apply {
            id = R.id.original_add_to_plan
            isEnabled = !busy
            if (busy) alpha = 0.45f
        }
        bottomBar.addView(addBtn, LayoutParams(0, WRAP_CONTENT, 1f))
        val correctBtn = palette.pillButton(
            label = context.getString(R.string.correct_memory),
            iconRes = R.drawable.ic_edit,
            filled = false,
        ) {
            if (allowCorrect) {
                onCorrect(record)
            } else {
                android.app.AlertDialog.Builder(context)
                    .setTitle(R.string.correction_media_unavailable_title)
                    .setMessage(R.string.correction_media_unavailable_reason)
                    .setPositiveButton(android.R.string.ok, null)
                    .show()
            }
        }.apply {
            id = R.id.original_correct_action
            tag = if (allowCorrect) null else "correct_disabled"
            isEnabled = !busy
            alpha = when {
                busy -> 0.45f
                !allowCorrect -> 0.62f
                else -> 1f
            }
        }
        bottomBar.addView(correctBtn, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
            marginStart = palette.dp(10)
        })
        if (record.media != null && record.originalBody.isNullOrBlank() && record.kind in setOf("audio", "photo")) {
            val analyze = palette.textActionButton(context.getString(if (analysisRunning) R.string.analysis_cancel else R.string.analysis_action)) {
                onAnalyze(record)
            }.apply {
                id = R.id.original_analyze_action
                isEnabled = analysisRunning || !busy
            }
            bottomBar.addView(analyze, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = palette.dp(10) })
        }
    }

    private fun unavailableText(): TextView = TextView(context).apply {
        setText(R.string.original_unavailable)
        setTextColor(palette.muted)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
    }

    fun clearMedia() {
        progressTick?.let(progressHandler::removeCallbacks)
        progressTick = null
        val p = activePlayer
        activePlayer = null
        runCatching { p?.release() }
        val ds = activeDataSource
        activeDataSource = null
        runCatching { ds?.close() }
        val r = activeReader
        activeReader = null
        runCatching { r?.close() }
    }

    fun close() {
        clearMedia()
        activeRecord = null
        contentHost.removeAllViews()
        bottomBar.removeAllViews()
        visibility = GONE
    }
}
