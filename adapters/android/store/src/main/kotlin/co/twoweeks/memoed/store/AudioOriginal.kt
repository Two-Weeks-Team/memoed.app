package co.twoweeks.memoed.store

import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder

data class AudioOriginalResolution(val response: String, val original: ByteArray? = null)
internal const val MaxAudioOriginalBytes = 3_840_044

/** The recorder's complete PCM WAV; offsets from model prose are never accepted. */
internal fun audioTarget(raw: ByteArray, selectedEnd: Any?): JSONObject? {
    if (raw.size !in 46..MaxAudioOriginalBytes || (raw.size - 44) % 2 != 0 || selectedEnd !is Number) return null
    val bytes = ByteBuffer.wrap(raw).order(ByteOrder.LITTLE_ENDIAN)
    fun tag(at: Int, value: String) = value.indices.all { raw[at + it] == value[it].code.toByte() }
    if (!tag(0, "RIFF") || bytes.getInt(4) != raw.size - 8 || !tag(8, "WAVE") || !tag(12, "fmt ") ||
        bytes.getInt(16) != 16 || bytes.getShort(20).toInt() != 1 || bytes.getShort(22).toInt() != 1 ||
        bytes.getInt(24) != 16_000 || bytes.getInt(28) != 32_000 || bytes.getShort(32).toInt() != 2 ||
        bytes.getShort(34).toInt() != 16 || !tag(36, "data") || bytes.getInt(40) != raw.size - 44) return null
    val duration = (raw.size - 44L + 31) / 32
    if ((selectedEnd !is Int && selectedEnd !is Long) || selectedEnd.toLong() != duration) return null
    return obj("kind" to "audio", "mimeType" to "audio/wav", "startMs" to 0, "endMs" to duration,
        "durationMs" to duration, "sampleRateHz" to 16_000, "sampleCount" to ((raw.size - 44) / 2))
}
