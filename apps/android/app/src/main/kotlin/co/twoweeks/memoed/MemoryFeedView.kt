package co.twoweeks.memoed

import android.content.Context
import android.os.Build
import android.text.TextUtils
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import java.util.Date

internal class MemoryFeedView(
    context: Context,
    open: (AppServices.LatestRecord, View) -> Unit,
    loadOlder: () -> Unit,
) : LinearLayout(context) {
    private val rows = LinearLayout(context).apply {
        id = R.id.memory_feed_rows
        orientation = VERTICAL
    }
    private val older = Button(context).apply {
        id = R.id.memory_feed_older
        setText(R.string.memory_feed_older)
        setOnClickListener { loadOlder() }
    }
    private val openRow = open
    private var busy = false

    init {
        orientation = VERTICAL
        visibility = GONE
        addView(TextView(context).apply {
            setText(R.string.memory_feed_title)
            textSize = 18f
            if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
        })
        addView(rows)
        addView(older)
    }

    fun show(records: List<AppServices.LatestRecord>, hasOlder: Boolean, append: Boolean = false) {
        if (!append) rows.removeAllViews()
        val date = android.text.format.DateFormat.getDateFormat(context)
        val time = android.text.format.DateFormat.getTimeFormat(context)
        for (record in records) {
            val timestamp = Date(record.recordedAtMs)
            val label = resources.getString(R.string.media_original_label, resources.getString(record.label),
                date.format(timestamp), time.format(timestamp))
            rows.addView(Button(context).apply {
                tag = record.id
                isSaveEnabled = false
                isEnabled = !busy
                isAllCaps = false
                maxLines = 3
                ellipsize = TextUtils.TruncateAt.END
                text = record.preview?.let { "$label\n$it" } ?: label
                setOnFocusChangeListener { _, focused -> if (!focused) isFocusableInTouchMode = false }
                setOnClickListener { openRow(record, it) }
            })
        }
        older.visibility = if (hasOlder) VISIBLE else GONE
        visibility = if (rows.childCount > 0 || hasOlder) VISIBLE else GONE
    }

    fun setBusy(value: Boolean) {
        busy = value
        older.isEnabled = !value
        for (index in 0 until rows.childCount) rows.getChildAt(index).isEnabled = !value
    }
}

internal class FeedRequests {
    var current = 0L
        private set

    fun invalidate() = ++current
    fun isCurrent(epoch: Long) = current == epoch
}
