package co.twoweeks.memoed.store

import java.nio.ByteBuffer
import kotlin.math.abs

internal const val MaxVideoOriginalBytes = 16 * 1024 * 1024
internal const val MaxVideoDurationUs = 120_000_000L

internal data class Mp4Clock(val scale: Long, val ticks: Long) {
    fun includes(timeUs: Long) = timeUs >= 0 && timeUs * scale < ticks * 1_000_000L
    fun durationMs() = ticks * 1000.0 / scale
    fun matchesNativeDuration(durationUs: Long): Boolean {
        val scaled = ticks * 1_000_000L
        val floor = scaled / scale
        return durationUs == floor || (scaled % scale != 0L && durationUs == floor + 1)
    }
}

internal data class Mp4Timing(val movie: Mp4Clock, val media: Mp4Clock) {
    fun includes(timeUs: Long) = movie.includes(timeUs) && media.includes(timeUs)
    fun durationMs() = minOf(movie.durationMs(), media.durationMs())
    fun matchesNativeDuration(durationUs: Long) = movie.matchesNativeDuration(durationUs) || media.matchesNativeDuration(durationUs)
}

private data class Mp4Box(val type: String, val body: Int, val end: Int) {
    val length: Int get() = end - body
}

private fun ByteBuffer.boxes(from: Int, end: Int): List<Mp4Box>? {
    val boxes = mutableListOf<Mp4Box>()
    var offset = from
    while (offset < end) {
        if (end - offset < 8 || boxes.size == 256) return null
        val size = getInt(offset)
        if (size !in 8..(end - offset)) return null
        boxes.add(Mp4Box(String(array(), offset + 4, 4, Charsets.ISO_8859_1), offset + 8, offset + size))
        offset += size
    }
    return boxes
}

private fun ByteBuffer.children(box: Mp4Box, skip: Int = 0): List<Mp4Box>? =
    if (skip > box.length) null else boxes(box.body + skip, box.end)

private fun List<Mp4Box>.one(type: String) = singleOrNull { it.type == type }
private fun ByteBuffer.u32(offset: Int) = getInt(offset).toLong() and 0xffffffffL

internal fun mp4Timing(raw: ByteArray): Mp4Timing? {
    if (raw.size !in 16..MaxVideoOriginalBytes) return null
    val data = ByteBuffer.wrap(raw)
    val file = data.boxes(0, raw.size) ?: return null
    val type = file.one("ftyp") ?: return null
    if (file.firstOrNull() != type || !data.acceptsBrands(type) || file.any { it.type == "moof" }) return null
    if ((file.one("mdat")?.length ?: 0) == 0) return null
    val movie = data.children(file.one("moov") ?: return null) ?: return null
    if (movie.any { it.type == "mvex" }) return null
    val movieClock = data.clock(movie.one("mvhd") ?: return null) ?: return null
    val track = data.children(movie.one("trak") ?: return null) ?: return null
    if (!data.identityEdit(track, movieClock.ticks)) return null
    val media = data.children(track.one("mdia") ?: return null) ?: return null
    val mediaClock = data.clock(media.one("mdhd") ?: return null) ?: return null
    val handler = media.one("hdlr") ?: return null
    if (handler.length < 12 || data.getInt(handler.body + 8) != 0x76696465) return null // vide
    val info = data.children(media.one("minf") ?: return null) ?: return null
    if (!data.hasLocalAvcEntry(info)) return null
    // A track's exact duration can be quantized by less than one tick in the movie header.
    if (abs(movieClock.ticks * mediaClock.scale - mediaClock.ticks * movieClock.scale) >= mediaClock.scale) return null
    return Mp4Timing(movieClock, mediaClock)
}

private val mp4Brands = setOf("isom", "iso2", "mp41", "mp42", "iso6")

private fun ByteBuffer.acceptsBrands(type: Mp4Box): Boolean {
    if (type.length !in 8..4088 || type.length % 4 != 0) return false
    fun brand(offset: Int) = String(array(), offset, 4, Charsets.ISO_8859_1)
    return brand(type.body) in mp4Brands || (type.body + 8 until type.end step 4).any { brand(it) in mp4Brands }
}

private fun ByteBuffer.clock(header: Mp4Box): Mp4Clock? {
    if (header.length < 20) return null
    val version = get(header.body).toInt()
    if (version !in 0..1 || (version == 1 && header.length < 32)) return null
    val offset = header.body + if (version == 0) 12 else 20
    val scale = u32(offset)
    val ticks = if (version == 0) u32(offset + 4) else getLong(offset + 4)
    // Milliseconds are on the media clock grid. A neighboring tick is at least one microsecond away.
    if (scale !in 1000..1_000_000 || scale % 1000 != 0L || ticks !in 1..120L * scale) return null
    return Mp4Clock(scale, ticks)
}

private fun ByteBuffer.identityEdit(track: List<Mp4Box>, movieTicks: Long): Boolean {
    if (track.none { it.type == "edts" }) return true
    val edits = children(track.one("edts") ?: return false) ?: return false
    val list = edits.one("elst") ?: return false
    val at = list.body
    if (list.length < 20 || getInt(at + 4) != 1) return false
    return when (getInt(at)) {
        0 -> list.length == 20 && u32(at + 8) == movieTicks && getInt(at + 12) == 0 && getInt(at + 16) == 0x10000
        0x01000000 -> list.length == 28 && getLong(at + 8) == movieTicks && getLong(at + 16) == 0L && getInt(at + 24) == 0x10000
        else -> false
    }
}

private fun ByteBuffer.hasLocalAvcEntry(info: List<Mp4Box>): Boolean {
    val data = children(info.one("dinf") ?: return false) ?: return false
    val references = data.one("dref") ?: return false
    if (references.length != 20 || getInt(references.body) != 0 || getInt(references.body + 4) != 1) return false
    val url = children(references, 8)?.singleOrNull() ?: return false
    if (url.type != "url " || url.length != 4 || getInt(url.body) != 1) return false
    val table = children(info.one("stbl") ?: return false) ?: return false
    val descriptions = table.one("stsd") ?: return false
    if (descriptions.length < 16 || getInt(descriptions.body) != 0 || getInt(descriptions.body + 4) != 1) return false
    val avc = children(descriptions, 8)?.singleOrNull() ?: return false
    if (avc.type != "avc1" || avc.length < 78 || getShort(avc.body + 6).toInt() != 1 ||
        !boundedVideoSize(getShort(avc.body + 24).toInt(), getShort(avc.body + 26).toInt())) return false
    val config = children(avc, 78)?.one("avcC") ?: return false
    return config.length >= 7 && get(config.body).toInt() == 1
}

internal fun boundedVideoSize(width: Int, height: Int) =
    width in 1..4096 && height in 1..4096 && width * height <= 4096 * 2160
