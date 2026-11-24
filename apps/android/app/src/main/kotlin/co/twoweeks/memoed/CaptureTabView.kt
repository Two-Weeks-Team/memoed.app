package co.twoweeks.memoed

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Typeface
import android.media.MediaPlayer
import android.os.Build
import android.os.SystemClock
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.inputmethod.EditorInfo
import android.widget.Chronometer
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import org.json.JSONObject

internal class CaptureTabView(
    context: Context,
    private val palette: MemoedPalette,
    private val onSettings: () -> Unit,
    private val onToggleRecording: () -> Unit,
    private val onCapturePhoto: () -> Unit,
    private val onCaptureVideo: () -> Unit,
    private val onPickLibrary: () -> Unit,
    private val onOpenNoteComposer: () -> Unit,
    private val onOpenReadingComposer: () -> Unit,
    private val onSearch: (String) -> Unit,
    private val onAskTextQuestion: (String) -> Unit,
    private val onToggleVoiceQuestion: () -> Unit,
    private val onStartVoiceHold: () -> Unit,
    private val onFinishVoiceHold: (Boolean) -> Unit,
    private val onCancelVoiceQuestion: () -> Unit,
    private val onOpenScopeSheet: () -> Unit,
    private val onClearScope: () -> Unit,
    private val onSeeAllMemories: () -> Unit,
    private val onOpenLatest: (AppServices.LatestRecord) -> Unit,
    private val onOpenSearchOriginal: (AppServices.Evidence) -> Unit,
    private val onAddEvidenceToPlan: (AppServices.Evidence) -> Unit,
    private val onCorrectEvidence: (AppServices.Evidence) -> Unit,
    private val onOpenQuestionOriginal: (Questions.LocalOriginal) -> Unit,
    private val onOpenAppSettings: () -> Unit,
    private val loadThumbnail: (AppServices.LatestRecord, (Bitmap?) -> Unit) -> Unit,
    private val loadQuestionAudio: (Questions.Result, (ByteArray?) -> Unit) -> Unit,
) : LinearLayout(context) {
    private val scrollContent = LinearLayout(context).apply {
        orientation = VERTICAL
        setPadding(palette.dp(20), palette.dp(4), palette.dp(20), palette.dp(28))
    }
    val scrollView = ScrollView(context).apply {
        id = R.id.capture_scroll
        addView(scrollContent, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    private val focusAnchor = View(context).apply {
        isFocusable = true
        isFocusableInTouchMode = true
        if (Build.VERSION.SDK_INT >= 26) defaultFocusHighlightEnabled = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }
    private val headingRow: LinearLayout
    private val captureDeck: LinearLayout
    private val statusBanner = LinearLayout(context).apply {
        orientation = VERTICAL
        visibility = GONE
    }
    private val recordingBanner = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        visibility = GONE
        background = palette.roundedBg(palette.conflictWash, 14f, palette.conflictInk)
        setPadding(palette.dp(14), palette.dp(10), palette.dp(12), palette.dp(10))
    }
    private val recordingTimer = Chronometer(context).apply {
        id = R.id.recording_timer
        format = resources.getString(R.string.recording_timer_format)
        setTextColor(palette.conflictInk)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
    }
    private val voiceQuestionBanner = LinearLayout(context).apply {
        orientation = VERTICAL
        visibility = GONE
        background = palette.roundedBg(palette.accentWash, 14f, palette.accent)
        setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
    }
    private val voiceQuestionTimer = Chronometer(context).apply {
        setTextColor(palette.accent)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
    }

    private val statusText = TextView(context).apply {
        id = R.id.memory_status
        setTextColor(palette.ink)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
        accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
        palette.applyPhraseLineBreak(this)
    }
    private val statusActionRow = LinearLayout(context).apply {
        orientation = HORIZONTAL
        visibility = GONE
    }

    // Capture deck controls
    private val recordHero: LinearLayout
    private val recordHeroLabel: TextView
    private val photoTile: LinearLayout
    private val noteTile: LinearLayout
    private val videoPill: LinearLayout
    private val libraryPill: LinearLayout
    private val readingPill: LinearLayout

    // Search & question controls
    private val searchPill: LinearLayout
    val queryInput: EditText
    private val clearQueryButton: FrameLayout
    private val voiceQuestionButton: FrameLayout
    private val scopeButton: FrameLayout
    private val searchSecondaryRow = LinearLayout(context).apply {
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        visibility = GONE
    }
    private val activeScopeChip = LinearLayout(context).apply {
        id = R.id.search_scope_chip
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = palette.dp(40)
        setPadding(palette.dp(12), palette.dp(6), palette.dp(10), palette.dp(6))
        background = palette.roundedBg(palette.accentWash, 999f, palette.accent, clickable = true)
        isClickable = true
        isFocusable = true
        visibility = GONE
    }
    private val activeScopeText = TextView(context).apply {
        setTextColor(palette.accent)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
    }
    private val dismissSearchBtn: LinearLayout
    private val actionButtonsRow: LinearLayout
    private val searchSubmitBtn: LinearLayout
    private val askQuestionBtn: LinearLayout
    private val searchResultsContainer = LinearLayout(context).apply {
        orientation = VERTICAL
        visibility = GONE
    }
    private val savedQuestionContainer = LinearLayout(context).apply {
        id = R.id.saved_question_card
        orientation = VERTICAL
        visibility = GONE
    }
    private val latestDivider: View
    private val latestSection = LinearLayout(context).apply {
        id = R.id.latest_record
        orientation = VERTICAL
    }
    private val latestCardHost = FrameLayout(context)

    // State
    private var busy = false
    private var mediaWriting = false
    private var audioRecording = false
    private var voiceQuestionActive = false
    private var voiceQuestionHold = false
    private var searchFocused = false
    private var submittedQuery: String? = null
    private var currentScope = ProtectedStore.LocalSourceScope.ALL
    private var latestRecord: AppServices.LatestRecord? = null
    private var savedQuestion: Questions.Result? = null
    private var lastLookup: AppServices.Lookup? = null
    private var largerReading = false
    private var questionPlayer: MediaPlayer? = null
    private var questionDataSource: MemoryWavDataSource? = null
    private var playingQuestionId: String? = null
    private var questionAudioEpoch = 0L

    val isInSearchMode: Boolean
        get() = searchFocused || queryInput.text.toString().isNotBlank() || submittedQuery != null

    val activeKeywordQuery: String?
        get() = submittedQuery?.takeIf { it == queryInput.text.toString().trim() }

    init {
        orientation = VERTICAL
        setBackgroundColor(palette.paper)

        // Non-input touch-mode focus sink at top edge so initial launch, warm relaunch,
        // and sheet dismissal never auto-focus queryInput and collapse Capture home.
        addView(focusAnchor, LayoutParams(MATCH_PARENT, 0))

        // Top App Bar
        val topBar = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(56)
            setPadding(palette.dp(20), palette.dp(4), palette.dp(8), palette.dp(4))
            addView(palette.brandWordmark(), LayoutParams(0, WRAP_CONTENT, 1f))
            addView(
                palette.iconButton(R.drawable.ic_more_vert, palette.ink, context.getString(R.string.settings)) {
                    clearSearchFocus()
                    onSettings()
                }.apply { id = R.id.settings_button }
            )
        }
        addView(topBar, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Quiet journal header
        headingRow = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            gravity = if (palette.usesStackedLayout) Gravity.START else Gravity.BOTTOM
            addView(
                TextView(context).apply {
                    id = R.id.screen_heading
                    setText(R.string.capture_tab)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 30f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    letterSpacing = -0.02f
                    if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
                },
                if (palette.usesStackedLayout) LayoutParams(MATCH_PARENT, WRAP_CONTENT)
                else LayoutParams(0, WRAP_CONTENT, 1f),
            )
            addView(
                TextView(context).apply {
                    text = MemoedFormatting.headerToday(context)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL)
                },
                LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                    if (palette.usesStackedLayout) topMargin = palette.dp(2)
                },
            )
        }
        scrollContent.addView(headingRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            bottomMargin = palette.dp(16)
        })

        // Status banner
        statusBanner.apply {
            background = palette.roundedBg(palette.surface, 14f, palette.line)
            setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
            addView(statusText, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(statusActionRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(4) })
        }
        scrollContent.addView(statusBanner, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            bottomMargin = palette.dp(12)
        })

        // Active audio recording banner
        recordingBanner.apply {
            addView(palette.iconView(R.drawable.ic_mic, 18, palette.conflictInk).apply {
                (layoutParams as LayoutParams).marginEnd = palette.dp(8)
            })
            addView(recordingTimer, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(
                palette.pillButton(
                    label = context.getString(R.string.stop_recording),
                    iconRes = R.drawable.ic_stop,
                    filled = true,
                ) { onToggleRecording() }
            )
        }
        scrollContent.addView(recordingBanner, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            bottomMargin = palette.dp(12)
        })

        // Active voice question banner
        voiceQuestionBanner.apply {
            addView(LinearLayout(context).apply {
                orientation = HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                addView(palette.iconView(R.drawable.ic_graphic_eq, 18, palette.accent).apply {
                    (layoutParams as LayoutParams).marginEnd = palette.dp(8)
                })
                addView(TextView(context).apply {
                    setText(R.string.question_recording_voice)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    palette.applyPhraseLineBreak(this)
                }, LayoutParams(0, WRAP_CONTENT, 1f))
                addView(voiceQuestionTimer, LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
            }, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(LinearLayout(context).apply {
                orientation = HORIZONTAL
                addView(
                    palette.pillButton(context.getString(R.string.question_cancel), filled = false) {
                        onCancelVoiceQuestion()
                    }.apply { id = R.id.question_cancel },
                    LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(8) },
                )
                addView(
                    palette.pillButton(context.getString(R.string.question_finish_voice), filled = true) {
                        onToggleVoiceQuestion()
                    }.apply { id = R.id.question_voice_toggle },
                    LayoutParams(0, WRAP_CONTENT, 1f),
                )
            }, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(10) })
        }
        scrollContent.addView(voiceQuestionBanner, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            bottomMargin = palette.dp(12)
        })

        // Capture Deck: 1 Hero + 2 Primary + 3 Compact Secondary
        recordHeroLabel = TextView(context).apply {
            setText(R.string.record_media)
            setTextColor(palette.paper)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        }
        recordHero = LinearLayout(context).apply {
            id = R.id.record_media
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(64)
            setPadding(palette.dp(14), palette.dp(12), palette.dp(16), palette.dp(12))
            background = palette.roundedBg(palette.ink, 16f, clickable = true)
            isClickable = true
            isFocusable = true
            addView(
                FrameLayout(context).apply {
                    background = palette.circleBg(if (palette.isDark) 0x26000000 else 0x26FFFFFF)
                    addView(palette.iconView(R.drawable.ic_mic, 19, palette.paper), FrameLayout.LayoutParams(palette.dp(19), palette.dp(19), Gravity.CENTER))
                },
                LayoutParams(palette.dp(38), palette.dp(38)).apply { marginEnd = palette.dp(12) },
            )
            addView(recordHeroLabel, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(palette.iconView(R.drawable.ic_graphic_eq, 18, palette.paper).apply { alpha = 0.65f })
            setOnClickListener { onToggleRecording() }
        }

        photoTile = buildPrimaryTile(R.id.capture_photo, R.drawable.ic_photo_camera, context.getString(R.string.capture_photo), onCapturePhoto)
        noteTile = buildPrimaryTile(R.id.open_note_composer, R.drawable.ic_edit_note, context.getString(R.string.note_hint), onOpenNoteComposer)

        val primaryRow = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            if (palette.usesStackedLayout) {
                addView(photoTile, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) })
                addView(noteTile, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            } else {
                addView(photoTile, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) })
                addView(noteTile, LayoutParams(0, WRAP_CONTENT, 1f))
            }
        }

        videoPill = buildSecondaryPill(R.id.capture_video, R.drawable.ic_videocam, context.getString(R.string.video_short), onCaptureVideo)
        libraryPill = buildSecondaryPill(R.id.pick_media, R.drawable.ic_photo_library, context.getString(R.string.library_short), onPickLibrary)
        readingPill = buildSecondaryPill(R.id.open_reading_composer, R.drawable.ic_link, context.getString(R.string.reading_short), onOpenReadingComposer)

        val secondaryView: View = if (palette.usesStackedLayout) {
            HorizontalScrollView(context).apply {
                isHorizontalScrollBarEnabled = false
                addView(LinearLayout(context).apply {
                    orientation = HORIZONTAL
                    addView(videoPill, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = palette.dp(8) })
                    addView(libraryPill, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = palette.dp(8) })
                    addView(readingPill, LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
                })
            }
        } else {
            LinearLayout(context).apply {
                orientation = HORIZONTAL
                addView(videoPill, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(8) })
                addView(libraryPill, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(8) })
                addView(readingPill, LayoutParams(0, WRAP_CONTENT, 1f))
            }
        }

        captureDeck = LinearLayout(context).apply {
            orientation = VERTICAL
            addView(recordHero, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) })
            addView(primaryRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) })
            addView(secondaryView, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        scrollContent.addView(captureDeck, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            bottomMargin = palette.dp(22)
        })

        // Search & Question Pill + Scope Circle
        queryInput = EditText(context).apply {
            id = R.id.memory_query
            setHint(R.string.search_memories)
            setHintTextColor(palette.muted)
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            background = null
            inputType = InputType.TYPE_CLASS_TEXT
            isSingleLine = true
            imeOptions = EditorInfo.IME_ACTION_SEARCH
            isSaveEnabled = false // Unsent query/question draft is never written to view hierarchy state
            contentDescription = context.getString(R.string.search_memories)
            setPadding(palette.dp(8), palette.dp(10), palette.dp(4), palette.dp(10))
            setOnFocusChangeListener { _, hasFocus ->
                if (hasFocus) {
                    searchFocused = true
                    updateSearchModeUi()
                }
            }
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_SEARCH) {
                    triggerSearch()
                    true
                } else false
            }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
                override fun afterTextChanged(s: Editable?) {
                    if (s.isNullOrBlank()) {
                        submittedQuery = null
                        lastLookup = null
                    }
                    updateSearchModeUi()
                }
            })
        }

        clearQueryButton = palette.iconButton(R.drawable.ic_close, palette.muted, context.getString(R.string.clear_search)) {
            clearSearch()
        }.apply { visibility = GONE }

        voiceQuestionButton = buildVoiceQuestionButton()

        searchPill = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(50)
            setPadding(palette.dp(14), 0, palette.dp(4), 0)
            background = palette.roundedBg(palette.surface, 999f, palette.line)
            addView(palette.iconView(R.drawable.ic_search, 20, palette.muted))
            addView(queryInput, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(clearQueryButton)
            addView(voiceQuestionButton)
        }

        scopeButton = FrameLayout(context).apply {
            id = R.id.search_scope_button
            background = palette.circleBg(palette.paper, palette.line, clickable = true)
            isClickable = true
            isFocusable = true
            contentDescription = context.getString(R.string.scope_cd, MemoedFormatting.scopeLabel(context, currentScope))
            addView(palette.iconView(R.drawable.ic_tune, 20, palette.ink), FrameLayout.LayoutParams(palette.dp(20), palette.dp(20), Gravity.CENTER))
            setOnClickListener {
                clearSearchFocus()
                onOpenScopeSheet()
            }
        }

        val searchBarRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(searchPill, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(8) })
            addView(scopeButton, LayoutParams(palette.dp(50), palette.dp(50)))
        }
        scrollContent.addView(searchBarRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Secondary row: active scope chip + close/cancel search
        activeScopeChip.apply {
            addView(activeScopeText, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = palette.dp(4) })
            addView(palette.iconView(R.drawable.ic_close, 14, palette.accent))
            setOnClickListener { onClearScope() }
        }
        dismissSearchBtn = palette.textActionButton(context.getString(R.string.close_search), tint = palette.accent) {
            clearSearchFocus()
            if (queryInput.text.toString().isBlank()) clearSearch()
            else updateSearchModeUi()
        }
        searchSecondaryRow.apply {
            addView(activeScopeChip, LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
            addView(View(context), LayoutParams(0, 1, 1f))
            addView(dismissSearchBtn, LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        }
        scrollContent.addView(searchSecondaryRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(6)
        })

        // Distinct Search & Ask Question buttons
        searchSubmitBtn = palette.pillButton(
            label = context.getString(R.string.search_button),
            iconRes = R.drawable.ic_search,
            filled = true,
        ) { triggerSearch() }.apply { id = R.id.search_memories }

        askQuestionBtn = palette.pillButton(
            label = context.getString(R.string.ask_question_button),
            iconRes = R.drawable.ic_help_outline,
            filled = false,
        ) {
            val q = queryInput.text.toString().trim()
            if (q.isNotEmpty()) {
                clearSearchFocus()
                onAskTextQuestion(q)
            }
        }.apply { id = R.id.question_submit }

        actionButtonsRow = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            visibility = GONE
            if (palette.usesStackedLayout) {
                addView(searchSubmitBtn, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(8) })
                addView(askQuestionBtn, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            } else {
                addView(searchSubmitBtn, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(8) })
                addView(askQuestionBtn, LayoutParams(0, WRAP_CONTENT, 1f))
            }
        }
        scrollContent.addView(actionButtonsRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(12)
        })

        // Search results container
        scrollContent.addView(searchResultsContainer, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(14)
        })

        // Saved question card container
        scrollContent.addView(savedQuestionContainer, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(14)
        })

        // Latest record section (at most 1 record)
        latestDivider = palette.hairline()
        scrollContent.addView(latestDivider, LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            topMargin = palette.dp(22)
            bottomMargin = palette.dp(10)
        })
        val latestHeader = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(
                TextView(context).apply {
                    setText(R.string.latest_record)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
                },
                LayoutParams(0, WRAP_CONTENT, 1f),
            )
            addView(
                palette.textActionButton(
                    label = context.getString(R.string.see_all),
                    iconRes = null,
                    tint = palette.accent,
                    bold = false,
                ) { onSeeAllMemories() }.apply {
                    id = R.id.latest_see_all
                    addView(palette.iconView(R.drawable.ic_chevron_right, 16, palette.accent))
                }
            )
        }
        latestSection.apply {
            addView(latestHeader, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            addView(latestCardHost, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(6) })
        }
        scrollContent.addView(latestSection, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        addView(scrollView, LayoutParams(MATCH_PARENT, 0, 1f))
        renderLatestRecord()
        updateControls()
        focusAnchor.requestFocus()
    }

    private fun buildPrimaryTile(viewId: Int, iconRes: Int, label: String, onClick: () -> Unit): LinearLayout =
        LinearLayout(context).apply {
            id = viewId
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(60)
            setPadding(palette.dp(12), palette.dp(10), palette.dp(12), palette.dp(10))
            background = palette.roundedBg(palette.surface, 16f, palette.line, clickable = true)
            isClickable = true
            isFocusable = true
            addView(
                FrameLayout(context).apply {
                    background = palette.circleBg(palette.paper, palette.line)
                    addView(palette.iconView(iconRes, 18, palette.ink), FrameLayout.LayoutParams(palette.dp(18), palette.dp(18), Gravity.CENTER))
                },
                LayoutParams(palette.dp(34), palette.dp(34)).apply { marginEnd = palette.dp(10) },
            )
            addView(TextView(context).apply {
                text = label
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                maxLines = 2
            }, LayoutParams(0, WRAP_CONTENT, 1f))
            setOnClickListener { onClick() }
        }

    private fun buildSecondaryPill(viewId: Int, iconRes: Int, label: String, onClick: () -> Unit): LinearLayout =
        LinearLayout(context).apply {
            id = viewId
            orientation = HORIZONTAL
            gravity = Gravity.CENTER
            minimumHeight = palette.dp(48)
            setPadding(palette.dp(12), palette.dp(8), palette.dp(12), palette.dp(8))
            background = palette.roundedBg(palette.surface, 12f, palette.line, clickable = true)
            isClickable = true
            isFocusable = true
            addView(palette.iconView(iconRes, 17, palette.muted).apply {
                (layoutParams as LayoutParams).marginEnd = palette.dp(5)
            })
            addView(TextView(context).apply {
                text = label
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                maxLines = 1
            })
            setOnClickListener { onClick() }
        }

    private fun buildVoiceQuestionButton(): FrameLayout = FrameLayout(context).apply {
        id = R.id.question_voice
        val size = palette.dp(48)
        layoutParams = LayoutParams(size, size)
        background = palette.circleBg(0x00000000, clickable = true)
        isClickable = true
        isFocusable = true
        contentDescription = context.getString(R.string.question_voice)
        addView(palette.iconView(R.drawable.ic_graphic_eq, 21, palette.accent), FrameLayout.LayoutParams(palette.dp(21), palette.dp(21), Gravity.CENTER))

        var downTime = 0L
        var holdTriggered = false
        val holdRunnable = Runnable {
            holdTriggered = true
            onStartVoiceHold()
        }
        setOnTouchListener { view, event ->
            if (!isEnabled) return@setOnTouchListener false
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downTime = SystemClock.uptimeMillis()
                    holdTriggered = false
                    view.isPressed = true
                    view.postDelayed(holdRunnable, 350L)
                    true
                }
                MotionEvent.ACTION_UP -> {
                    view.removeCallbacks(holdRunnable)
                    view.isPressed = false
                    if (holdTriggered) {
                        onFinishVoiceHold(false)
                    } else {
                        view.performClick()
                    }
                    true
                }
                MotionEvent.ACTION_CANCEL -> {
                    view.removeCallbacks(holdRunnable)
                    view.isPressed = false
                    if (holdTriggered) onFinishVoiceHold(true)
                    true
                }
                else -> false
            }
        }
        setOnClickListener {
            clearSearchFocus()
            onToggleVoiceQuestion()
        }
        setOnKeyListener { view, keyCode, event ->
            if (keyCode == KeyEvent.KEYCODE_SPACE && event.action == KeyEvent.ACTION_UP && !event.isCanceled) {
                view.performClick()
                true
            } else false
        }
    }

    private fun triggerSearch() {
        val q = queryInput.text.toString().trim()
        if (q.isEmpty()) return
        submittedQuery = q
        clearSearchFocus()
        onSearch(q)
    }

    fun clearSearchFocus() {
        searchFocused = false
        if (queryInput.hasFocus()) {
            focusAnchor.requestFocus()
            queryInput.clearFocus()
        }
        val imm = context.getSystemService(android.view.inputmethod.InputMethodManager::class.java)
        imm?.hideSoftInputFromWindow(queryInput.windowToken, 0)
        updateSearchModeUi()
    }

    fun clearSearch() {
        searchFocused = false
        submittedQuery = null
        if (queryInput.text.isNotEmpty()) queryInput.text.clear()
        clearKeywordResults()
        clearSearchFocus()
    }

    fun focusSearch() {
        searchFocused = true
        updateSearchModeUi()
        queryInput.requestFocus()
    }

    private fun clearKeywordResults() {
        lastLookup = null
        searchResultsContainer.removeAllViews()
        searchResultsContainer.visibility = GONE
    }

    fun setScope(scope: ProtectedStore.LocalSourceScope) {
        if (scope != currentScope) clearKeywordResults()
        currentScope = scope
        val filtered = scope != ProtectedStore.LocalSourceScope.ALL
        scopeButton.background = palette.circleBg(
            if (filtered) palette.accentWash else palette.paper,
            if (filtered) palette.accent else palette.line,
            clickable = true,
        )
        (scopeButton.getChildAt(0) as? ImageView)?.setImageDrawable(
            palette.tintedIcon(R.drawable.ic_tune, if (filtered) palette.accent else palette.ink)
        )
        scopeButton.contentDescription = context.getString(R.string.scope_cd, MemoedFormatting.scopeLabel(context, scope))
        activeScopeText.text = MemoedFormatting.scopeLabel(context, scope)
        activeScopeChip.visibility = if (filtered) VISIBLE else GONE
        updateSearchModeUi()
    }

    fun setLargerReading(enabled: Boolean) {
        largerReading = enabled
        renderSavedQuestion()
        lastLookup?.let { showSearchResults(it) }
    }

    fun setBusy(value: Boolean) {
        busy = value
        updateControls()
    }

    fun setMediaWriting(value: Boolean) {
        mediaWriting = value
        updateControls()
    }

    fun setRecording(active: Boolean) {
        if (audioRecording == active) return
        audioRecording = active
        recordHeroLabel.setText(if (active) R.string.stop_recording else R.string.record_media)
        recordingBanner.visibility = if (active) VISIBLE else GONE
        if (active) {
            recordingTimer.base = SystemClock.elapsedRealtime()
            recordingTimer.start()
        } else {
            recordingTimer.stop()
        }
        updateControls()
    }

    fun setVoiceQuestionRecording(active: Boolean, hold: Boolean = false) {
        voiceQuestionActive = active
        voiceQuestionHold = active && hold
        voiceQuestionBanner.visibility = if (active) VISIBLE else GONE
        (voiceQuestionButton.getChildAt(0) as? ImageView)?.setImageDrawable(
            palette.tintedIcon(
                if (active) R.drawable.ic_stop else R.drawable.ic_graphic_eq,
                if (active) palette.conflictInk else palette.accent,
            )
        )
        if (active) {
            voiceQuestionTimer.base = SystemClock.elapsedRealtime()
            voiceQuestionTimer.start()
        } else {
            voiceQuestionTimer.stop()
        }
        updateControls()
    }

    fun showStatus(messageRes: Int, showAppSettings: Boolean = false) {
        statusText.setText(messageRes)
        statusText.tag = messageRes
        statusActionRow.removeAllViews()
        if (showAppSettings) {
            statusActionRow.visibility = VISIBLE
            statusActionRow.addView(
                palette.textActionButton(context.getString(R.string.open_app_settings), tint = palette.accent) {
                    onOpenAppSettings()
                }
            )
        } else {
            statusActionRow.visibility = GONE
        }
        statusBanner.visibility = VISIBLE
    }

    fun clearOriginalUnavailableStatus() {
        if (statusText.tag != R.string.original_unavailable) return
        statusText.tag = null
        statusText.text = ""
        statusBanner.visibility = GONE
    }

    fun showLatest(record: AppServices.LatestRecord?) {
        latestRecord = record
        renderLatestRecord()
    }

    fun showSearchResults(lookup: AppServices.Lookup) {
        lastLookup = lookup
        searchResultsContainer.removeAllViews()
        searchResultsContainer.visibility = VISIBLE

        searchResultsContainer.addView(palette.hairline(), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            bottomMargin = palette.dp(10)
        })
        val q = submittedQuery ?: queryInput.text.toString().trim()
        searchResultsContainer.addView(TextView(context).apply {
            text = context.getString(
                R.string.search_results_header,
                q,
                MemoedFormatting.scopeLabel(context, currentScope),
                lookup.cards.size,
            )
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        }, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) })

        if (lookup.cards.isEmpty()) {
            searchResultsContainer.addView(TextView(context).apply {
                setText(if (lookup.missingText == 0) R.string.search_empty else R.string.search_missing_text)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                setPadding(0, palette.dp(8), 0, palette.dp(8))
            })
        } else {
            lookup.cards.forEachIndexed { index, evidence ->
                searchResultsContainer.addView(
                    buildEvidenceCard(evidence, isFirst = index == 0),
                    LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(10) },
                )
            }
        }
        if (lookup.truncated) {
            searchResultsContainer.addView(TextView(context).apply {
                setText(R.string.search_truncated)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setPadding(0, palette.dp(4), 0, 0)
            })
        }
        updateSearchModeUi()
    }

    fun removeSearchSource(sourceId: String) {
        val current = lastLookup ?: return
        val filtered = current.cards.filterNot { it.sourceId == sourceId }
        if (filtered.size != current.cards.size) {
            showSearchResults(current.copy(cards = filtered))
        }
    }

    fun invalidateOriginalSource(sourceId: String, throughRevision: Long? = null) {
        if (latestRecord?.id == sourceId) {
            latestRecord = null
            renderLatestRecord()
        }
        removeSearchSource(sourceId)
        invalidateQuestionOriginal(sourceId, throughRevision)
    }

    fun invalidateQuestionOriginal(sourceId: String, throughRevision: Long?) {
        val question = savedQuestion ?: return
        val pinnedRevision = question.sourceRevisions[sourceId]
        val originals = question.localOriginals.filterNot {
            it.evidence.sourceId == sourceId &&
                (throughRevision == null || it.evidence.version.getLong("rowRevision") <= throughRevision)
        }
        savedQuestion = when {
            pinnedRevision != null && (throughRevision == null || pinnedRevision <= throughRevision) && question.status == "completed" ->
                question.copy(status = "invalidated", artifact = null, localOriginals = emptyList())
            originals.size != question.localOriginals.size -> question.copy(localOriginals = originals)
            else -> return
        }
        renderSavedQuestion()
    }

    fun withdrawCloudQuestion() {
        val question = savedQuestion ?: return
        if (!question.cloudAi || (question.artifact == null && question.localOriginals.isEmpty())) return
        savedQuestion = question.copy(status = "invalidated", artifact = null, localOriginals = emptyList())
        renderSavedQuestion()
    }

    fun withholdScopedQuestion(): Questions.Result? {
        val question = savedQuestion ?: return null
        if ((question.status != "completed" && !question.awaitingRecheck) || (question.sourceRevisions.isEmpty() && !question.cloudAi)) return null
        val hidden = question.copy(artifact = null, localOriginals = emptyList())
        savedQuestion = hidden
        renderSavedQuestion()
        return hidden
    }

    fun showRevalidatedQuestion(hidden: Questions.Result, result: Questions.Result?) {
        if (savedQuestion === hidden && result?.id == hidden.id) showSavedQuestion(result)
    }

    fun showSavedQuestion(result: Questions.Result?, clearInput: Boolean = false) {
        if (clearInput) {
            searchFocused = false
            queryInput.text.clear()
            if (queryInput.hasFocus()) {
                focusAnchor.requestFocus()
                queryInput.clearFocus()
            }
            submittedQuery = null
            clearKeywordResults()
        }
        stopQuestionAudio()
        savedQuestion = result
        renderSavedQuestion()
        updateSearchModeUi()
    }

    private fun renderSavedQuestion() {
        savedQuestionContainer.removeAllViews()
        val q = savedQuestion
        if (q == null) {
            savedQuestionContainer.visibility = GONE
            return
        }
        savedQuestionContainer.visibility = VISIBLE
        val isVoice = q.kind == "ptt_goal"
        val card = LinearLayout(context).apply {
            orientation = VERTICAL
            background = palette.roundedBg(palette.surface, 14f, palette.line)
            setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
        }

        // Header row
        val header = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(
                palette.iconView(
                    if (isVoice) R.drawable.ic_graphic_eq else R.drawable.ic_help_outline,
                    16,
                    palette.accent,
                ).apply { (layoutParams as LayoutParams).marginEnd = palette.dp(6) }
            )
            addView(TextView(context).apply {
                setText(if (isVoice) R.string.saved_voice_question_label else R.string.saved_text_question_label)
                setTextColor(palette.accent)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
            if (q.createdAtMs > 0L) {
                addView(TextView(context).apply {
                    text = " · ${MemoedFormatting.shortDate(context, q.createdAtMs)} ${MemoedFormatting.timeOnly(context, q.createdAtMs)}"
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                }, LayoutParams(0, WRAP_CONTENT, 1f))
            }
        }
        card.addView(header, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        if (!isVoice && !q.inputText.isNullOrBlank()) {
            card.addView(
                palette.passageText(q.inputText, largerReading).apply {
                    setPadding(0, palette.dp(8), 0, palette.dp(6))
                },
                LayoutParams(MATCH_PARENT, WRAP_CONTENT),
            )
        } else if (isVoice) {
            val isPlaying = playingQuestionId == q.id
            val durText = q.durationMs?.let { " (${MemoedFormatting.durationLabel(it)})" }.orEmpty()
            val playBtn = palette.pillButton(
                label = if (isPlaying) context.getString(R.string.stop_voice_question)
                else context.getString(R.string.play_voice_question) + durText,
                iconRes = if (isPlaying) R.drawable.ic_pause else R.drawable.ic_play_arrow,
                filled = true,
            ) {
                if (playingQuestionId == q.id) {
                    stopQuestionAudio()
                    renderSavedQuestion()
                } else {
                    playQuestionAudio(q)
                }
            }
            card.addView(playBtn, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                topMargin = palette.dp(8)
                bottomMargin = palette.dp(8)
            })
        }

        val artifactMsg = q.artifact?.let(::extractArtifactText)
        card.addView(TextView(context).apply {
            id = R.id.question_status
            text = artifactMsg ?: context.getString(
                if (isVoice) R.string.question_voice_saved else R.string.question_text_saved
            )
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
            palette.applyPhraseLineBreak(this)
        }, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        if (q.localOriginals.isNotEmpty()) {
            val localBox = LinearLayout(context).apply {
                id = R.id.question_local_results
                orientation = VERTICAL
                addView(palette.hairline(), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
                    topMargin = palette.dp(10)
                    bottomMargin = palette.dp(8)
                })
                addView(TextView(context).apply {
                    setText(R.string.question_local_results)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
                q.localOriginals.forEachIndexed { idx, match ->
                    addView(
                        palette.textActionButton(
                            label = context.getString(R.string.question_open_original, idx + 1) + " · ${match.evidence.excerpt.take(36)}",
                            iconRes = R.drawable.ic_description,
                            tint = palette.accent,
                        ) { onOpenQuestionOriginal(match) }.apply {
                            if (idx == 0) id = R.id.question_open_original
                        },
                        LayoutParams(MATCH_PARENT, WRAP_CONTENT),
                    )
                }
            }
            card.addView(localBox, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        savedQuestionContainer.addView(card, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    private fun playQuestionAudio(q: Questions.Result) {
        stopQuestionAudio()
        val epoch = questionAudioEpoch
        loadQuestionAudio(q) { bytes ->
            if (epoch != questionAudioEpoch || !isShown || savedQuestion?.id != q.id ||
                bytes == null || bytes.size <= 44) {
                bytes?.fill(0)
                return@loadQuestionAudio
            }
            val ds = MemoryWavDataSource(bytes)
            val player = MediaPlayer()
            questionDataSource = ds
            questionPlayer = player
            playingQuestionId = q.id
            renderSavedQuestion()
            try {
                player.setDataSource(ds)
                player.setOnCompletionListener { completed ->
                    if (questionPlayer === completed) {
                        stopQuestionAudio()
                        renderSavedQuestion()
                    }
                }
                player.setOnErrorListener { failed, _, _ ->
                    if (questionPlayer === failed) {
                        stopQuestionAudio()
                        renderSavedQuestion()
                    }
                    true
                }
                player.prepare()
                player.start()
            } catch (_: Exception) {
                stopQuestionAudio()
                renderSavedQuestion()
            }
        }
    }

    fun stopQuestionAudio() {
        questionAudioEpoch++
        playingQuestionId = null
        val p = questionPlayer
        questionPlayer = null
        runCatching { p?.release() }
        val ds = questionDataSource
        questionDataSource = null
        runCatching { ds?.close() }
    }

    private fun buildEvidenceCard(evidence: AppServices.Evidence, isFirst: Boolean): LinearLayout {
        val isRef = evidence.purpose == "reference"
        val tint = if (isRef) palette.accent else palette.muted
        return LinearLayout(context).apply {
            tag = evidence.sourceId
            orientation = VERTICAL
            background = palette.roundedBg(palette.surface, 14f, palette.line)
            setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(8))

            addView(LinearLayout(context).apply {
                orientation = HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                addView(palette.iconView(if (isRef) R.drawable.ic_book else R.drawable.ic_edit_note, 15, tint).apply {
                    (layoutParams as LayoutParams).marginEnd = palette.dp(5)
                })
                addView(TextView(context).apply {
                    setText(memoryPurposeLabel(evidence.purpose))
                    setTextColor(tint)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
            })

            addView(
                palette.passageText(evidence.excerpt, largerReading, maxLines = 4).apply {
                    if (isFirst) id = R.id.memory_result
                    setPadding(0, palette.dp(8), 0, palette.dp(10))
                },
                LayoutParams(MATCH_PARENT, WRAP_CONTENT),
            )
            addView(palette.hairline())

            val actions = LinearLayout(context).apply {
                orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
                gravity = if (palette.usesStackedLayout) Gravity.START else Gravity.CENTER_VERTICAL
                addView(
                    palette.textActionButton(context.getString(R.string.open_original), R.drawable.ic_description, palette.accent) {
                        onOpenSearchOriginal(evidence)
                    }.apply {
                        if (isFirst) id = R.id.open_original
                        isEnabled = !busy
                    }
                )
                addView(
                    palette.textActionButton(context.getString(R.string.prepare_memory), R.drawable.ic_bookmark_add, palette.ink) {
                        onAddEvidenceToPlan(evidence)
                    }.apply {
                        if (isFirst) id = R.id.prepare_memory
                        isEnabled = !busy
                    }
                )
                addView(
                    palette.textActionButton(context.getString(R.string.correct_memory), R.drawable.ic_edit, palette.muted, bold = false) {
                        onCorrectEvidence(evidence)
                    }.apply {
                        if (isFirst) id = R.id.correct_memory
                        isEnabled = !busy
                    }
                )
            }
            addView(actions, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
    }

    private fun renderLatestRecord() {
        latestCardHost.removeAllViews()
        val record = latestRecord
        if (record == null) {
            latestCardHost.addView(TextView(context).apply {
                setText(R.string.memory_empty_title)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setPadding(palette.dp(2), palette.dp(8), palette.dp(2), palette.dp(8))
            })
            return
        }

        val card = LinearLayout(context).apply {
            id = R.id.latest_open_original
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(62)
            setPadding(palette.dp(13), palette.dp(11), palette.dp(12), palette.dp(11))
            background = palette.roundedBg(palette.surface, 14f, palette.line, clickable = true)
            isEnabled = !busy
            isClickable = true
            isFocusable = true
            setOnClickListener { onOpenLatest(record) }
        }

        val leadingBox = FrameLayout(context).apply {
            background = palette.roundedBg(palette.paper, 10f, palette.line)
            clipToOutline = true
        }
        val iconTint = if (record.isSavedReading) palette.accent else palette.ink
        leadingBox.addView(
            palette.iconView(MemoedFormatting.originIconRes(record), 20, iconTint),
            FrameLayout.LayoutParams(palette.dp(20), palette.dp(20), Gravity.CENTER),
        )
        if (record.media != null && (record.kind == "photo" || record.kind == "video")) {
            val cached = FeedMediaCache.get(record.mediaVersionKey)
            if (cached != null) {
                setThumb(leadingBox, cached)
            } else {
                loadThumbnail(record) { bmp ->
                    if (bmp != null && latestRecord?.mediaVersionKey == record.mediaVersionKey) {
                        setThumb(leadingBox, bmp)
                    }
                }
            }
        }
        card.addView(leadingBox, LayoutParams(palette.dp(42), palette.dp(42)).apply { marginEnd = palette.dp(12) })

        val textCol = LinearLayout(context).apply {
            orientation = VERTICAL
            addView(TextView(context).apply {
                text = "${MemoedFormatting.originLabel(context, record)} · ${MemoedFormatting.shortDate(context, record.recordedAtMs)}"
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                maxLines = 1
                ellipsize = TextUtils.TruncateAt.END
            })
            addView(TextView(context).apply {
                text = record.preview?.trim()?.takeIf(String::isNotEmpty)
                    ?: context.getString(R.string.awaiting_analysis)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                setPadding(0, palette.dp(2), 0, 0)
            })
        }
        card.addView(textCol, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(8) })
        card.addView(palette.iconView(R.drawable.ic_chevron_right, 18, palette.muted))
        latestCardHost.addView(card, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    private fun setThumb(container: FrameLayout, bitmap: Bitmap) {
        container.removeAllViews()
        container.addView(
            ImageView(context).apply {
                scaleType = ImageView.ScaleType.CENTER_CROP
                setImageBitmap(bitmap)
            },
            FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT),
        )
    }

    private fun updateSearchModeUi() {
        val hasText = queryInput.text.toString().trim().isNotEmpty()
        val searchMode = isInSearchMode
        headingRow.visibility = if (searchMode) GONE else VISIBLE
        captureDeck.visibility = if (searchMode) GONE else VISIBLE
        clearQueryButton.visibility = if (queryInput.text.isNotEmpty() || submittedQuery != null) VISIBLE else GONE
        searchPill.background = palette.roundedBg(
            palette.surface,
            999f,
            if (searchFocused) palette.accent else palette.line,
            strokeDp = if (searchFocused) 1.5f else 1f,
        )
        val filtered = currentScope != ProtectedStore.LocalSourceScope.ALL
        searchSecondaryRow.visibility = if (searchMode || filtered) VISIBLE else GONE
        dismissSearchBtn.visibility = if (searchMode) VISIBLE else GONE
        actionButtonsRow.visibility = if (searchMode) VISIBLE else GONE
        searchSubmitBtn.isEnabled = hasText && !busy
        searchSubmitBtn.alpha = if (searchSubmitBtn.isEnabled) 1f else 0.42f
        askQuestionBtn.isEnabled = hasText && !busy && !voiceQuestionActive
        askQuestionBtn.alpha = if (askQuestionBtn.isEnabled) 1f else 0.42f
        latestDivider.visibility = if (searchMode) GONE else VISIBLE
        latestSection.visibility = if (searchMode) GONE else VISIBLE
    }

    private fun updateControls() {
        val canCapture = !busy && !mediaWriting && !voiceQuestionActive
        recordHero.isEnabled = audioRecording || canCapture
        recordHero.alpha = if (recordHero.isEnabled) 1f else 0.48f
        photoTile.isEnabled = canCapture && !audioRecording
        photoTile.alpha = if (photoTile.isEnabled) 1f else 0.48f
        noteTile.isEnabled = !busy && !audioRecording && !voiceQuestionActive
        noteTile.alpha = if (noteTile.isEnabled) 1f else 0.48f
        videoPill.isEnabled = canCapture && !audioRecording
        videoPill.alpha = if (videoPill.isEnabled) 1f else 0.48f
        libraryPill.isEnabled = canCapture && !audioRecording
        libraryPill.alpha = if (libraryPill.isEnabled) 1f else 0.48f
        readingPill.isEnabled = !busy && !audioRecording && !voiceQuestionActive
        readingPill.alpha = if (readingPill.isEnabled) 1f else 0.48f
        queryInput.isEnabled = !busy && !voiceQuestionActive
        voiceQuestionButton.isEnabled = voiceQuestionActive || (!busy && !mediaWriting && !audioRecording)
        voiceQuestionButton.alpha = if (voiceQuestionButton.isEnabled) 1f else 0.45f
        latestCardHost.findViewById<View>(R.id.latest_open_original)?.isEnabled = !busy
        applyBusyChildren(searchResultsContainer, busy)
        applyBusyChildren(savedQuestionContainer, busy)
        updateSearchModeUi()
    }

    private fun applyBusyChildren(view: View, busyNow: Boolean) {
        if (view.isClickable) view.isEnabled = !busyNow
        if (view is android.view.ViewGroup) {
            for (i in 0 until view.childCount) applyBusyChildren(view.getChildAt(i), busyNow)
        }
    }

    private fun extractArtifactText(raw: String): String? = runCatching {
        buildList {
            val artifact = JSONObject(raw)
            artifact.optJSONArray("transcripts")?.let { arr ->
                for (i in 0 until arr.length()) add(arr.getJSONObject(i).getString("text"))
            }
            artifact.optJSONObject("answer")?.optString("message")?.let(::add)
        }.filter(String::isNotBlank).joinToString("\n").ifBlank { null }
    }.getOrNull()
}
