package co.twoweeks.memoed.store

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import java.io.ByteArrayInputStream
import java.io.IOException
import org.json.JSONObject
import kotlin.math.abs

data class PhotoOriginalResolution(val response: String, val original: ByteArray? = null)

internal const val MaxPhotoOriginalBytes = 16 * 1024 * 1024
private const val MaxPhotoEdge = 8192
private const val MaxPhotoPixels = 50_000_000L
private const val ValidationEdge = 1024

internal fun photoTarget(raw: ByteArray, selection: Any?): JSONObject? {
    if (raw.size !in 4..MaxPhotoOriginalBytes || raw[0] != 0xff.toByte() || raw[1] != 0xd8.toByte() ||
        raw[raw.size - 2] != 0xff.toByte() || raw.last() != 0xd9.toByte()) return null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true; inScaled = false }
    BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
    val width = bounds.outWidth
    val height = bounds.outHeight
    if (bounds.outMimeType != "image/jpeg" || width !in 1..MaxPhotoEdge || height !in 1..MaxPhotoEdge ||
        width.toLong() * height > MaxPhotoPixels) return null

    val orientation = try {
        val exif = ExifInterface(ByteArrayInputStream(raw))
        if (exif.getAttribute(ExifInterface.TAG_ORIENTATION) == null) 1
        else exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, 0)
    } catch (_: IOException) { return null }
    if (orientation !in 1..8) return null
    val transposed = orientation >= 5
    val rasterWidth = if (transposed) height else width
    val rasterHeight = if (transposed) width else height
    val range = when (selection) {
        null, JSONObject.NULL -> obj("x" to 0, "y" to 0, "width" to rasterWidth, "height" to rasterHeight)
        is JSONObject -> {
            val x = selection.getLong("x")
            val y = selection.getLong("y")
            val w = selection.getLong("width")
            val h = selection.getLong("height")
            if (x < 0 || y < 0 || w < 1 || h < 1 || x > rasterWidth - w || y > rasterHeight - h) return null
            selection
        }
        else -> return null
    }

    // The sample validates real decoding and orientation. The reported rect always uses the original raster.
    var reduction = 1
    while (maxOf(width, height) > ValidationEdge * reduction) reduction *= 2
    val options = BitmapFactory.Options().apply { inSampleSize = reduction; inScaled = false; inPreferredConfig = Bitmap.Config.ARGB_8888 }
    val sample = BitmapFactory.decodeByteArray(raw, 0, raw.size, options) ?: return null
    try {
        if (sample.width !in 1..ValidationEdge || sample.height !in 1..ValidationEdge ||
            abs(sample.width - (width + reduction - 1) / reduction) > 1 ||
            abs(sample.height - (height + reduction - 1) / reduction) > 1) return null
        val oriented = orientPhotoSample(sample, orientation)
        try {
            if (oriented.width != (if (transposed) sample.height else sample.width) ||
                oriented.height != (if (transposed) sample.width else sample.height)) return null
        } finally { if (oriented !== sample) oriented.recycle() }
    } finally { sample.recycle() }
    return obj("kind" to "photo", "mimeType" to "image/jpeg", "orientation" to "from-image", "coordinateSpace" to "oriented_image_pixels",
        "rasterWidth" to rasterWidth, "rasterHeight" to rasterHeight, "pixelRange" to range)
}

internal fun orientPhotoSample(bitmap: Bitmap, orientation: Int): Bitmap {
    if (orientation == 1) return bitmap
    val matrix = Matrix().apply {
        when (orientation) {
            2 -> setScale(-1f, 1f)
            3 -> setRotate(180f)
            4 -> setScale(1f, -1f)
            5 -> { setRotate(90f); postScale(-1f, 1f) }
            6 -> setRotate(90f)
            7 -> { setRotate(90f); postScale(1f, -1f) }
            8 -> setRotate(270f)
        }
    }
    return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, false)
}
