package co.twoweeks.memoed.store

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.util.zip.DataFormatException
import java.util.zip.Inflater
import org.json.JSONObject

/** The acquired PNG bytes are returned only with a verified `context_screen` target. */
data class ContextPngResolution(val response: String, val original: ByteArray? = null)

private const val MaxPngEdge = 8192L
private const val MaxPngPixels = 16L * 1024 * 1024 // At most 64 MiB of ARGB_8888 pixels.
private const val PngEndCrc = 0xae426082L
private const val InflateBufferBytes = 64 * 1024
// Adam7 passes as (x offset, y offset, x step, y step); a non-interlaced raster is one pass.
private val Adam7Passes = listOf(intArrayOf(0, 0, 8, 8), intArrayOf(4, 0, 8, 8), intArrayOf(0, 4, 4, 8), intArrayOf(2, 0, 4, 4),
    intArrayOf(0, 2, 2, 4), intArrayOf(1, 0, 2, 2), intArrayOf(0, 1, 1, 2))
private val SinglePass = listOf(intArrayOf(0, 0, 1, 1))
private val PngSignature = byteArrayOf(137.toByte(), 80, 78, 71, 13, 10, 26, 10)

/** Returns Core's pending screen target plus the decoded raster rectangle, or null when the PNG is not complete. */
internal fun contextPngTarget(png: ByteArray, selection: JSONObject): JSONObject? {
    val (width, height) = decodePng(png) ?: return null
    return JSONObject(selection.toString()).put("pixelRange", obj("x" to 0, "y" to 0, "width" to width, "height" to height))
}

internal fun decodePng(png: ByteArray, maxBytes: Int = MaxContextImageBytes): Pair<Int, Int>? {
    if (png.size !in 45..maxBytes || PngSignature.indices.any { png[it] != PngSignature[it] } ||
        uint32(png, 8) != 13L || !chunk(png, 12, "IHDR") || png[26].toInt() != 0 || png[27].toInt() != 0 ||
        png[28].toInt() !in 0..1) return null
    val width = uint32(png, 16)
    val height = uint32(png, 20)
    if (width !in 1..MaxPngEdge || height !in 1..MaxPngEdge || width * height > MaxPngPixels) return null
    val imageData = completePngContainer(png) ?: return null
    if (!completeRaster(png, width.toInt(), height.toInt(), imageData)) return null

    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true; inScaled = false }
    BitmapFactory.decodeByteArray(png, 0, png.size, bounds)
    if (bounds.outMimeType != "image/png" || bounds.outWidth.toLong() != width || bounds.outHeight.toLong() != height) return null
    // A mutable bitmap can be cleared before release, as Windows zeroes its decoded pixels.
    val options = BitmapFactory.Options().apply { inScaled = false; inMutable = true; inPreferredConfig = Bitmap.Config.ARGB_8888 }
    val bitmap = BitmapFactory.decodeByteArray(png, 0, png.size, options) ?: return null
    try {
        if (bitmap.width.toLong() != width || bitmap.height.toLong() != height) return null
    } finally {
        bitmap.eraseColor(0)
        bitmap.recycle()
    }
    return width.toInt() to height.toInt()
}

// A decoder can produce a raster for an incomplete IDAT. Require complete chunks, one run of consecutive IDAT chunks
// and a terminal IEND first, and return the (offset, length) of each non-empty IDAT payload.
private fun completePngContainer(png: ByteArray): List<Pair<Int, Int>>? {
    var offset = 8
    val imageData = mutableListOf<Pair<Int, Int>>()
    var imageDataEnded = false
    var previousIdat = false
    while (png.size - offset >= 12) {
        val length = uint32(png, offset)
        if (length > png.size - offset - 12) return null
        if (chunk(png, offset + 4, "IEND"))
            return imageData.takeIf { it.isNotEmpty() && length == 0L && png.size - offset == 12 && uint32(png, offset + 8) == PngEndCrc }
        val idat = chunk(png, offset + 4, "IDAT")
        if (idat && imageDataEnded) return null
        if (!idat && previousIdat) imageDataEnded = true
        if (idat && length > 0) imageData.add(offset + 8 to length.toInt())
        previousIdat = idat
        offset += length.toInt() + 12
    }
    return null
}

/** Inflates the IDAT zlib stream through a bounded buffer, as the Apple Store does. Every scanline must start with a
 * filter type of at most 4, and the stream must end with its checksum exactly at the raster size given by IHDR, so a
 * decoder cannot fill rows the PNG does not contain. */
private fun completeRaster(png: ByteArray, width: Int, height: Int, imageData: List<Pair<Int, Int>>): Boolean {
    val bitDepth = png[24].toInt()
    val colorType = png[25].toInt()
    val channels = when (colorType) { 0 -> 1; 2 -> 3; 3 -> 1; 4 -> 2; 6 -> 4; else -> return false }
    val depths = when (colorType) { 0 -> setOf(1, 2, 4, 8, 16); 3 -> setOf(1, 2, 4, 8); else -> setOf(8, 16) }
    if (bitDepth !in depths) return false
    val bits = channels.toLong() * bitDepth
    // Remaining (row count, row bytes without the filter byte) for each pass that has pixels.
    val rows = ArrayDeque((if (png[28].toInt() == 1) Adam7Passes else SinglePass).mapNotNull { (x, y, dx, dy) ->
        val passWidth = (width - x + dx - 1) / dx
        val passHeight = (height - y + dy - 1) / dy
        if (passWidth > 0 && passHeight > 0) longArrayOf(passHeight.toLong(), (passWidth * bits + 7) / 8) else null
    })
    val inflater = Inflater()
    val output = ByteArray(InflateBufferBytes)
    try {
        var remaining = 0L
        for ((index, chunk) in imageData.withIndex()) {
            inflater.setInput(png, chunk.first, chunk.second)
            while (true) {
                val produced = try { inflater.inflate(output) } catch (_: DataFormatException) { return false }
                var at = 0
                while (at < produced) {
                    if (remaining == 0L) {
                        while (rows.firstOrNull()?.get(0) == 0L) rows.removeFirst()
                        val row = rows.firstOrNull() ?: return false
                        if (output[at] !in 0..4) return false
                        row[0]--
                        remaining = row[1]
                        at++
                    } else {
                        val step = minOf(remaining, (produced - at).toLong()).toInt()
                        remaining -= step
                        at += step
                    }
                }
                // The checksum ends the stream; no further compressed bytes or IDAT chunks may follow.
                if (inflater.finished())
                    return inflater.remaining == 0 && index == imageData.lastIndex && remaining == 0L && rows.all { it[0] == 0L }
                if (produced == 0) { if (inflater.needsInput()) break else return false }
            }
        }
        return false
    } finally {
        inflater.end()
        output.fill(0)
    }
}

private fun chunk(png: ByteArray, offset: Int, type: String) = type.indices.all { png[offset + it] == type[it].code.toByte() }

private fun uint32(bytes: ByteArray, offset: Int): Long =
    (0 until 4).fold(0L) { value, index -> (value shl 8) or (bytes[offset + index].toLong() and 0xff) }
