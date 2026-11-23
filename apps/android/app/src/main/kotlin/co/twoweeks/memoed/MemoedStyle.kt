package co.twoweeks.memoed

import android.app.Dialog
import android.content.Context
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.graphics.text.LineBreakConfig
import android.media.ExifInterface
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import android.os.Build
import android.util.LruCache
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.content.res.ResourcesCompat
import androidx.core.graphics.drawable.DrawableCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import co.twoweeks.memoed.store.ProtectedStore
import java.io.InputStream
import java.text.DateFormat
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import kotlin.math.roundToInt

internal class MemoedPalette(private val context: Context) {
    val isDark: Boolean =
        (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    val paper: Int = ContextCompat.getColor(context, R.color.memoed_paper)
    val surface: Int = ContextCompat.getColor(context, R.color.memoed_surface)
    val ink: Int = ContextCompat.getColor(context, R.color.memoed_ink)
    val muted: Int = ContextCompat.getColor(context, R.color.memoed_muted)
    val line: Int = ContextCompat.getColor(context, R.color.memoed_line)
    val accent: Int = ContextCompat.getColor(context, R.color.memoed_accent)
    val accentWash: Int = ContextCompat.getColor(context, R.color.memoed_accent_wash)
    val verifiedInk: Int = ContextCompat.getColor(context, R.color.memoed_verified_ink)
    val cautionInk: Int = ContextCompat.getColor(context, R.color.memoed_caution_ink)
    val cautionWash: Int = ContextCompat.getColor(context, R.color.memoed_caution_wash)
    val conflictInk: Int = ContextCompat.getColor(context, R.color.memoed_conflict_ink)
    val conflictWash: Int = ContextCompat.getColor(context, R.color.memoed_conflict_wash)
    val ripple: Int = if (isDark) 0x22FFFFFF else 0x16000000

    fun dp(value: Int): Int = (value * context.resources.displayMetrics.density).roundToInt()
    fun dpF(value: Float): Float = value * context.resources.displayMetrics.density

    val usesStackedLayout: Boolean
        get() = context.resources.configuration.fontScale >= 1.5f

    val isKorean: Boolean
        get() = context.resources.configuration.locales[0].language == "ko"

    fun passageTypeface(): Typeface = if (isKorean) {
        runCatching { ResourcesCompat.getFont(context, R.font.nanum_myeongjo_regular) }.getOrNull() ?: Typeface.SERIF
    } else {
        Typeface.SERIF
    }

    fun roundedBg(
        fillColor: Int,
        radiusDp: Float,
        strokeColor: Int? = null,
        strokeDp: Float = 1f,
        clickable: Boolean = false,
    ): Drawable {
        val shape = GradientDrawable().apply {
            setColor(fillColor)
            cornerRadius = dpF(radiusDp)
            if (strokeColor != null) setStroke(dpF(strokeDp).roundToInt().coerceAtLeast(1), strokeColor)
        }
        return if (clickable) {
            RippleDrawable(ColorStateList.valueOf(ripple), shape, shape)
        } else {
            shape
        }
    }

    fun circleBg(fillColor: Int, strokeColor: Int? = null, clickable: Boolean = false): Drawable {
        val shape = GradientDrawable().apply {
            this.shape = GradientDrawable.OVAL
            setColor(fillColor)
            if (strokeColor != null) setStroke(dp(1), strokeColor)
        }
        return if (clickable) {
            RippleDrawable(ColorStateList.valueOf(ripple), shape, shape)
        } else {
            shape
        }
    }

    fun tintedIcon(resId: Int, tint: Int): Drawable? {
        val raw = ContextCompat.getDrawable(context, resId)?.mutate() ?: return null
        DrawableCompat.setTint(raw, tint)
        return raw
    }

    fun hairline(thick: Boolean = false): View = View(context).apply {
        setBackgroundColor(if (thick) ink else line)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, if (thick) dp(1) else dp(1).coerceAtLeast(1))
    }

    fun applyPhraseLineBreak(view: TextView) {
        if (Build.VERSION.SDK_INT >= 33) {
            view.lineBreakWordStyle = LineBreakConfig.LINE_BREAK_WORD_STYLE_PHRASE
        }
    }

    fun passageText(text: CharSequence, largerReading: Boolean, maxLines: Int = Int.MAX_VALUE): TextView =
        TextView(context).apply {
            this.text = text
            setTextColor(ink)
            typeface = passageTypeface()
            setTextSize(TypedValue.COMPLEX_UNIT_SP, if (largerReading) 20f else 17f)
            setLineSpacing(dpF(if (largerReading) 7f else 6f), 1f)
            if (maxLines < Int.MAX_VALUE) {
                this.maxLines = maxLines
                ellipsize = android.text.TextUtils.TruncateAt.END
            }
            applyPhraseLineBreak(this)
        }

    fun iconView(resId: Int, sizeDp: Int, tint: Int, contentDesc: CharSequence? = null): ImageView =
        ImageView(context).apply {
            setImageDrawable(tintedIcon(resId, tint))
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = contentDesc
            if (contentDesc == null) importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            layoutParams = LinearLayout.LayoutParams(dp(sizeDp), dp(sizeDp))
        }

    fun iconButton(resId: Int, tint: Int, contentDesc: String, onClick: () -> Unit): FrameLayout =
        FrameLayout(context).apply {
            val size = dp(48)
            layoutParams = LinearLayout.LayoutParams(size, size)
            background = circleBg(0x00000000, clickable = true)
            isClickable = true
            isFocusable = true
            contentDescription = contentDesc
            addView(
                iconView(resId, 22, tint),
                FrameLayout.LayoutParams(dp(22), dp(22), Gravity.CENTER),
            )
            setOnClickListener { onClick() }
        }

    fun brandWordmark(): TextView = TextView(context).apply {
        text = context.getString(R.string.app_name)
        setTextColor(ink)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 21f)
        setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
        letterSpacing = -0.04f
        if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
    }

    fun pillButton(
        label: String,
        iconRes: Int? = null,
        filled: Boolean = true,
        destructive: Boolean = false,
        onClick: () -> Unit,
    ): LinearLayout {
        val bg = when {
            destructive -> conflictWash
            filled -> ink
            else -> surface
        }
        val fg = when {
            destructive -> conflictInk
            filled -> paper
            else -> ink
        }
        val stroke = when {
            destructive -> conflictInk
            filled -> null
            else -> line
        }
        return LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            minimumHeight = dp(48)
            setPadding(dp(16), dp(10), dp(16), dp(10))
            background = roundedBg(bg, 12f, stroke, clickable = true)
            isClickable = true
            isFocusable = true
            if (iconRes != null) {
                addView(
                    iconView(iconRes, 18, fg).apply {
                        (layoutParams as LinearLayout.LayoutParams).marginEnd = dp(6)
                    }
                )
            }
            addView(TextView(context).apply {
                text = label
                setTextColor(fg)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                maxLines = 2
            })
            setOnClickListener { onClick() }
        }
    }

    fun textActionButton(
        label: String,
        iconRes: Int? = null,
        tint: Int = accent,
        bold: Boolean = true,
        onClick: () -> Unit,
    ): LinearLayout = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        minimumHeight = dp(48)
        setPadding(dp(6), dp(8), dp(10), dp(8))
        background = roundedBg(0x00000000, 10f, clickable = true)
        isClickable = true
        isFocusable = true
        if (iconRes != null) {
            addView(
                iconView(iconRes, 16, tint).apply {
                    (layoutParams as LinearLayout.LayoutParams).marginEnd = dp(5)
                }
            )
        }
        addView(TextView(context).apply {
            text = label
            setTextColor(tint)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            setTypeface(Typeface.SANS_SERIF, if (bold) Typeface.BOLD else Typeface.NORMAL)
        })
        setOnClickListener { onClick() }
    }
}

/** Fixed aspect-ratio container (e.g., 4:5 width:height for approved Memories feed media). */
internal class AspectRatioFrameLayout(
    context: Context,
    private val widthRatio: Int = 4,
    private val heightRatio: Int = 5,
) : FrameLayout(context) {
    override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
        val width = MeasureSpec.getSize(widthMeasureSpec)
        val height = (width.toLong() * heightRatio / widthRatio).toInt().coerceAtLeast(1)
        super.onMeasure(
            MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY),
        )
    }
}

internal object MemoedFormatting {
    fun headerToday(context: Context): String {
        val locale = context.resources.configuration.locales[0]
        val pattern = if (locale.language == "ko") "M월 d일 (E)" else "EEE, MMM d"
        return SimpleDateFormat(pattern, locale).format(Date())
    }

    fun fullDate(context: Context, epochMs: Long): String {
        val locale = context.resources.configuration.locales[0]
        return DateFormat.getDateInstance(DateFormat.LONG, locale).format(Date(epochMs))
    }

    fun shortDate(context: Context, epochMs: Long): String {
        val locale = context.resources.configuration.locales[0]
        return if (locale.language == "ko") {
            SimpleDateFormat("yyyy년 M월 d일", locale).format(Date(epochMs))
        } else {
            DateFormat.getDateInstance(DateFormat.MEDIUM, locale).format(Date(epochMs))
        }
    }

    fun timeOnly(context: Context, epochMs: Long): String =
        android.text.format.DateFormat.getTimeFormat(context).format(Date(epochMs))

    fun dayKey(epochMs: Long): String {
        val cal = Calendar.getInstance().apply { timeInMillis = epochMs }
        return String.format(
            Locale.US,
            "%04d-%02d-%02d",
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH),
        )
    }

    fun dayHeading(context: Context, epochMs: Long): String {
        val formatted = shortDate(context, epochMs)
        val target = Calendar.getInstance().apply { timeInMillis = epochMs }
        val today = Calendar.getInstance()
        val yesterday = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -1) }
        return when {
            sameDay(target, today) -> context.getString(R.string.day_today, formatted)
            sameDay(target, yesterday) -> context.getString(R.string.day_yesterday, formatted)
            else -> formatted
        }
    }

    private fun sameDay(a: Calendar, b: Calendar): Boolean =
        a.get(Calendar.YEAR) == b.get(Calendar.YEAR) && a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR)

    fun durationLabel(durationMs: Long): String {
        val sec = (durationMs / 1000L).coerceAtLeast(1L)
        return String.format(Locale.US, "%02d:%02d", sec / 60L, sec % 60L)
    }

    fun originIconRes(record: AppServices.LatestRecord): Int = when {
        record.isSavedReading -> R.drawable.ic_book
        record.kind == "photo" -> if (record.isOwnCapture) R.drawable.ic_photo_camera else R.drawable.ic_photo_library
        record.kind == "video" -> if (record.isOwnCapture) R.drawable.ic_videocam else R.drawable.ic_photo_library
        record.kind == "audio" -> R.drawable.ic_mic
        else -> R.drawable.ic_edit_note
    }

    fun originLabel(context: Context, record: AppServices.LatestRecord): String = when {
        record.isSavedReading -> context.getString(R.string.memory_reference)
        record.kind == "photo" -> context.getString(
            if (record.isOwnCapture) R.string.memory_own_photo else R.string.memory_imported_photo
        )
        record.kind == "video" -> context.getString(
            if (record.isOwnCapture) R.string.memory_own_video else R.string.memory_imported_video
        )
        record.kind == "audio" -> context.getString(
            if (record.isOwnCapture) R.string.memory_own_audio else R.string.memory_imported_audio
        )
        record.purpose == "plan" -> context.getString(R.string.memory_plan)
        else -> context.getString(R.string.memory_own_record)
    }

    fun scopeLabel(context: Context, scope: ProtectedStore.LocalSourceScope): String = when (scope) {
        ProtectedStore.LocalSourceScope.ALL -> context.getString(R.string.scope_all)
        ProtectedStore.LocalSourceScope.MINE -> context.getString(R.string.scope_mine)
        ProtectedStore.LocalSourceScope.SAVED -> context.getString(R.string.scope_saved)
    }
}

/**
 * In-memory bitmap cache for feed/latest previews bound strictly to ProtectedStore version keys.
 * Purged on backgrounding, revocation, or store invalidation so revoked originals never linger.
 */
internal object FeedMediaCache {
    private val cache = object : LruCache<String, Bitmap>(16 * 1024) {
        override fun sizeOf(key: String, value: Bitmap): Int = (value.byteCount / 1024).coerceAtLeast(1)
    }

    fun get(key: String): Bitmap? = cache.get(key)

    fun put(key: String, bitmap: Bitmap) {
        cache.put(key, bitmap)
    }

    fun invalidateAll() {
        cache.evictAll()
    }

    fun removeSourcePrefix(sourceId: String) {
        val snap = cache.snapshot().keys.filter { it.startsWith("$sourceId:") }
        snap.forEach { cache.remove(it) }
    }
}

internal object ProtectedMediaBitmaps {
    fun decodePhoto(reader: ProtectedStore.MediaReader, maxDimension: Int = 1440): Bitmap? = runCatching {
        val orientation = runCatching {
            ExifInterface(readerStream(reader)).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL,
            )
        }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeStream(readerStream(reader), null, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null

        var sample = 1
        while (maxOf(bounds.outWidth, bounds.outHeight) / sample > maxDimension) sample *= 2
        val raw = BitmapFactory.decodeStream(
            readerStream(reader),
            null,
            BitmapFactory.Options().apply { inSampleSize = sample },
        ) ?: return@runCatching null

        applyExif(raw, orientation)
    }.getOrNull()

    fun decodeVideoPoster(reader: ProtectedStore.MediaReader): Bitmap? = runCatching {
        val retriever = MediaMetadataRetriever()
        val dataSource = ProtectedMediaDataSource(reader)
        try {
            retriever.setDataSource(dataSource)
            retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
        } finally {
            runCatching { retriever.release() }
            runCatching { dataSource.close() }
        }
    }.getOrNull()

    private fun readerStream(reader: ProtectedStore.MediaReader): InputStream = object : InputStream() {
        private var position = 0L
        private val single = ByteArray(1)

        override fun read(): Int = if (read(single, 0, 1) == -1) -1 else single[0].toInt() and 0xFF

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
            reader.readAt(position, buffer, offset, length).also { if (it > 0) position += it }

        override fun skip(count: Long): Long = count.coerceIn(0, reader.size - position).also { position += it }
    }

    private fun applyExif(bitmap: Bitmap, orientation: Int): Bitmap {
        val matrix = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.preScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.preScale(1f, -1f)
            else -> return bitmap
        }
        return runCatching {
            val rotated = Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
            if (rotated !== bitmap) bitmap.recycle()
            rotated
        }.getOrDefault(bitmap)
    }
}

/** In-memory MediaDataSource for encrypted voice-question WAV playback; zeroes bytes on close. */
internal class MemoryWavDataSource(private val bytes: ByteArray) : MediaDataSource() {
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position < 0 || position >= bytes.size) return -1
        val count = minOf(size, (bytes.size - position).toInt())
        bytes.copyInto(buffer, offset, position.toInt(), position.toInt() + count)
        return count
    }

    override fun getSize(): Long = bytes.size.toLong()

    override fun close() {
        bytes.fill(0)
    }
}

/** Clean bottom-sheet modal built with pure Android Views (zero external dependencies). */
internal object MemoedSheetDialog {
    fun show(
        context: Context,
        palette: MemoedPalette,
        title: String,
        trailingLabel: String? = null,
        onTrailing: ((Dialog) -> Unit)? = null,
        onDismiss: (() -> Unit)? = null,
        buildContent: (LinearLayout, Dialog) -> Unit,
    ): Dialog {
        val dialog = Dialog(context, R.style.Theme_Memoed_Sheet)
        val scrim = FrameLayout(context).apply {
            setBackgroundColor(0x66000000)
            setOnClickListener { dialog.dismiss() }
        }
        val cardBg = GradientDrawable().apply {
            setColor(palette.paper)
            val r = palette.dpF(22f)
            cornerRadii = floatArrayOf(r, r, r, r, 0f, 0f, 0f, 0f)
        }
        val sheet = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = cardBg
            isClickable = true
            setPadding(palette.dp(20), palette.dp(10), palette.dp(20), palette.dp(24))
        }

        // Drag handle
        sheet.addView(
            View(context).apply {
                background = palette.roundedBg(palette.line, 99f)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            },
            LinearLayout.LayoutParams(palette.dp(36), palette.dp(4)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = palette.dp(12)
            },
        )

        // Header row
        val header = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = palette.dp(48)
        }
        header.addView(
            TextView(context).apply {
                text = title
                setTextColor(palette.ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 19f)
                setTypeface(Typeface.SANS_SERIF, Typeface.BOLD)
                if (Build.VERSION.SDK_INT >= 28) isAccessibilityHeading = true
            },
            LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f),
        )
        if (trailingLabel != null && onTrailing != null) {
            header.addView(
                palette.textActionButton(trailingLabel, tint = palette.accent) { onTrailing(dialog) }
            )
        } else {
            header.addView(
                palette.iconButton(R.drawable.ic_close, palette.muted, context.getString(R.string.close_search)) {
                    dialog.dismiss()
                }
            )
        }
        sheet.addView(header, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))

        val body = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, palette.dp(8), 0, palette.dp(4))
        }
        buildContent(body, dialog)

        val scroll = ScrollView(context).apply {
            isFillViewport = false
            addView(body, ViewGroup.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
        }
        sheet.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, 1f))

        scrim.addView(
            sheet,
            FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.BOTTOM),
        )
        dialog.setContentView(scrim, ViewGroup.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        dialog.window?.apply {
            setLayout(MATCH_PARENT, MATCH_PARENT)
            WindowCompat.setDecorFitsSystemWindows(this, Build.VERSION.SDK_INT < 30)
            @Suppress("DEPRECATION")
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        val baseSheetBottom = palette.dp(24)
        if (Build.VERSION.SDK_INT >= 30) {
            ViewCompat.setOnApplyWindowInsetsListener(scrim) { view, insets ->
                val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
                val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
                view.setPadding(safe.left, safe.top, safe.right, ime.bottom)
                val bottomPad = if (ime.bottom > 0) baseSheetBottom else baseSheetBottom + safe.bottom
                sheet.setPadding(palette.dp(20), palette.dp(10), palette.dp(20), bottomPad)
                insets
            }
        }
        dialog.setOnDismissListener { onDismiss?.invoke() }
        dialog.show()
        return dialog
    }
}

internal fun memoryPurposeLabel(purpose: String): Int = when (purpose) {
    "reference" -> R.string.memory_reference
    else -> R.string.memory_own_record
}
