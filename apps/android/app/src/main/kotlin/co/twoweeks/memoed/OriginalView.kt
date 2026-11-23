package co.twoweeks.memoed

import co.twoweeks.memoed.store.ProtectedStore
import java.io.InputStream

import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Rect
import android.media.MediaPlayer
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

internal class OriginalView(context: Context, correct: ((AppServices.Evidence, String) -> Unit)? = null,
    quoteId: Int = R.id.memory_original) : LinearLayout(context) {
    private var evidence: AppServices.Evidence? = null
    private val quote = TextView(context).apply {
        id = quoteId
        textSize = 18f
        setTextIsSelectable(true)
        accessibilityLiveRegion = ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private val correction = correct?.let { CorrectionView(context, it) }
    private val correctButton = correction?.let { editor ->
        Button(context).apply {
            id = R.id.correct_memory
            setText(R.string.correct_memory)
            setOnClickListener { evidence?.let(editor::show) }
        }
    }

    init {
        visibility = GONE
        orientation = VERTICAL
        addView(quote)
        correctButton?.let(::addView)
        correction?.let(::addView)
    }

    fun show(selection: AppServices.Evidence?, text: String) {
        evidence = selection
        quote.text = text
        visibility = VISIBLE
        quote.post { quote.requestRectangleOnScreen(Rect(0, 0, quote.width, quote.lineHeight)) }
    }

    fun clear() {
        evidence = null
        quote.text = ""
        correction?.clear()
        visibility = GONE
    }

    fun clearSource(sourceId: String): Boolean {
        if (evidence?.sourceId != sourceId) return false
        clear()
        return true
    }

    fun setBusy(busy: Boolean) {
        correctButton?.isEnabled = !busy
        correction?.setBusy(busy)
    }
}

internal class MediaOriginalView(context: Context, rootId: Int = R.id.media_original, playId: Int = R.id.play_original) :
    LinearLayout(context) {
    private var player: MediaPlayer? = null
    private var source: ProtectedMediaDataSource? = null
    private var ready = false
    private val play = Button(context).apply {
        id = playId
        setText(R.string.play_original)
        isEnabled = false
        setOnClickListener {
            val current = player ?: return@setOnClickListener
            if (!ready) return@setOnClickListener
            if (current.isPlaying) {
                current.pause()
                setText(R.string.play_original)
            } else {
                current.start()
                setText(R.string.pause_original)
            }
        }
    }

    init {
        id = rootId
        orientation = VERTICAL
        visibility = GONE
    }

    fun show(kind: MediaKind, reader: ProtectedStore.MediaReader) {
        clear()
        visibility = VISIBLE
        if (kind == MediaKind.PHOTO) {
            reader.use {
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeStream(reader.stream(), null, bounds)
                check(bounds.outWidth > 0 && bounds.outHeight > 0) { "PHOTO_UNAVAILABLE" }
                var sample = 1
                while (maxOf(bounds.outWidth, bounds.outHeight) / sample > 2048) sample *= 2
                val bitmap = checkNotNull(BitmapFactory.decodeStream(reader.stream(), null,
                    BitmapFactory.Options().apply { inSampleSize = sample }))
                addView(ImageView(context).apply {
                    contentDescription = resources.getString(R.string.media_photo)
                    adjustViewBounds = true
                    setImageBitmap(bitmap)
                }, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT))
            }
            return
        }

        val data = ProtectedMediaDataSource(reader)
        source = data
        val current = MediaPlayer()
        player = current
        try {
            if (kind == MediaKind.VIDEO) {
                val video = SurfaceView(context)
                video.holder.addCallback(object : SurfaceHolder.Callback {
                    override fun surfaceCreated(holder: SurfaceHolder) {
                        if (player === current) current.setDisplay(holder)
                    }
                    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
                    override fun surfaceDestroyed(holder: SurfaceHolder) {
                        if (player === current) {
                            if (ready && current.isPlaying) current.pause()
                            current.setDisplay(null)
                            play.setText(R.string.play_original)
                        }
                    }
                })
                addView(video, LayoutParams(LayoutParams.MATCH_PARENT, (220 * resources.displayMetrics.density).toInt()))
            }
            addView(play)
            current.setDataSource(data)
            current.setOnPreparedListener {
                if (player === it) {
                    ready = true
                    play.isEnabled = true
                }
            }
            current.setOnCompletionListener { if (player === it) play.setText(R.string.play_original) }
            current.setOnErrorListener { failed, _, _ ->
                if (player === failed) {
                    clear()
                    addView(TextView(context).apply { setText(R.string.original_unavailable) })
                    visibility = VISIBLE
                }
                true
            }
            current.prepareAsync()
        } catch (error: Exception) {
            clear()
            throw error
        }
    }

    private fun ProtectedStore.MediaReader.stream() = object : InputStream() {
        private var position = 0L
        private val single = ByteArray(1)

        override fun read(): Int = if (read(single, 0, 1) == -1) -1 else single[0].toInt() and 255

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
            readAt(position, buffer, offset, length).also { if (it > 0) position += it }

        override fun skip(count: Long): Long = count.coerceIn(0, size - position).also { position += it }
    }

    fun clear() {
        val open = player
        player = null
        open?.release()
        source?.close()
        source = null
        ready = false
        play.isEnabled = false
        play.setText(R.string.play_original)
        removeAllViews()
        visibility = GONE
    }
}
