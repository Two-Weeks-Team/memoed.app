package co.twoweeks.memoed.store

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaDataSource
import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.SystemClock
import java.io.IOException
import org.json.JSONObject

data class VideoOriginalResolution(val response: String, val original: ByteArray? = null)

private const val MaxVideoSamples = 256
private const val DecodeBudgetNanos = 5_000_000_000L
private const val PollTimeoutUs = 2000L

internal fun videoTarget(raw: ByteArray, selection: Any?): JSONObject? {
    if (selection !is Int && selection !is Long) return null
    val requestedMs = (selection as Number).toLong()
    if (requestedMs !in 0 until MaxVideoDurationUs / 1000) return null
    val requestedUs = requestedMs * 1000
    val timing = mp4Timing(raw) ?: return null
    if (!timing.includes(requestedUs)) return null
    val actualUs = decodeVideoFrame(raw, timing, requestedUs) ?: return null
    return obj("kind" to "video", "mimeType" to "video/mp4", "atMs" to actualUs / 1000, "durationMs" to timing.durationMs())
}

private class MemoryVideo(private val raw: ByteArray) : MediaDataSource() {
    override fun getSize() = raw.size.toLong()
    override fun close() = Unit
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
        if (position < 0 || offset < 0 || size < 0 || size > buffer.size - offset) throw IOException("Invalid media range")
        if (size == 0) return 0
        if (position >= raw.size) return -1
        val start = position.toInt()
        val count = minOf(size, raw.size - start)
        raw.copyInto(buffer, offset, start, start + count)
        return count
    }
}

private fun decodeVideoFrame(raw: ByteArray, timing: Mp4Timing, requestedUs: Long): Long? {
    val extractor = MediaExtractor()
    try {
        extractor.setDataSource(MemoryVideo(raw))
        if (extractor.trackCount != 1) return null
        val format = extractor.getTrackFormat(0)
        if (format.getString(MediaFormat.KEY_MIME) != MediaFormat.MIMETYPE_VIDEO_AVC || !boundedVideoFormat(format) ||
            !format.containsKey(MediaFormat.KEY_DURATION)) return null
        val durationUs = format.getLong(MediaFormat.KEY_DURATION)
        if (requestedUs >= durationUs || !timing.matchesNativeDuration(durationUs)) return null
        if (format.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE) &&
            format.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) !in 1..MaxVideoOriginalBytes) return null
        extractor.selectTrack(0)
        extractor.seekTo(requestedUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        if (extractor.sampleTime !in 0..requestedUs || extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC == 0) return null

        format.setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatYUV420Flexible)
        val codec = MediaCodec.createDecoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        try {
            codec.configure(format, null, null, 0)
            codec.start()
            return readVideoFrame(extractor, codec, requestedUs)
        } finally { codec.release() }
    } catch (_: IOException) {
        return null
    } catch (_: IllegalArgumentException) {
        return null
    } catch (_: IllegalStateException) {
        return null
    } finally { extractor.release() }
}

private fun boundedVideoFormat(format: MediaFormat) =
    format.containsKey(MediaFormat.KEY_WIDTH) && format.containsKey(MediaFormat.KEY_HEIGHT) &&
        boundedVideoSize(format.getInteger(MediaFormat.KEY_WIDTH), format.getInteger(MediaFormat.KEY_HEIGHT))

private fun readVideoFrame(extractor: MediaExtractor, codec: MediaCodec, requestedUs: Long): Long? {
    val started = SystemClock.elapsedRealtimeNanos()
    val info = MediaCodec.BufferInfo()
    var queued = 0
    var decoded = 0
    var sentEnd = false
    var requestedSampleQueued = false
    while (SystemClock.elapsedRealtimeNanos() - started < DecodeBudgetNanos) {
        if (!sentEnd) {
            val inputIndex = codec.dequeueInputBuffer(PollTimeoutUs)
            if (inputIndex >= 0) {
                if (queued == MaxVideoSamples || extractor.sampleTrackIndex == -1) {
                    codec.queueInputBuffer(inputIndex, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                    sentEnd = true
                } else {
                    val pts = extractor.sampleTime
                    val unsupported = MediaExtractor.SAMPLE_FLAG_ENCRYPTED or MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME
                    if (extractor.sampleTrackIndex != 0 || pts !in 0..MaxVideoDurationUs ||
                        extractor.sampleFlags and unsupported != 0) return null
                    val input = codec.getInputBuffer(inputIndex) ?: return null
                    input.clear()
                    val bytes = extractor.readSampleData(input, 0)
                    if (bytes !in 1..minOf(input.capacity(), MaxVideoOriginalBytes)) return null
                    codec.queueInputBuffer(inputIndex, 0, bytes, pts, 0)
                    queued++
                    requestedSampleQueued = requestedSampleQueued || pts == requestedUs
                    extractor.advance()
                }
            }
        }
        val outputIndex = codec.dequeueOutputBuffer(info, PollTimeoutUs)
        if (outputIndex < 0) continue
        try {
            val hasFrame = info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0
            if (hasFrame) {
                if (++decoded > MaxVideoSamples) return null
                if (requestedSampleQueued && info.presentationTimeUs == requestedUs &&
                    boundedVideoFormat(codec.getOutputFormat(outputIndex)) && codec.getOutputBuffer(outputIndex)?.hasRemaining() == true) {
                    return info.presentationTimeUs.takeIf { SystemClock.elapsedRealtimeNanos() - started < DecodeBudgetNanos }
                }
            }
            if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return null
        } finally { codec.releaseOutputBuffer(outputIndex, false) }
    }
    return null
}
