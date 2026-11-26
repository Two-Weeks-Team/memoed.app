package co.twoweeks.memoed.store

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import java.nio.ByteBuffer
import java.nio.ByteOrder
import org.json.JSONObject
import kotlin.math.abs

data class PhotoOriginalResolution(val response: String, val original: ByteArray? = null)

internal const val MaxPhotoOriginalBytes = 16 * 1024 * 1024
private const val MaxPhotoEdge = 8192
private const val MaxPhotoPixels = 50_000_000L
private const val ValidationEdge = 1024

internal fun photoTarget(raw: ByteArray, selection: Any?): JSONObject? {
    if (raw.size >= 8 && raw[0] == 137.toByte() && raw[1] == 'P'.code.toByte()) {
        if (selection != null && selection != JSONObject.NULL) return null
        val (width, height) = decodePng(raw, MaxPhotoOriginalBytes) ?: return null
        val range = obj("x" to 0, "y" to 0, "width" to width, "height" to height)
        return obj("kind" to "photo", "mimeType" to "image/png", "orientation" to "from-image",
            "coordinateSpace" to "oriented_image_pixels", "rasterWidth" to width, "rasterHeight" to height, "pixelRange" to range)
    }
    if (raw.size !in 4..MaxPhotoOriginalBytes || raw[0] != 0xff.toByte() || raw[1] != 0xd8.toByte() ||
        raw[raw.size - 2] != 0xff.toByte() || raw.last() != 0xd9.toByte()) return null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true; inScaled = false }
    BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
    val width = bounds.outWidth
    val height = bounds.outHeight
    if (bounds.outMimeType != "image/jpeg" || width !in 1..MaxPhotoEdge || height !in 1..MaxPhotoEdge ||
        width.toLong() * height > MaxPhotoPixels) return null

    val orientation = jpegOrientation(raw) ?: return null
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

private val ExifSignature = byteArrayOf(0x45, 0x78, 0x69, 0x66, 0, 0)

// Android 8's framework ExifInterface requires a 5,000-byte signature probe.
// Read only the primary IFD in the bounded JPEG APP1 segment, including on newer versions.
private fun jpegOrientation(raw: ByteArray): Int? {
    var offset = 2
    var orientation: Int? = null
    while (offset < raw.size) {
        if (raw[offset] != 0xff.toByte()) return null
        while (offset < raw.size && raw[offset] == 0xff.toByte()) offset++
        if (offset >= raw.size) return null
        val marker = raw[offset++].toInt() and 0xff
        if (marker == 0xda) return orientation ?: 1
        if (marker !in 0xc0..0xfe || marker in 0xd0..0xd9 || offset + 2 > raw.size) return null
        val size = ((raw[offset].toInt() and 0xff) shl 8) or (raw[offset + 1].toInt() and 0xff)
        if (size < 2 || size > raw.size - offset) return null
        val body = offset + 2
        if (marker == 0xe1 && size >= 2 + ExifSignature.size && ExifSignature.indices.all { raw[body + it] == ExifSignature[it] }) {
            if (orientation != null) return null
            val tiff = ByteBuffer.wrap(raw, body + ExifSignature.size, size - 2 - ExifSignature.size).slice()
            orientation = primaryExifOrientation(tiff) ?: return null
        }
        offset += size
    }
    return null
}

private fun primaryExifOrientation(tiff: ByteBuffer): Int? {
    if (tiff.limit() < 8) return null
    tiff.order(when (tiff.getShort(0).toInt()) {
        0x4d4d -> ByteOrder.BIG_ENDIAN
        0x4949 -> ByteOrder.LITTLE_ENDIAN
        else -> return null
    })
    if (tiff.getShort(2).toInt() != 42) return null
    val directory = tiff.getInt(4)
    if (directory !in 8..(tiff.limit() - 6)) return null
    val count = tiff.getShort(directory).toInt() and 0xffff
    val first = directory + 2
    if (count > (tiff.limit() - first - 4) / 12) return null
    var orientation: Int? = null
    repeat(count) { entry ->
        val offset = first + 12 * entry
        if (tiff.getShort(offset).toInt() == 0x0112) {
            if (orientation != null || tiff.getShort(offset + 2).toInt() != 3 || tiff.getInt(offset + 4) != 1) return null
            orientation = tiff.getShort(offset + 8).toInt().takeIf { it in 1..8 } ?: return null
        }
    }
    return orientation ?: 1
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
