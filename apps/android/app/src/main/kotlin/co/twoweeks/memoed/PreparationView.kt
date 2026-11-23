package co.twoweeks.memoed

import android.content.Context
import android.graphics.Typeface
import android.os.Build
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.ScrollView
import android.widget.TextView

/**
 * Approved Preparation tab (`준비`) + full-screen PlanDetailView backed strictly by ProtectedStore.
 * Preserves legacy `local_preparation` records alongside named `local_preparation_plan` groupings,
 * surfaces independent per-plan `needsReview` state when a linked source is corrected or removed,
 * and allows acknowledging individual corrected items without forcing updates on unrelated items/plans.
 */
internal class PreparationView(
    context: Context,
    private val onCreatePlan: () -> Unit = {},
    private val onOpenPlan: (AppServices.Plan) -> Unit = {},
    private val onOpenPreparationOriginal: (AppServices.Preparation) -> Unit = {},
    private val onAddPreparationToPlan: (AppServices.LatestRecord) -> Unit = {},
    private val onGoSearch: () -> Unit = {},
    private val onSettings: () -> Unit = {},
) : LinearLayout(context) {
    private val palette = MemoedPalette(context)
    var hasItems: Boolean? = null
        private set
    private var currentPlans: List<AppServices.Plan> = emptyList()
    private var currentPreparations: List<AppServices.Preparation> = emptyList()
    private var largerReading = false
    private var busy = false
    private val createButton: android.widget.FrameLayout

    private val scrollBody = LinearLayout(context).apply {
        id = R.id.preparation_list
        orientation = VERTICAL
        setPadding(palette.dp(20), palette.dp(6), palette.dp(20), palette.dp(36))
    }
    val scrollView = ScrollView(context).apply {
        id = R.id.preparation_scroll
        addView(scrollBody, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    init {
        orientation = VERTICAL
        setBackgroundColor(palette.paper)

        createButton = palette.iconButton(R.drawable.ic_add, palette.ink, context.getString(R.string.create_plan)) {
            onCreatePlan()
        }.apply { id = R.id.preparation_create_button }

        val topBar = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(56)
            setPadding(palette.dp(20), palette.dp(4), palette.dp(8), palette.dp(4))
            addView(palette.brandWordmark(), LayoutParams(0, WRAP_CONTENT, 1f))
            addView(createButton)
            addView(
                palette.iconButton(R.drawable.ic_more_vert, palette.ink, context.getString(R.string.settings)) {
                    onSettings()
                }
            )
        }
        addView(topBar, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addView(scrollView, LayoutParams(MATCH_PARENT, 0, 1f))
    }

    fun setBusy(value: Boolean) {
        busy = value
        createButton.isEnabled = !value
        createButton.alpha = if (value) 0.45f else 1f
        applyBusyToInteractiveChildren(scrollBody, value)
    }

    private fun applyBusyToInteractiveChildren(view: View, busyNow: Boolean) {
        if (view.isClickable) {
            view.isEnabled = !busyNow
            view.alpha = if (busyNow) 0.5f else 1f
        }
        if (view is android.view.ViewGroup) {
            for (i in 0 until view.childCount) applyBusyToInteractiveChildren(view.getChildAt(i), busyNow)
        }
    }

    fun setLargerReading(enabled: Boolean) {
        if (largerReading == enabled) return
        largerReading = enabled
        render()
    }

    fun showUnavailable() {
        scrollBody.removeAllViews()
        hasItems = null
        scrollBody.addView(TextView(context).apply {
            setText(R.string.preparation_unavailable)
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setPadding(0, palette.dp(20), 0, 0)
        })
    }

    fun show(items: List<AppServices.Preparation>) {
        showAll(currentPlans, items)
    }

    fun showAll(plans: List<AppServices.Plan>, items: List<AppServices.Preparation>) {
        currentPlans = plans
        currentPreparations = items
        hasItems = plans.isNotEmpty() || items.isNotEmpty()
        render()
    }

    private fun render() {
        scrollBody.removeAllViews()

        // Editorial header + live summary counts
        val totalReview = currentPlans.sumOf { it.needsReviewCount }
        val headerRow = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            gravity = if (palette.usesStackedLayout) Gravity.START else Gravity.BOTTOM
            addView(TextView(context).apply {
                setText(R.string.preparation_tab)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 32f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                letterSpacing = -0.02f
                if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
            }, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                if (!palette.usesStackedLayout) marginEnd = palette.dp(10)
            })

            if (currentPlans.isNotEmpty() || currentPreparations.isNotEmpty()) {
                val summary = LinearLayout(context).apply {
                    orientation = HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    val parts = mutableListOf<String>()
                    if (currentPlans.isNotEmpty()) parts.add(context.getString(R.string.count_plans, currentPlans.size))
                    if (currentPreparations.isNotEmpty()) parts.add(context.getString(R.string.count_items, currentPreparations.size))
                    addView(TextView(context).apply {
                        text = parts.joinToString(" · ")
                        setTextColor(palette.muted)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                    })
                    if (totalReview > 0) {
                        addView(TextView(context).apply {
                            text = " · ${context.getString(R.string.count_review, totalReview)}"
                            setTextColor(palette.cautionInk)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                        })
                    }
                }
                addView(summary, LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                    if (palette.usesStackedLayout) topMargin = palette.dp(4) else bottomMargin = palette.dp(4)
                })
            }
        }
        scrollBody.addView(headerRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        scrollBody.addView(TextView(context).apply {
            setText(R.string.preparation_subtitle)
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            setPadding(0, palette.dp(6), 0, palette.dp(18))
            palette.applyPhraseLineBreak(this)
        })

        if (currentPlans.isEmpty() && currentPreparations.isEmpty()) {
            renderEmptyState()
            applyBusyToInteractiveChildren(scrollBody, busy)
            return
        }

        // Attention callout banner if any plan needs review
        val attentionPlan = currentPlans.firstOrNull { it.needsReviewCount > 0 }
        if (attentionPlan != null) {
            scrollBody.addView(buildAttentionBanner(attentionPlan), LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                bottomMargin = palette.dp(18)
            })
        }

        // Named plans list
        if (currentPlans.isNotEmpty()) {
            scrollBody.addView(palette.hairline(thick = true))
            currentPlans.forEachIndexed { idx, plan ->
                if (idx > 0) scrollBody.addView(palette.hairline())
                scrollBody.addView(buildPlanRow(plan), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            }
        }

        // Legacy / loose prepared memories section
        if (currentPreparations.isNotEmpty()) {
            scrollBody.addView(palette.hairline(thick = true), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
                topMargin = if (currentPlans.isNotEmpty()) palette.dp(16) else 0
            })
            val looseHeader = LinearLayout(context).apply {
                orientation = HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(0, palette.dp(14), 0, palette.dp(6))
                addView(TextView(context).apply {
                    setText(R.string.prepared_memories_title)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
                }, LayoutParams(0, WRAP_CONTENT, 1f))
                addView(TextView(context).apply {
                    text = context.getString(R.string.count_items, currentPreparations.size)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                })
            }
            scrollBody.addView(looseHeader, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            currentPreparations.forEachIndexed { idx, item ->
                if (idx > 0) scrollBody.addView(palette.hairline())
                scrollBody.addView(buildLoosePreparationRow(item, isFirst = idx == 0), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            }
        }

        // Footer actions
        scrollBody.addView(palette.hairline(), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            topMargin = palette.dp(20)
            bottomMargin = palette.dp(14)
        })
        val footer = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.create_plan), R.drawable.ic_add, filled = false) {
                    onCreatePlan()
                },
                LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                    if (palette.usesStackedLayout) bottomMargin = palette.dp(8) else marginEnd = palette.dp(12)
                },
            )
            addView(
                palette.textActionButton(context.getString(R.string.search_button), R.drawable.ic_search, palette.accent) {
                    onGoSearch()
                }
            )
        }
        scrollBody.addView(footer, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        applyBusyToInteractiveChildren(scrollBody, busy)
    }

    private fun buildAttentionBanner(plan: AppServices.Plan): LinearLayout = LinearLayout(context).apply {
        id = R.id.preparation_attention_banner
        orientation = HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        background = palette.roundedBg(palette.cautionWash, 12f, palette.cautionInk, clickable = true)
        setPadding(palette.dp(14), palette.dp(12), palette.dp(12), palette.dp(12))
        isClickable = true
        isFocusable = true
        addView(palette.iconView(R.drawable.ic_warning, 20, palette.cautionInk).apply {
            (layoutParams as LayoutParams).marginEnd = palette.dp(10)
        })
        addView(LinearLayout(context).apply {
            orientation = VERTICAL
            addView(TextView(context).apply {
                setText(R.string.plan_review_again)
                setTextColor(palette.cautionInk)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
            addView(TextView(context).apply {
                text = context.getString(R.string.plan_attention_message, plan.title)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setPadding(0, palette.dp(2), 0, 0)
                palette.applyPhraseLineBreak(this)
            })
        }, LayoutParams(0, WRAP_CONTENT, 1f))
        addView(palette.iconView(R.drawable.ic_chevron_right, 18, palette.muted))
        setOnClickListener { onOpenPlan(plan) }
    }

    private fun buildPlanRow(plan: AppServices.Plan): LinearLayout = LinearLayout(context).apply {
        tag = plan.id
        orientation = VERTICAL
        isClickable = true
        isFocusable = true
        background = palette.roundedBg(0x00000000, 10f, clickable = true)
        setPadding(0, palette.dp(18), 0, palette.dp(18))
        setOnClickListener { onOpenPlan(plan) }

        val metaRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(context).apply {
                text = MemoedFormatting.shortDate(context, plan.createdAtMs)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            }, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(TextView(context).apply {
                setText(R.string.on_this_device_badge)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                background = palette.roundedBg(palette.surface, 999f, palette.line)
                setPadding(palette.dp(9), palette.dp(3), palette.dp(9), palette.dp(3))
            })
        }
        addView(metaRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(8) })

        val titleRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(context).apply {
                text = plan.title
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                letterSpacing = -0.02f
            }, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(palette.iconView(R.drawable.ic_chevron_right, 18, palette.muted))
        }
        addView(titleRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        if (plan.goal.isNotBlank()) {
            addView(
                palette.passageText(plan.goal, largerReading).apply {
                    setPadding(0, palette.dp(6), 0, 0)
                },
                LayoutParams(MATCH_PARENT, WRAP_CONTENT),
            )
        }

        val countRow = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, palette.dp(10), 0, 0)
            addView(TextView(context).apply {
                text = context.getString(R.string.count_items, plan.entries.size)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            })
            if (plan.needsReviewCount > 0) {
                addView(palette.iconView(R.drawable.ic_warning, 15, palette.cautionInk).apply {
                    (layoutParams as LayoutParams).marginStart = palette.dp(12)
                    (layoutParams as LayoutParams).marginEnd = palette.dp(4)
                })
                addView(TextView(context).apply {
                    text = context.getString(R.string.count_review, plan.needsReviewCount)
                    setTextColor(palette.cautionInk)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
            }
        }
        addView(countRow, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    private fun buildLoosePreparationRow(item: AppServices.Preparation, isFirst: Boolean): LinearLayout =
        LinearLayout(context).apply {
            orientation = VERTICAL
            setPadding(0, palette.dp(14), 0, palette.dp(14))

            val isRef = item.purpose == "reference"
            val tint = if (isRef) palette.accent else palette.ink
            addView(LinearLayout(context).apply {
                orientation = HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                addView(palette.iconView(if (isRef) R.drawable.ic_book else R.drawable.ic_edit_note, 14, tint).apply {
                    (layoutParams as LayoutParams).marginEnd = palette.dp(5)
                })
                addView(TextView(context).apply {
                    val rec = item.record
                    text = if (rec != null) {
                        "${MemoedFormatting.originLabel(context, rec)} · ${MemoedFormatting.shortDate(context, rec.recordedAtMs)}"
                    } else {
                        context.getString(memoryPurposeLabel(item.purpose))
                    }
                    setTextColor(tint)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
            })

            val displayText = item.excerpt.trim().ifEmpty {
                item.record?.let { MemoedFormatting.originLabel(context, it) } ?: context.getString(R.string.awaiting_analysis)
            }
            addView(
                palette.passageText(displayText, largerReading).apply {
                    if (isFirst) id = R.id.preparation_item
                    setPadding(0, palette.dp(8), 0, palette.dp(6))
                },
                LayoutParams(MATCH_PARENT, WRAP_CONTENT),
            )

            val actions = LinearLayout(context).apply {
                orientation = HORIZONTAL
                addView(
                    palette.textActionButton(context.getString(R.string.open_original), R.drawable.ic_description, palette.accent) {
                        onOpenPreparationOriginal(item)
                    }
                )
                item.record?.let { rec ->
                    addView(
                        palette.textActionButton(context.getString(R.string.add_to_plan), null, palette.muted, bold = false) {
                            onAddPreparationToPlan(rec)
                        }
                    )
                }
            }
            addView(actions, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }

    private fun renderEmptyState() {
        scrollBody.addView(palette.hairline(thick = true), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            bottomMargin = palette.dp(16)
        })
        scrollBody.addView(TextView(context).apply {
            setText(R.string.preparation_empty_title)
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        })
        scrollBody.addView(TextView(context).apply {
            setText(R.string.preparation_empty_subtitle)
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            setPadding(0, palette.dp(6), 0, palette.dp(16))
            palette.applyPhraseLineBreak(this)
        })
        val actions = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.create_plan), R.drawable.ic_add, filled = true) {
                    onCreatePlan()
                },
                LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                    if (palette.usesStackedLayout) bottomMargin = palette.dp(8) else marginEnd = palette.dp(10)
                },
            )
            addView(
                palette.textActionButton(context.getString(R.string.search_button), R.drawable.ic_search, palette.accent) {
                    onGoSearch()
                }
            )
        }
        scrollBody.addView(actions, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }
}

/** Full-screen Named Plan Detail View with Edit Plan, Add Memories, Independent Per-Item Review & Renewal. */
internal class PlanDetailView(
    context: Context,
    private val palette: MemoedPalette,
    private val onBack: () -> Unit,
    private val onAddMemories: (AppServices.Plan) -> Unit,
    private val onEditPlan: (AppServices.Plan) -> Unit,
    private val onDeletePlan: (AppServices.Plan) -> Unit,
    private val onOpenRecord: (AppServices.LatestRecord) -> Unit,
    private val onRemoveRecord: (AppServices.Plan, AppServices.LatestRecord) -> Unit,
    private val onAcknowledgeRecord: (AppServices.Plan, AppServices.LatestRecord) -> Unit,
    private val onPruneMissing: (AppServices.Plan) -> Unit,
) : LinearLayout(context) {
    private val topTitle = TextView(context).apply {
        setTextColor(palette.ink)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        maxLines = 1
        ellipsize = android.text.TextUtils.TruncateAt.END
        if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }
    private val body = LinearLayout(context).apply {
        orientation = VERTICAL
        setPadding(palette.dp(20), palette.dp(12), palette.dp(20), palette.dp(36))
    }
    private val scrollView = ScrollView(context).apply {
        addView(body, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }
    private var activePlan: AppServices.Plan? = null
    private var largerReading = false
    private var busy = false
    private val addBtn: android.widget.FrameLayout
    private val menuBtn: android.widget.FrameLayout

    init {
        orientation = VERTICAL
        setBackgroundColor(palette.paper)
        visibility = GONE
        isClickable = true

        addBtn = palette.iconButton(R.drawable.ic_add, palette.ink, context.getString(R.string.plan_add_memories)) {
            activePlan?.let(onAddMemories)
        }
        menuBtn = palette.iconButton(R.drawable.ic_more_vert, palette.ink, context.getString(R.string.options)) {}
        menuBtn.setOnClickListener {
            val plan = activePlan ?: return@setOnClickListener
            val popup = PopupMenu(context, menuBtn)
            popup.menu.add(0, 1, 0, context.getString(R.string.edit_plan))
            popup.menu.add(0, 2, 1, context.getString(R.string.delete_plan))
            popup.setOnMenuItemClickListener { item ->
                when (item.itemId) {
                    1 -> { onEditPlan(plan); true }
                    2 -> { onDeletePlan(plan); true }
                    else -> false
                }
            }
            popup.show()
        }

        val topBar = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(56)
            setPadding(palette.dp(6), palette.dp(4), palette.dp(8), palette.dp(4))
            addView(palette.iconButton(R.drawable.ic_arrow_back, palette.ink, context.getString(R.string.back)) { onBack() })
            addView(topTitle, LayoutParams(0, WRAP_CONTENT, 1f).apply { marginStart = palette.dp(6) })
            addView(addBtn)
            addView(menuBtn)
        }
        addView(topBar, LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        addView(scrollView, LayoutParams(MATCH_PARENT, 0, 1f))
    }

    val currentPlanId: String? get() = activePlan?.id

    fun setBusy(value: Boolean) {
        busy = value
        addBtn.isEnabled = !value
        addBtn.alpha = if (value) 0.45f else 1f
        menuBtn.isEnabled = !value
        menuBtn.alpha = if (value) 0.45f else 1f
        applyBusy(body, value)
    }

    private fun applyBusy(view: View, busyNow: Boolean) {
        if (view.isClickable) {
            view.isEnabled = !busyNow
            view.alpha = if (busyNow) 0.5f else 1f
        }
        if (view is android.view.ViewGroup) {
            for (i in 0 until view.childCount) applyBusy(view.getChildAt(i), busyNow)
        }
    }

    fun setLargerReading(enabled: Boolean) {
        if (largerReading == enabled) return
        largerReading = enabled
        activePlan?.let { show(it) }
    }

    fun show(plan: AppServices.Plan) {
        activePlan = plan
        topTitle.text = plan.title
        body.removeAllViews()

        // Metadata line
        body.addView(LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            addView(TextView(context).apply {
                text = MemoedFormatting.shortDate(context, plan.createdAtMs)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            }, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(TextView(context).apply {
                setText(R.string.on_this_device_badge)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            })
        }, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(8) })

        // Plan title & goal
        body.addView(TextView(context).apply {
            text = plan.title
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 28f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            letterSpacing = -0.02f
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        })

        if (plan.goal.isNotBlank()) {
            body.addView(
                palette.passageText(plan.goal, largerReading).apply {
                    setPadding(0, palette.dp(8), 0, 0)
                },
                LayoutParams(MATCH_PARENT, WRAP_CONTENT),
            )
        }

        // Status counts
        body.addView(LinearLayout(context).apply {
            orientation = HORIZONTAL
            setPadding(0, palette.dp(10), 0, 0)
            addView(TextView(context).apply {
                text = context.getString(R.string.count_items, plan.entries.size)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            })
            if (plan.needsReviewCount > 0) {
                addView(TextView(context).apply {
                    text = " · ${context.getString(R.string.count_review, plan.needsReviewCount)}"
                    setTextColor(palette.cautionInk)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
            }
        })

        // Review banner if needed
        if (plan.needsReviewCount > 0) {
            val banner = LinearLayout(context).apply {
                orientation = VERTICAL
                background = palette.roundedBg(palette.cautionWash, 12f, palette.cautionInk)
                setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
                addView(TextView(context).apply {
                    setText(R.string.plan_detail_review_banner)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                    palette.applyPhraseLineBreak(this)
                })
                if (plan.missingCount > 0) {
                    addView(TextView(context).apply {
                        text = context.getString(R.string.plan_missing_notice, plan.missingCount)
                        setTextColor(palette.cautionInk)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                        setPadding(0, palette.dp(6), 0, 0)
                    })
                    addView(
                        palette.textActionButton(context.getString(R.string.plan_prune_missing), tint = palette.cautionInk) {
                            onPruneMissing(plan)
                        },
                        LayoutParams(WRAP_CONTENT, WRAP_CONTENT),
                    )
                }
            }
            body.addView(banner, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(14) })
        }

        // Action bar: Add memories + Edit details
        val actions = LinearLayout(context).apply {
            orientation = if (palette.usesStackedLayout) VERTICAL else HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.plan_add_memories), R.drawable.ic_add, filled = true) {
                    onAddMemories(plan)
                }.apply { id = R.id.plan_detail_add },
                LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply {
                    if (palette.usesStackedLayout) bottomMargin = palette.dp(8) else marginEnd = palette.dp(10)
                },
            )
            addView(
                palette.pillButton(context.getString(R.string.edit_plan), R.drawable.ic_edit, filled = false) {
                    onEditPlan(plan)
                }.apply { id = R.id.plan_detail_edit },
                LayoutParams(WRAP_CONTENT, WRAP_CONTENT),
            )
        }
        body.addView(actions, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(16) })

        body.addView(palette.hairline(thick = true), LayoutParams(MATCH_PARENT, palette.dp(1)).apply {
            topMargin = palette.dp(20)
            bottomMargin = palette.dp(14)
        })

        val personal = plan.entries.filterNot { it.record.isSavedReading }
        val readings = plan.entries.filter { it.record.isSavedReading }

        if (plan.entries.isEmpty()) {
            body.addView(TextView(context).apply {
                setText(R.string.plan_empty_memories)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
                setPadding(0, palette.dp(8), 0, palette.dp(8))
            })
        } else {
            if (personal.isNotEmpty()) {
                renderSection(context.getString(R.string.scope_mine), personal, plan)
            }
            if (readings.isNotEmpty()) {
                renderSection(context.getString(R.string.scope_saved), readings, plan, topGap = if (personal.isNotEmpty()) 22 else 0)
            }
        }

        body.addView(TextView(context).apply {
            setText(R.string.preparation_plan_footer)
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setPadding(0, palette.dp(24), 0, 0)
            palette.applyPhraseLineBreak(this)
        })
        applyBusy(body, busy)
        visibility = VISIBLE
    }

    private fun renderSection(title: String, entries: List<AppServices.PlanEntry>, plan: AppServices.Plan, topGap: Int = 0) {
        body.addView(LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(0, palette.dp(topGap), 0, palette.dp(6))
            addView(TextView(context).apply {
                text = title
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
            }, LayoutParams(0, WRAP_CONTENT, 1f))
            addView(TextView(context).apply {
                text = context.getString(R.string.count_items, entries.size)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            })
        })

        entries.forEachIndexed { idx, entry ->
            if (idx > 0) body.addView(palette.hairline())
            body.addView(buildEntryRow(entry, plan), LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
    }

    private fun buildEntryRow(entry: AppServices.PlanEntry, plan: AppServices.Plan): LinearLayout {
        val record = entry.record
        val originTint = if (record.isSavedReading) palette.accent else palette.ink
        return LinearLayout(context).apply {
            tag = record.id
            orientation = VERTICAL
            setPadding(0, palette.dp(14), 0, palette.dp(14))

            val header = LinearLayout(context).apply {
                orientation = HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                addView(palette.iconView(MemoedFormatting.originIconRes(record), 15, originTint).apply {
                    (layoutParams as LayoutParams).marginEnd = palette.dp(5)
                })
                addView(TextView(context).apply {
                    text = "${MemoedFormatting.originLabel(context, record)} · ${MemoedFormatting.shortDate(context, record.recordedAtMs)}"
                    setTextColor(originTint)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                }, LayoutParams(0, WRAP_CONTENT, 1f))
                if (entry.needsReview) {
                    addView(TextView(context).apply {
                        setText(R.string.plan_needs_review)
                        setTextColor(palette.cautionInk)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                        background = palette.roundedBg(palette.cautionWash, 999f, palette.cautionInk)
                        setPadding(palette.dp(10), palette.dp(4), palette.dp(10), palette.dp(4))
                    })
                }
            }
            addView(header, LayoutParams(MATCH_PARENT, WRAP_CONTENT))

            // Original text stays untouched
            val originalText = record.originalBody
            if (!originalText.isNullOrBlank()) {
                addView(
                    palette.passageText(originalText, largerReading).apply {
                        setPadding(0, palette.dp(8), 0, 0)
                    },
                    LayoutParams(MATCH_PARENT, WRAP_CONTENT),
                )
            } else {
                addView(TextView(context).apply {
                    text = MemoedFormatting.originLabel(context, record)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    setPadding(0, palette.dp(8), 0, 0)
                })
                addView(TextView(context).apply {
                    setText(R.string.awaiting_analysis)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                })
            }

            // Separate user correction card (distinct from untouched original!)
            if (!record.correctionBody.isNullOrBlank()) {
                val corrBg = if (entry.needsReview) palette.cautionWash else palette.accentWash
                val corrStroke = if (entry.needsReview) palette.cautionInk else palette.accent
                val corrCard = LinearLayout(context).apply {
                    orientation = VERTICAL
                    background = palette.roundedBg(corrBg, 12f, corrStroke)
                    setPadding(palette.dp(12), palette.dp(10), palette.dp(12), palette.dp(10))
                    addView(TextView(context).apply {
                        setText(if (entry.needsReview) R.string.correction_badge_pending else R.string.correction_badge_applied)
                        setTextColor(corrStroke)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                    })
                    addView(TextView(context).apply {
                        text = record.correctionBody
                        setTextColor(palette.ink)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                        setPadding(0, palette.dp(4), 0, 0)
                        palette.applyPhraseLineBreak(this)
                    })
                }
                addView(corrCard, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(10) })
            }

            // Per-item Review & Update button ONLY when this item needs review
            if (entry.needsReview) {
                addView(
                    palette.pillButton(
                        label = context.getString(R.string.plan_acknowledge_update),
                        iconRes = R.drawable.ic_check,
                        filled = true,
                    ) { onAcknowledgeRecord(plan, record) },
                    LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { topMargin = palette.dp(10) },
                )
            }

            // View original + Remove from plan
            val rowActions = LinearLayout(context).apply {
                orientation = HORIZONTAL
                addView(
                    palette.textActionButton(context.getString(R.string.open_original), R.drawable.ic_description, palette.accent) {
                        onOpenRecord(record)
                    }
                )
                addView(
                    palette.textActionButton(context.getString(R.string.plan_remove_memory), null, palette.muted, bold = false) {
                        onRemoveRecord(plan, record)
                    }
                )
            }
            addView(rowActions, LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(4) })
        }
    }

    fun close() {
        activePlan = null
        body.removeAllViews()
        visibility = GONE
    }
}
