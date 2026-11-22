package co.twoweeks.memoed

import android.content.Context
import android.widget.LinearLayout
import android.widget.TextView

internal class PreparationView(context: Context) : LinearLayout(context) {
    var hasItems: Boolean? = null
        private set

    init {
        id = R.id.preparation_list
        orientation = VERTICAL
        val inset = (24 * resources.displayMetrics.density).toInt()
        setPadding(inset, 0, inset, inset)
    }

    fun showUnavailable() {
        removeAllViews()
        hasItems = null
        addView(TextView(context).apply { setText(R.string.preparation_unavailable) })
    }

    fun show(items: List<AppServices.Preparation>) {
        removeAllViews()
        hasItems = items.isNotEmpty()
        items.forEachIndexed { index, item ->
            addView(TextView(context).apply { setText(memoryPurposeLabel(item.purpose)) })
            addView(TextView(context).apply {
                if (index == 0) id = R.id.preparation_item
                text = item.excerpt
                textSize = 18f
            })
        }
    }
}
