package co.twoweeks.memoed

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Typeface
import android.os.Build
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.ScrollView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore

/**
 * Approved chronological Memories feed (newest -> oldest) with 4:5 representative photo/video
 * framing, date anchors, provenance distinction (personal experience vs saved reading),
 * scope filter, and #146 pagination + focus restoration on original refusal/close.
 */
internal class MemoryFeedView(
    context: Context,
    open: (AppServices.LatestRecord, View) -> Unit,
    loadOlder: () -> Unit,
    private val onScopeChanged: (ProtectedStore.LocalSourceScope) -> Unit = {},
    private val onWriteNote: () -> Unit = {},
    private val onSaveReading: () -> Unit = {},
    private val onGoCapture: () -> Unit = {},
    private val onSettings: () -> Unit = {},
    private val loadFeedMedia: (AppServices.LatestRecord, (Bitmap?) -> Unit) -> Unit = { _, cb -> cb(null) },
) : LinearLayout(context) {
    private val palette = MemoedPalette(context)
    private val openRow = open
    private var busy = false
    private var largerReading = false
    private var currentScope = ProtectedStore.LocalSourceScope.ALL
    private var displayedRecords = mutableListOf<AppServices.LatestRecord>()
    private var lastDayKey: String? = null

    private val heading = TextView(context).apply {
        setText(R.string.memory_feed_title)
        setTextColor(palette.ink)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 22f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }
    private val filterChip = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = palette.dp(40)
        setPadding(palette.dp(12), palette.dp(6), palette.dp(10), palette.dp(6))
        background = palette.roundedBg(palette.accentWash, 999f, palette.accent, clickable = true)
        isClickable = true
        isFocusable = true
        visibility = GONE
    }
    private val filterChipText = TextView(context).apply {
        setTextColor(palette.accent)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
    }
    private val rows = LinearLayout(context).apply {
        id = R.id.memory_feed_rows
        orientation = VERTICAL
    }
    private val emptyState = LinearLayout(context).apply {
        orientation = VERTICAL
        visibility = GONE
    }
    private val older = palette.pillButton(
        label = context.getString(R.string.memory_feed_older),
        filled = false,
    ) { loadOlder() }.apply {
        id = R.id.memory_feed_older
        visibility = GONE
    }
    private val scrollBody = LinearLayout(context).apply {
        orientation = VERTICAL
        setPadding(palette.dp(20), palette.dp(4), palette.dp(20), palette.dp(32))
    }
    val scrollView = ScrollView(context).apply {
        id = R.id.memory_scroll
        addView(scrollBody, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    init {
        orientation = VERTICAL
        setBackgroundColor(palette.paper)

        // Top app bar
        val menuBtn = palette.iconButton(R.drawable.ic_more_vert, palette.ink, context.getString(R.string.options)) {
            showFeedMenu(itAnchor = null)
        }
        menuBtn.setOnClickListener { showFeedMenu(menuBtn) }
        val topBar = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(56)
            setPadding(palette.dp(20), palette.dp(4), palette.dp(8), palette.dp(4))
            addView(heading, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(menuBtn)
        }
        addView(topBar, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        filterChip.apply {
            addView(filterChipText, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = palette.dp(5) })
            addView(palette.iconView(R.drawable.ic_close, 14, palette.accent))
            setOnClickListener {
                setScope(ProtectedStore.LocalSourceScope.ALL)
                onScopeChanged(ProtectedStore.LocalSourceScope.ALL)
            }
        }
        scrollBody.addView(filterChip, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) })
        scrollBody.addView(emptyState, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        scrollBody.addView(rows, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        scrollBody.addView(older, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(16) })

        addView(scrollView, LayoutParams(MATCH_PARENT, 0, 1f))
        renderEmptyState()
    }

    private fun showFeedMenu(itAnchor: View?) {
        val anchor = itAnchor ?: heading
        val popup = PopupMenu(context, anchor)
        popup.menu.add(0, 1, 0, context.getString(R.string.scope_all))
        popup.menu.add(0, 2, 1, context.getString(R.string.scope_mine))
        popup.menu.add(0, 3, 2, context.getString(R.string.scope_saved))
        popup.menu.add(1, 4, 3, context.getString(R.string.write_note_title))
        popup.menu.add(1, 5, 4, context.getString(R.string.save_reading_title))
        popup.menu.add(2, 6, 5, context.getString(R.string.settings))
        popup.setOnMenuItemClickListener { item ->
            when (item.itemId) {
                1 -> { setScope(ProtectedStore.LocalSourceScope.ALL); onScopeChanged(ProtectedStore.LocalSourceScope.ALL); true }
                2 -> { setScope(ProtectedStore.LocalSourceScope.MINE); onScopeChanged(ProtectedStore.LocalSourceScope.MINE); true }
                3 -> { setScope(ProtectedStore.LocalSourceScope.SAVED); onScopeChanged(ProtectedStore.LocalSourceScope.SAVED); true }
                4 -> { onWriteNote(); true }
                5 -> { onSaveReading(); true }
                6 -> { onSettings(); true }
                else -> false
            }
        }
        popup.show()
    }

    fun setScope(scope: ProtectedStore.LocalSourceScope) {
        currentScope = scope
        if (scope == ProtectedStore.LocalSourceScope.ALL) {
            filterChip.visibility = GONE
        } else {
            filterChipText.text = MemoedFormatting.scopeLabel(context, scope)
            filterChip.visibility = VISIBLE
        }
    }

    fun setLargerReading(enabled: Boolean) {
        if (largerReading == enabled) return
        largerReading = enabled
        val snapshot = displayedRecords.toList()
        val hasOlder = older.visibility == VISIBLE
        show(snapshot, hasOlder, append = false)
    }

    fun show(
        records: List<AppServices.LatestRecord>,
        hasOlder: Boolean,
        append: Boolean = false,
        keepHeadingVisible: Boolean = false,
    ) {
        if (!append) {
            rows.removeAllViews()
            displayedRecords.clear()
            lastDayKey = null
        }
        for (record in records) {
            displayedRecords.add(record)
            val key = MemoedFormatting.dayKey(record.recordedAtMs)
            val isNewDay = key != lastDayKey
            if (isNewDay) {
                if (lastDayKey != null) {
                    rows.addView(palette.hairline(), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
                        topMargin = palette.dp(8)
                    })
                }
                rows.addView(
                    TextView(context).apply {
                        text = MemoedFormatting.dayHeading(context, record.recordedAtMs)
                        setTextColor(palette.muted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                        setPadding(0, palette.dp(if (lastDayKey == null) 4 else 16), 0, palette.dp(6))
                        if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
                    },
                    LayoutParams(MATCH_PARENT, WRAP_CONTENT),
                )
                lastDayKey = key
            } else {
                rows.addView(palette.hairline(), LayoutParams(MATCH_PARENT, palette.dp(1)))
            }
            rows.addView(buildFeedRow(record), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        older.visibility = if (hasOlder) VISIBLE else GONE
        if (displayedRecords.isEmpty() && !hasOlder && !keepHeadingVisible) {
            renderEmptyState()
            emptyState.visibility = VISIBLE
        } else {
            emptyState.visibility = GONE
        }
    }

    private fun buildFeedRow(record: AppServices.LatestRecord): LinearLayout {
        val originTint = if (record.isSavedReading) palette.accent else palette.ink
        val dateText = android.text.format.DateFormat.getDateFormat(context).format(java.util.Date(record.recordedAtMs))
        val timeText = MemoedFormatting.timeOnly(context, record.recordedAtMs)
        val accessibleLabel = resources.getString(
            R.string.media_original_label,
            resources.getString(record.label),
            dateText,
            timeText,
        )

        val row = object : LinearLayout(context) {
            override fun findViewsWithText(outViews: ArrayList<View>, searched: CharSequence, flags: Int) {
                if ((flags and FIND_VIEWS_WITH_TEXT) != 0 &&
                    contentDescription?.contains(searched, ignoreCase = true) == true &&
                    !outViews.contains(this)
                ) {
                    outViews.add(this)
                }
                super.findViewsWithText(outViews, searched, flags)
            }
        }.apply {
            tag = record.id
            orientation = VERTICAL
            isSaveEnabled = false
            isEnabled = !busy
            isClickable = true
            isFocusable = true
            background = palette.roundedBg(0x00000000, 10f, clickable = true)
            setPadding(0, palette.dp(14), 0, palette.dp(14))
            contentDescription = accessibleLabel
            setOnFocusChangeListener { _, focused -> if (!focused) isFocusableInTouchMode = false }
            setOnClickListener { openRow(record, it) }
        }

        // Provenance + time header row
        val header = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(palette.iconView(MemoedFormatting.originIconRes(record), 15, originTint).apply {
                (layoutParams as LayoutParams).marginEnd = palette.dp(5)
            })
            addView(TextView(context).apply {
                text = MemoedFormatting.originLabel(context, record)
                setTextColor(originTint)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            }, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(TextView(context).apply {
                text = timeText
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            })
        }
        row.addView(header, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) })

        // Body per record kind (with 4:5 photo/video framing matching approved design!)
        when {
            record.isSavedReading -> row.addView(buildReadingBody(record), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            record.kind == "photo" -> row.addView(buildPhotoOrVideoBody(record, isVideo = false), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            record.kind == "video" -> row.addView(buildPhotoOrVideoBody(record, isVideo = true), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            record.kind == "audio" -> row.addView(buildAudioBody(record), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            else -> row.addView(buildNoteBody(record), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        return row
    }

    private fun buildPhotoOrVideoBody(record: AppServices.LatestRecord, isVideo: Boolean): LinearLayout =
        LinearLayout(context).apply {
            orientation = VERTICAL
            val mediaBox = AspectRatioFrameLayout(context, widthRatio = 4, heightRatio = 5).apply {
                background = palette.roundedBg(palette.surface, 10f, palette.line)
                clipToOutline = true
            }
            val imageView = ImageView(context).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                contentDescription = MemoedFormatting.originLabel(context, record)
            }
            mediaBox.addView(imageView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

            val cached = FeedMediaCache.get(record.mediaVersionKey)
            if (cached != null) {
                imageView.setImageBitmap(cached)
            } else {
                loadFeedMedia(record) { bmp ->
                    if (bmp != null && mediaBox.isAttachedToWindow) {
                        imageView.setImageBitmap(bmp)
                    }
                }
            }

            if (isVideo) {
                val playBadge = FrameLayout(context).apply {
                    background = palette.circleBg(0x8F000000.toInt())
                    addView(
                        palette.iconView(R.drawable.ic_play_arrow, 28, 0xFFFFFFFF.toInt()),
                        FrameLayout.LayoutParams(palette.dp(28), palette.dp(28), Gravity.CENTER),
                    )
                }
                mediaBox.addView(playBadge, FrameLayout.LayoutParams(palette.dp(48), palette.dp(48), Gravity.CENTER))
            }

            addView(mediaBox, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

            val caption = record.preview?.trim().orEmpty()
            if (caption.isNotEmpty()) {
                addView(
                    palette.passageText(caption, largerReading, maxLines = 3).apply {
                        setPadding(0, palette.dp(8), 0, 0)
                    },
                    LayoutParams(MATCH_PARENT, WRAP_CONTENT),
                )
            }

            // Honest awaiting-analysis cue for unanalyzed local media
            if (caption.isEmpty()) {
                addView(LinearLayout(context).apply {
                    orientation = HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, palette.dp(8), 0, 0)
                    addView(palette.iconView(R.drawable.ic_schedule, 14, palette.muted).apply {
                        (layoutParams as LayoutParams).marginEnd = palette.dp(5)
                    })
                    addView(TextView(context).apply {
                        setText(R.string.awaiting_analysis)
                        setTextColor(palette.muted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    })
                })
            }
        }

    private fun buildAudioBody(record: AppServices.LatestRecord): LinearLayout = LinearLayout(context).apply {
        orientation = VERTICAL
        val body = record.preview?.trim().orEmpty()
        if (body.isNotEmpty()) {
            addView(palette.passageText(body, largerReading, maxLines = 5))
        } else {
            val card = LinearLayout(context).apply {
                orientation = HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                background = palette.roundedBg(palette.surface, 10f, palette.line)
                setPadding(palette.dp(12), palette.dp(11), palette.dp(12), palette.dp(11))
                addView(palette.iconView(R.drawable.ic_graphic_eq, 18, palette.accent).apply {
                    (layoutParams as LayoutParams).marginEnd = palette.dp(10)
                })
                addView(LinearLayout(context).apply {
                    orientation = VERTICAL
                    addView(TextView(context).apply {
                        text = MemoedFormatting.originLabel(context, record)
                        setTextColor(palette.ink)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    })
                    addView(TextView(context).apply {
                        setText(R.string.awaiting_analysis)
                        setTextColor(palette.muted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    })
                }, LayoutParams(0, WRAP_CONTENT, 1f))
                addView(palette.iconView(R.drawable.ic_play_arrow, 20, palette.muted))
            }
            addView(card, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
    }

    private fun buildNoteBody(record: AppServices.LatestRecord): LinearLayout = LinearLayout(context).apply {
        orientation = VERTICAL
        val textToShow = record.originalBody ?: record.preview.orEmpty()
        if (textToShow.isNotBlank()) {
            addView(palette.passageText(textToShow, largerReading, maxLines = 6))
        }
        if (!record.correctionBody.isNullOrBlank()) {
            addView(TextView(context).apply {
                text = "${context.getString(R.string.correction_feed_cue)} · ${record.correctionBody}"
                setTextColor(palette.accent)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                setPadding(0, palette.dp(6), 0, 0)
            })
        }
    }

    private fun buildReadingBody(record: AppServices.LatestRecord): LinearLayout = LinearLayout(context).apply {
        orientation = VERTICAL
        background = palette.roundedBg(palette.surface, 12f, palette.line)
        setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
        val textToShow = record.originalBody ?: record.preview.orEmpty()
        if (textToShow.isNotBlank()) {
            addView(palette.passageText(textToShow, largerReading, maxLines = 6))
        }
        if (!record.correctionBody.isNullOrBlank()) {
            addView(TextView(context).apply {
                text = "${context.getString(R.string.correction_feed_cue)} · ${record.correctionBody}"
                setTextColor(palette.accent)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setPadding(0, palette.dp(6), 0, 0)
            })
        }
    }

    private fun renderEmptyState() {
        emptyState.removeAllViews()
        emptyState.addView(palette.hairline(thick = true), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            topMargin = palette.dp(8)
            bottomMargin = palette.dp(16)
        })
        if (currentScope != ProtectedStore.LocalSourceScope.ALL) {
            emptyState.addView(TextView(context).apply {
                setText(R.string.filtered_feed_empty)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
            emptyState.addView(
                palette.textActionButton(context.getString(R.string.show_all), tint = palette.accent) {
                    setScope(ProtectedStore.LocalSourceScope.ALL)
                    onScopeChanged(ProtectedStore.LocalSourceScope.ALL)
                },
                LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = palette.dp(8) },
            )
        } else {
            emptyState.addView(TextView(context).apply {
                setText(R.string.memory_empty_title)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
            emptyState.addView(TextView(context).apply {
                setText(R.string.memory_empty_subtitle)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                setPadding(0, palette.dp(6), 0, palette.dp(14))
                palette.applyPhraseLineBreak(this)
            })
            val row = LinearLayout(context).apply {
                orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
                addView(
                    palette.pillButton(context.getString(R.string.note_hint), R.drawable.ic_edit_note, filled = true) {
                        onWriteNote()
                    },
                    LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                        if (palette.usesStackedLayout) bottomMargin = palette.dp(8) else marginEnd = palette.dp(10)
                    },
                )
                addView(
                    palette.textActionButton(context.getString(R.string.capture_tab), tint = palette.accent) {
                        onGoCapture()
                    }
                )
            }
            emptyState.addView(row, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
    }

    fun rowIndex(row: View): Int = rows.indexOfChild(row)

    fun rowById(id: String): View? = rows.findViewWithTag(id)

    fun removeSource(sourceId: String) {
        val removed = displayedRecords.removeAll { it.id == sourceId }
        if (removed) {
            val snapshot = displayedRecords.toList()
            show(snapshot, older.visibility == VISIBLE, append = false, keepHeadingVisible = true)
        } else {
            rows.findViewWithTag<View>(sourceId)?.let(rows::removeView)
        }
    }

    fun focusAfterRefusal(id: String, index: Int, accessibilityFocused: Boolean) {
        val clickableRows = (0 until rows.childCount).map { it to rows.getChildAt(it) }
            .filter { (_, v) -> v.isClickable && v.tag != null }
        val target = rows.findViewWithTag<View>(id)
            ?: clickableRows.firstOrNull { (i, _) -> i >= index }?.second
            ?: clickableRows.lastOrNull()?.second
            ?: heading
        target.isFocusableInTouchMode = true
        target.requestFocus()
        if (accessibilityFocused) {
            target.performAccessibilityAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS, null)
        }
    }

    fun setBusy(value: Boolean) {
        busy = value
        older.isEnabled = !value
        for (index in 0 until rows.childCount) {
            val child = rows.getChildAt(index)
            if (child.tag != null) child.isEnabled = !value
        }
    }
}

internal class FeedRequests {
    var current = 0L
        private set

    fun invalidate() = ++current
    fun invalidateIfCurrent(epoch: Long) = if (isCurrent(epoch)) invalidate() else null
    fun isCurrent(epoch: Long) = current == epoch
}
