package co.twoweeks.memoed

import android.app.AlertDialog
import android.app.Dialog
import android.content.Context
import android.graphics.Typeface
import android.text.InputType
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Switch
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore

internal object MemoedSheets {
    fun showNoteComposer(
        context: Context,
        palette: MemoedPalette,
        isReading: Boolean,
        initialText: String = "",
        onTextChanged: (String) -> Unit = {},
        onSave: (String) -> Unit,
        onCancel: () -> Unit = {},
    ): Dialog {
        val title = context.getString(if (isReading) R.string.save_reading_title else R.string.write_note_title)
        var saved = false
        lateinit var input: EditText
        return MemoedSheetDialog.show(
            context = context,
            palette = palette,
            title = title,
            onDismiss = { if (!saved) onCancel() },
        ) { body, dialog ->
            input = EditText(context).apply {
                id = R.id.note_input
                setHint(if (isReading) R.string.reading_hint else R.string.note_hint)
                setHintTextColor(palette.muted)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
                typeface = palette.passageTypeface()
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
                minLines = 4
                maxLines = 9
                gravity = Gravity.TOP or Gravity.START
                isSaveEnabled = false
                background = palette.roundedBg(palette.surface, 12f, palette.line)
                setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
                setText(initialText)
                setSelection(initialText.length)
                addTextChangedListener(object : android.text.TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
                    override fun afterTextChanged(s: android.text.Editable?) {
                        onTextChanged(s?.toString().orEmpty())
                    }
                })
            }
            body.addView(input, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

            val btnRow = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                addView(
                    palette.pillButton(context.getString(R.string.cancel), filled = false) {
                        dialog.dismiss()
                    },
                    LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) },
                )
                addView(
                    palette.pillButton(context.getString(R.string.save), filled = true) {
                        val text = input.text.toString()
                        if (AppServices.validNote(text)) {
                            saved = true
                            dialog.dismiss()
                            onSave(text)
                        } else {
                            input.error = context.getString(R.string.note_save_failed)
                        }
                    }.apply { id = R.id.save_note },
                    LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f),
                )
            }
            body.addView(btnRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                topMargin = palette.dp(14)
            })
            input.requestFocus()
        }
    }

    fun showSearchScope(
        context: Context,
        palette: MemoedPalette,
        current: ProtectedStore.LocalSourceScope,
        onSelect: (ProtectedStore.LocalSourceScope) -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.search_scope_title),
    ) { body, dialog ->
        val card = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = palette.roundedBg(palette.surface, 14f, palette.line)
        }
        ProtectedStore.LocalSourceScope.entries.forEachIndexed { idx, scope ->
            if (idx > 0) card.addView(palette.hairline())
            val selected = scope == current
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = palette.dp(52)
                setPadding(palette.dp(16), palette.dp(10), palette.dp(16), palette.dp(10))
                background = palette.roundedBg(0x00000000, 12f, clickable = true)
                isClickable = true
                isFocusable = true
                addView(TextView(context).apply {
                    text = MemoedFormatting.scopeLabel(context, scope)
                    setTextColor(if (selected) palette.accent else palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
                    setTypeface(Typeface.SANS_SERIF, if (selected) Typeface.BOLD else Typeface.NORMAL)
                }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                if (selected) {
                    addView(palette.iconView(R.drawable.ic_check, 20, palette.accent))
                }
                setOnClickListener {
                    dialog.dismiss()
                    onSelect(scope)
                }
            }
            card.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        body.addView(card, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    fun showCreatePlan(
        context: Context,
        palette: MemoedPalette,
        initialRecords: List<AppServices.LatestRecord>,
        initialCursor: ProtectedStore.LocalSourceCursor? = null,
        preselectedRecords: List<AppServices.LatestRecord> = emptyList(),
        loadMore: ((ProtectedStore.LocalSourceCursor, (AppServices.FeedPage?) -> Unit) -> Unit)? = null,
        onCreate: (title: String, goal: String, selected: List<AppServices.LatestRecord>) -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.create_plan),
    ) { body, dialog ->
        val titleInput = styledInput(context, palette, context.getString(R.string.plan_title_hint), singleLine = true).apply {
            id = R.id.plan_edit_title
        }
        val goalInput = styledInput(context, palette, context.getString(R.string.plan_goal_hint), singleLine = false).apply {
            id = R.id.plan_edit_goal
            minLines = 2
            maxLines = 4
        }
        body.addView(titleInput, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        body.addView(goalInput, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(10)
        })

        val orderedRecords = LinkedHashMap<String, AppServices.LatestRecord>()
        preselectedRecords.forEach { orderedRecords[it.id] = it }
        initialRecords.forEach { orderedRecords.putIfAbsent(it.id, it) }
        val selectedIds = preselectedRecords.mapTo(mutableSetOf()) { it.id }
        var nextCursor = initialCursor

        if (orderedRecords.isNotEmpty() || nextCursor != null) {
            body.addView(TextView(context).apply {
                setText(R.string.plan_add_memories)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                setPadding(0, palette.dp(14), 0, palette.dp(6))
            })
            val listBox = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                background = palette.roundedBg(palette.surface, 12f, palette.line)
            }
            fun appendRows(items: List<AppServices.LatestRecord>) {
                items.forEach { rec ->
                    if (listBox.childCount > 0) listBox.addView(palette.hairline())
                    listBox.addView(recordCheckboxRow(context, palette, rec, rec.id in selectedIds) { checked ->
                        if (checked) selectedIds.add(rec.id) else selectedIds.remove(rec.id)
                    })
                }
            }
            appendRows(orderedRecords.values.toList())
            body.addView(listBox, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

            if (loadMore != null) {
                lateinit var moreBtn: LinearLayout
                moreBtn = palette.pillButton(context.getString(R.string.memory_feed_older), filled = false) {
                    val cursor = nextCursor ?: return@pillButton
                    moreBtn.isEnabled = false
                    loadMore(cursor) { page ->
                        moreBtn.isEnabled = true
                        if (page == null) return@loadMore
                        val added = page.records.filter { orderedRecords.putIfAbsent(it.id, it) == null }
                        appendRows(added)
                        nextCursor = page.next
                        moreBtn.visibility = if (nextCursor != null) android.view.View.VISIBLE else android.view.View.GONE
                    }
                }.apply {
                    visibility = if (nextCursor != null) android.view.View.VISIBLE else android.view.View.GONE
                }
                body.addView(moreBtn, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                    topMargin = palette.dp(10)
                })
            }
        }

        val btnRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.cancel), filled = false) {
                    dialog.dismiss()
                }.apply { id = R.id.plan_edit_cancel },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) },
            )
            addView(
                palette.pillButton(context.getString(R.string.save), filled = true) {
                    val title = titleInput.text.toString().trim()
                    if (title.isEmpty()) {
                        titleInput.error = context.getString(R.string.plan_title_hint)
                        return@pillButton
                    }
                    val chosen = orderedRecords.values.filter { it.id in selectedIds }
                    dialog.dismiss()
                    onCreate(title, goalInput.text.toString().trim(), chosen)
                }.apply { id = R.id.plan_edit_save },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f),
            )
        }
        body.addView(btnRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(16)
        })
        titleInput.requestFocus()
    }

    fun showEditPlan(
        context: Context,
        palette: MemoedPalette,
        plan: AppServices.Plan,
        onSave: (title: String, goal: String) -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.edit_plan),
    ) { body, dialog ->
        val titleInput = styledInput(context, palette, context.getString(R.string.plan_title_hint), singleLine = true).apply {
            id = R.id.plan_edit_title
            setText(plan.title)
            setSelection(plan.title.length)
        }
        val goalInput = styledInput(context, palette, context.getString(R.string.plan_goal_hint), singleLine = false).apply {
            id = R.id.plan_edit_goal
            minLines = 2
            maxLines = 4
            setText(plan.goal)
            setSelection(plan.goal.length)
        }
        body.addView(titleInput, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        body.addView(goalInput, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(10)
        })

        val btnRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.cancel), filled = false) {
                    dialog.dismiss()
                }.apply { id = R.id.plan_edit_cancel },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) },
            )
            addView(
                palette.pillButton(context.getString(R.string.save), filled = true) {
                    val title = titleInput.text.toString().trim()
                    if (title.isEmpty()) {
                        titleInput.error = context.getString(R.string.plan_title_hint)
                        return@pillButton
                    }
                    dialog.dismiss()
                    onSave(title, goalInput.text.toString().trim())
                }.apply { id = R.id.plan_edit_save },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f),
            )
        }
        body.addView(btnRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(16)
        })
    }

    fun showAddMemoriesToPlan(
        context: Context,
        palette: MemoedPalette,
        plan: AppServices.Plan,
        initialRecords: List<AppServices.LatestRecord>,
        initialCursor: ProtectedStore.LocalSourceCursor? = null,
        loadMore: ((ProtectedStore.LocalSourceCursor, (AppServices.FeedPage?) -> Unit) -> Unit)? = null,
        onAdd: (List<AppServices.LatestRecord>) -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.plan_add_memories),
    ) { body, dialog ->
        val existingIds = plan.records.mapTo(mutableSetOf()) { it.id }
        val loadedCandidates = LinkedHashMap<String, AppServices.LatestRecord>()
        initialRecords.filterNot { it.id in existingIds }.forEach { loadedCandidates[it.id] = it }
        val selectedIds = mutableSetOf<String>()
        var nextCursor = initialCursor

        val emptyNotice = TextView(context).apply {
            setText(R.string.memory_empty_title)
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            setPadding(0, palette.dp(12), 0, palette.dp(12))
            visibility = if (loadedCandidates.isEmpty() && nextCursor == null) android.view.View.VISIBLE else android.view.View.GONE
        }
        body.addView(emptyNotice)

        val listBox = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = palette.roundedBg(palette.surface, 12f, palette.line)
            visibility = if (loadedCandidates.isEmpty()) android.view.View.GONE else android.view.View.VISIBLE
        }
        fun appendRows(items: List<AppServices.LatestRecord>) {
            items.forEach { rec ->
                if (listBox.childCount > 0) listBox.addView(palette.hairline())
                listBox.addView(recordCheckboxRow(context, palette, rec, false) { checked ->
                    if (checked) selectedIds.add(rec.id) else selectedIds.remove(rec.id)
                })
            }
            if (loadedCandidates.isNotEmpty()) {
                listBox.visibility = android.view.View.VISIBLE
                emptyNotice.visibility = android.view.View.GONE
            }
        }
        appendRows(loadedCandidates.values.toList())
        body.addView(listBox, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        if (loadMore != null) {
            lateinit var moreBtn: LinearLayout
            moreBtn = palette.pillButton(context.getString(R.string.memory_feed_older), filled = false) {
                val cursor = nextCursor ?: return@pillButton
                moreBtn.isEnabled = false
                loadMore(cursor) { page ->
                    moreBtn.isEnabled = true
                    if (page == null) return@loadMore
                    val added = page.records.filterNot { it.id in existingIds }
                        .filter { loadedCandidates.putIfAbsent(it.id, it) == null }
                    appendRows(added)
                    nextCursor = page.next
                    moreBtn.visibility = if (nextCursor != null) android.view.View.VISIBLE else android.view.View.GONE
                    if (loadedCandidates.isEmpty() && nextCursor == null) emptyNotice.visibility = android.view.View.VISIBLE
                }
            }.apply {
                visibility = if (nextCursor != null) android.view.View.VISIBLE else android.view.View.GONE
            }
            body.addView(moreBtn, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                topMargin = palette.dp(10)
            })
        }

        val btnRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.cancel), filled = false) { dialog.dismiss() },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) },
            )
            addView(
                palette.pillButton(context.getString(R.string.save), filled = true) {
                    val chosen = loadedCandidates.values.filter { it.id in selectedIds }
                    dialog.dismiss()
                    if (chosen.isNotEmpty()) onAdd(chosen)
                },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f),
            )
        }
        body.addView(btnRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(16)
        })
    }

    fun showAddRecordToPlan(
        context: Context,
        palette: MemoedPalette,
        record: AppServices.LatestRecord,
        plans: List<AppServices.Plan>,
        onTogglePlan: (plan: AppServices.Plan, currentlyInPlan: Boolean) -> Unit,
        onAddToLoosePrepared: () -> Unit,
        onCreateNewPlanWithRecord: () -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.add_to_plan),
        trailingLabel = context.getString(R.string.done),
        onTrailing = { it.dismiss() },
    ) { body, dialog ->
        val summary = record.preview?.trim()?.takeIf(String::isNotEmpty) ?: MemoedFormatting.originLabel(context, record)
        body.addView(TextView(context).apply {
            text = summary
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, 0, 0, palette.dp(12))
        })

        if (plans.isNotEmpty()) {
            val box = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                background = palette.roundedBg(palette.surface, 14f, palette.line)
            }
            plans.forEachIndexed { idx, plan ->
                if (idx > 0) box.addView(palette.hairline())
                val inPlan = plan.records.any { it.id == record.id }
                val row = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    minimumHeight = palette.dp(54)
                    setPadding(palette.dp(16), palette.dp(10), palette.dp(16), palette.dp(10))
                    background = palette.roundedBg(0x00000000, 12f, clickable = true)
                    isClickable = true
                    isFocusable = true
                    addView(LinearLayout(context).apply {
                        orientation = LinearLayout.VERTICAL
                        addView(TextView(context).apply {
                            text = plan.title
                            setTextColor(palette.ink)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
                            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                        })
                        addView(TextView(context).apply {
                            text = context.getString(R.string.count_items, plan.entries.size)
                            setTextColor(palette.muted)
                            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                        })
                    }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                    addView(
                        palette.iconView(
                            if (inPlan) R.drawable.ic_check else R.drawable.ic_add,
                            20,
                            if (inPlan) palette.accent else palette.muted,
                        )
                    )
                    setOnClickListener {
                        dialog.dismiss()
                        onTogglePlan(plan, inPlan)
                    }
                }
                box.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            }
            body.addView(box, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }

        body.addView(
            palette.pillButton(context.getString(R.string.add_to_loose_prepared), R.drawable.ic_bookmark_outline, filled = false) {
                dialog.dismiss()
                onAddToLoosePrepared()
            },
            LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(12) },
        )
        body.addView(
            palette.pillButton(context.getString(R.string.create_plan), R.drawable.ic_add, filled = true) {
                dialog.dismiss()
                onCreateNewPlanWithRecord()
            },
            LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = palette.dp(8) },
        )
    }

    fun showCorrection(
        context: Context,
        palette: MemoedPalette,
        originalExcerpt: String,
        existingCorrection: String? = null,
        onSave: (String) -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.correct_memory_title),
    ) { body, dialog ->
        body.addView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = palette.roundedBg(palette.surface, 12f, palette.line)
            setPadding(palette.dp(12), palette.dp(10), palette.dp(12), palette.dp(10))
            addView(TextView(context).apply {
                setText(R.string.original_title)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
            addView(TextView(context).apply {
                text = originalExcerpt
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                maxLines = 4
                ellipsize = TextUtils.TruncateAt.END
                setPadding(0, palette.dp(4), 0, 0)
            })
        }, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { bottomMargin = palette.dp(12) })

        val input = styledInput(context, palette, context.getString(R.string.correction_hint), singleLine = false).apply {
            id = R.id.correction_input
            minLines = 3
            maxLines = 6
            if (!existingCorrection.isNullOrBlank()) {
                setText(existingCorrection)
                setSelection(existingCorrection.length)
            }
        }
        body.addView(input, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        val btnRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(
                palette.pillButton(context.getString(R.string.cancel), filled = false) { dialog.dismiss() },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) },
            )
            addView(
                palette.pillButton(context.getString(R.string.save_correction), filled = true) {
                    val value = input.text.toString()
                    if (!AppServices.validNote(value)) {
                        input.error = context.getString(R.string.correction_failed)
                        return@pillButton
                    }
                    dialog.dismiss()
                    onSave(value)
                }.apply { id = R.id.save_correction },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f),
            )
        }
        body.addView(btnRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            topMargin = palette.dp(14)
        })
        input.requestFocus()
    }

    fun showSettings(
        context: Context,
        palette: MemoedPalette,
        largerReading: Boolean,
        purposes: ProtectedStore.PurposeConsent?,
        automaticMediaAllowed: Boolean,
        onToggleLargerReading: (Boolean) -> Unit,
        onUpdatePurpose: (purpose: String, allowed: Boolean) -> Unit,
        onOpenAppSettings: () -> Unit,
    ): Dialog = MemoedSheetDialog.show(
        context = context,
        palette = palette,
        title = context.getString(R.string.settings),
        trailingLabel = context.getString(R.string.done),
        onTrailing = { it.dismiss() },
    ) { body, dialog ->
        // Reading section
        body.addView(sectionLabel(context, palette, context.getString(R.string.settings_section_reading)))
        val readingCard = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = palette.roundedBg(palette.surface, 14f, palette.line)
            setPadding(palette.dp(16), palette.dp(14), palette.dp(16), palette.dp(14))
            addView(LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                addView(TextView(context).apply {
                    setText(R.string.settings_larger_text)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
                addView(TextView(context).apply {
                    setText(R.string.settings_larger_text_desc)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    setPadding(0, palette.dp(2), 0, 0)
                    palette.applyPhraseLineBreak(this)
                })
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { marginEnd = palette.dp(10) })
            addView(Switch(context).apply {
                id = R.id.settings_large_text
                isChecked = largerReading
                setOnCheckedChangeListener { _, checked -> onToggleLargerReading(checked) }
            })
        }
        body.addView(readingCard, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        // Storage & Data permissions section
        body.addView(sectionLabel(context, palette, context.getString(R.string.settings_section_privacy), topGap = 16))
        val privacyCard = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = palette.roundedBg(palette.surface, 14f, palette.line)
        }
        privacyCard.addView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(palette.dp(16), palette.dp(14), palette.dp(16), palette.dp(14))
            addView(TextView(context).apply {
                setText(R.string.settings_storage_title)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            })
            addView(TextView(context).apply {
                setText(R.string.settings_storage_desc)
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                setPadding(0, palette.dp(3), 0, 0)
                palette.applyPhraseLineBreak(this)
            })
        })

        if (purposes != null) {
            privacyCard.addView(palette.hairline())
            val purposeRow = LinearLayout(context).apply {
                id = R.id.question_purposes
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                minimumHeight = palette.dp(52)
                setPadding(palette.dp(16), palette.dp(10), palette.dp(16), palette.dp(10))
                background = palette.roundedBg(0x00000000, 12f, clickable = true)
                isClickable = true
                isFocusable = true
                addView(TextView(context).apply {
                    setText(R.string.question_purposes)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
                addView(palette.iconView(R.drawable.ic_chevron_right, 18, palette.muted))
                setOnClickListener {
                    dialog.dismiss()
                    showPurposeConsentDialog(context, purposes, automaticMediaAllowed, onUpdatePurpose)
                }
            }
            privacyCard.addView(purposeRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }

        privacyCard.addView(palette.hairline())
        val appSettingsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(52)
            setPadding(palette.dp(16), palette.dp(10), palette.dp(16), palette.dp(10))
            background = palette.roundedBg(0x00000000, 12f, clickable = true)
            isClickable = true
            isFocusable = true
            addView(TextView(context).apply {
                setText(R.string.settings_permissions_title)
                setTextColor(palette.accent)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            }, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(palette.iconView(R.drawable.ic_chevron_right, 18, palette.muted))
            setOnClickListener {
                dialog.dismiss()
                onOpenAppSettings()
            }
        }
        privacyCard.addView(appSettingsRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        privacyCard.addView(palette.hairline())

        val licenseRow = LinearLayout(context).apply {
            id = R.id.settings_licenses_row
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(54)
            setPadding(palette.dp(14), palette.dp(10), palette.dp(14), palette.dp(10))
            background = palette.roundedBg(0x00000000, 12f, clickable = true)
            isClickable = true
            isFocusable = true
            val col = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                addView(TextView(context).apply {
                    setText(R.string.settings_licenses_title)
                    setTextColor(palette.ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
                    setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                })
                addView(TextView(context).apply {
                    setText(R.string.settings_licenses_subtitle)
                    setTextColor(palette.muted)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                    setPadding(0, palette.dp(2), 0, 0)
                })
            }
            addView(col, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(palette.iconView(R.drawable.ic_chevron_right, 18, palette.muted))
            setOnClickListener {
                showLicenseNotices(context)
            }
        }
        privacyCard.addView(licenseRow, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        body.addView(privacyCard, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }

    private fun showLicenseNotices(context: Context) {
        val notices = listOf(
            "Nanum Myeongjo Regular" to "OFL.txt",
            "Google Material Icons" to "Material-Icons-LICENSE.txt",
        ).joinToString("\n\n") { (name, file) ->
            val license = context.assets.open("licenses/$file").bufferedReader().use { it.readText() }
            "$name\n\n${license.trim()}"
        }
        AlertDialog.Builder(context)
            .setTitle(R.string.settings_licenses_title)
            .setMessage(notices)
            .setPositiveButton(android.R.string.ok, null)
            .show()
    }

    fun showPurposeConsentDialog(
        context: Context,
        current: ProtectedStore.PurposeConsent,
        automaticMediaAllowed: Boolean,
        onUpdatePurpose: (String, Boolean) -> Unit,
    ) {
        val items = listOf(
            Triple("sync", R.string.purpose_sync, R.string.purpose_sync_reason),
            Triple("cloudAi", R.string.purpose_ai, R.string.purpose_ai_reason),
            Triple("share", R.string.purpose_share, R.string.purpose_share_reason),
            Triple("automaticMedia", R.string.auto_media_title, R.string.auto_media_settings_scope),
        )
        val enabled = listOf(current.sync, current.cloudAi, current.share, automaticMediaAllowed)
        val labels = items.mapIndexed { index, (_, title, _) ->
            context.getString(
                R.string.purpose_state,
                context.getString(title),
                context.getString(if (enabled[index]) R.string.purpose_allowed else R.string.purpose_not_allowed),
            )
        }
        AlertDialog.Builder(context)
            .setTitle(R.string.question_purposes)
            .setItems(labels.toTypedArray()) { _, index ->
                val (key, title, reason) = items[index]
                AlertDialog.Builder(context)
                    .setTitle(title)
                    .setMessage(reason)
                    .setPositiveButton(if (enabled[index]) R.string.purpose_revoke else R.string.purpose_allow) { _, _ ->
                        onUpdatePurpose(key, !enabled[index])
                    }
                    .setNegativeButton(if (enabled[index]) R.string.purpose_keep_current else R.string.purpose_deny, null)
                    .show()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    fun showDeletePlanConfirm(
        context: Context,
        plan: AppServices.Plan,
        onConfirm: () -> Unit,
    ) {
        AlertDialog.Builder(context)
            .setTitle(R.string.delete_plan)
            .setMessage(R.string.delete_plan_confirm_message)
            .setPositiveButton(R.string.delete) { _, _ -> onConfirm() }
            .setNegativeButton(R.string.cancel, null)
            .show()
    }

    private fun sectionLabel(context: Context, palette: MemoedPalette, text: String, topGap: Int = 4): TextView =
        TextView(context).apply {
            this.text = text
            setTextColor(palette.muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
            setPadding(palette.dp(2), palette.dp(topGap), 0, palette.dp(8))
        }

    private fun styledInput(context: Context, palette: MemoedPalette, hint: String, singleLine: Boolean): EditText =
        EditText(context).apply {
            this.hint = hint
            setHintTextColor(palette.muted)
            setTextColor(palette.ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15.5f)
            isSingleLine = singleLine
            inputType = if (singleLine) {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            } else {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            }
            isSaveEnabled = false
            background = palette.roundedBg(palette.surface, 12f, palette.line)
            setPadding(palette.dp(14), palette.dp(12), palette.dp(14), palette.dp(12))
        }

    private fun recordCheckboxRow(
        context: Context,
        palette: MemoedPalette,
        record: AppServices.LatestRecord,
        initialChecked: Boolean,
        onCheckedChange: (Boolean) -> Unit,
    ): LinearLayout = LinearLayout(context).apply {
        tag = record.id
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = palette.dp(52)
        setPadding(palette.dp(12), palette.dp(8), palette.dp(12), palette.dp(8))
        val cb = CheckBox(context).apply {
            isChecked = initialChecked
            setOnCheckedChangeListener { _, checked -> onCheckedChange(checked) }
        }
        addView(cb, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginEnd = palette.dp(8) })
        val labelCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            addView(TextView(context).apply {
                text = "${MemoedFormatting.originLabel(context, record)} · ${MemoedFormatting.shortDate(context, record.recordedAtMs)}"
                setTextColor(palette.muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            })
            addView(TextView(context).apply {
                text = record.preview?.trim()?.takeIf(String::isNotEmpty) ?: MemoedFormatting.originLabel(context, record)
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
            })
        }
        addView(labelCol, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        setOnClickListener { cb.toggle() }
    }
}
