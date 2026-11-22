package co.twoweeks.memoed

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaDataSource
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import co.twoweeks.memoed.store.ProtectedStore
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import java.nio.ByteOrder

internal const val MAX_MEDIA_BYTES = 16 * 1024 * 1024
internal const val RECORDING_SAMPLE_RATE = 16_000
private const val WAV_HEADER_BYTES = 44
private const val PCM_LIMIT = MAX_MEDIA_BYTES - WAV_HEADER_BYTES
private const val CHECKPOINT_BYTES = RECORDING_SAMPLE_RATE * 2

internal enum class MediaKind(val wire: String, val label: Int) {
    PHOTO("photo", R.string.media_photo),
    VIDEO("video", R.string.media_video),
    AUDIO("audio", R.string.media_audio),
}

internal object CaptureCoordinator {
    fun picker(): Intent = if (Build.VERSION.SDK_INT >= 33) {
        Intent(MediaStore.ACTION_PICK_IMAGES)
    } else {
        Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/*", "video/*"))
        }
    }

    fun selectionKind(resolver: ContentResolver, uri: Uri): MediaKind {
        require(uri.scheme == ContentResolver.SCHEME_CONTENT) { "INVALID_PICKER_URI" }
        return when (resolver.getType(uri)?.substringBefore('/')) {
            "image" -> MediaKind.PHOTO
            "video" -> MediaKind.VIDEO
            else -> error("UNSUPPORTED_MEDIA")
        }
    }
}

internal fun Context.hasMicrophone() =
    checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

@SuppressLint("MissingPermission")
internal suspend fun MemoedApplication.captureMicrophone(context: Context, stop: () -> Boolean): String? {
    if (stop() || !context.hasMicrophone()) return null
    val minimum = AudioRecord.getMinBufferSize(RECORDING_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT)
    check(minimum > 0) { "MICROPHONE_UNAVAILABLE" }
    val recorder = AudioRecord(MediaRecorder.AudioSource.MIC, RECORDING_SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, CHECKPOINT_BYTES))
    val chunk = ByteArray(CHECKPOINT_BYTES)
    val samples = ShortArray(1_600)
    var used = 0
    var total = 0
    var draft: co.twoweeks.memoed.store.ProtectedStore.RecordingDraft? = null
    var saved: String? = null
    suspend fun checkpoint() {
        if (used == 0) return
        val data = chunk.copyOf(used)
        try { useStore { appendRecording(checkNotNull(draft), data) } } finally { data.fill(0) }
        total += used
        used = 0
    }
    try {
        check(recorder.state == AudioRecord.STATE_INITIALIZED) { "MICROPHONE_UNAVAILABLE" }
        draft = useStore { beginRecording() }
        if (!stop() && context.hasMicrophone()) {
            recorder.startRecording()
            check(recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) { "MICROPHONE_UNAVAILABLE" }
            while (!stop() && context.hasMicrophone() && total + used < PCM_LIMIT) {
                if (Build.VERSION.SDK_INT >= 29 && recorder.activeRecordingConfiguration?.isClientSilenced == true) break
                val available = minOf(samples.size, (chunk.size - used) / 2, (PCM_LIMIT - total - used) / 2)
                val count = recorder.read(samples, 0, available, AudioRecord.READ_NON_BLOCKING)
                if (count < 0) {
                    if (total + used == 0) error("MICROPHONE_INTERRUPTED")
                    break
                }
                for (i in 0 until count) {
                    val value = samples[i].toInt()
                    chunk[used++] = value.toByte()
                    chunk[used++] = (value shr 8).toByte()
                }
                if (used == chunk.size) checkpoint()
                if (count == 0) delay(20)
            }
        }
    } finally {
        if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) runCatching { recorder.stop() }
        recorder.release()
        try {
            withContext(NonCancellable) {
                draft?.let {
                    checkpoint()
                    saved = useStore { finishRecording(it) }
                }
            }
        } finally {
            chunk.fill(0)
            samples.fill(0)
        }
    }
    return saved
}

internal fun recordingWavHeader(pcmBytes: Int): ByteArray {
    require(pcmBytes in 2..PCM_LIMIT && pcmBytes % 2 == 0)
    return ByteBuffer.allocate(WAV_HEADER_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        .put("RIFF".encodeToByteArray()).putInt(36 + pcmBytes).put("WAVEfmt ".encodeToByteArray())
        .putInt(16).putShort(1.toShort()).putShort(1.toShort()).putInt(RECORDING_SAMPLE_RATE)
        .putInt(RECORDING_SAMPLE_RATE * 2).putShort(2.toShort()).putShort(16.toShort())
        .put("data".encodeToByteArray()).putInt(pcmBytes).array()
}

internal class VoiceQuestionInterrupted : Exception()

@SuppressLint("MissingPermission")
internal suspend fun captureVoiceQuestion(context: Context, stop: () -> Boolean): ByteArray? {
    if (stop()) return null
    if (!context.hasMicrophone()) throw VoiceQuestionInterrupted()
    val minimum = AudioRecord.getMinBufferSize(RECORDING_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT)
    check(minimum > 0) { "MICROPHONE_UNAVAILABLE" }
    val recorder = AudioRecord(MediaRecorder.AudioSource.MIC, RECORDING_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, CHECKPOINT_BYTES))
    try {
        check(recorder.state == AudioRecord.STATE_INITIALIZED) { "MICROPHONE_UNAVAILABLE" }
        if (stop()) return null
        if (!context.hasMicrophone()) throw VoiceQuestionInterrupted()
        recorder.startRecording()
        return collectVoiceQuestion(
            stop = stop,
            interrupted = {
                !context.hasMicrophone() || recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING ||
                    (Build.VERSION.SDK_INT >= 29 && recorder.activeRecordingConfiguration?.isClientSilenced == true)
            },
            read = { samples, limit -> recorder.read(samples, 0, limit, AudioRecord.READ_NON_BLOCKING) },
        )
    } catch (_: SecurityException) {
        throw VoiceQuestionInterrupted()
    } finally {
        if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) runCatching { recorder.stop() }
        recorder.release()
    }
}

internal suspend fun collectVoiceQuestion(
    stop: () -> Boolean,
    interrupted: () -> Boolean,
    read: (ShortArray, Int) -> Int,
): ByteArray? {
    val input = ByteArray(30 * CHECKPOINT_BYTES + WAV_HEADER_BYTES)
    val samples = ShortArray(1_600)
    var used = WAV_HEADER_BYTES
    try {
        while (used < input.size) {
            if (interrupted()) throw VoiceQuestionInterrupted()
            if (stop()) break
            val count = read(samples, minOf(samples.size, (input.size - used) / 2))
            if (count < 0) throw VoiceQuestionInterrupted()
            for (i in 0 until count) {
                input[used++] = samples[i].toByte()
                input[used++] = (samples[i].toInt() shr 8).toByte()
            }
            if (count == 0) delay(20)
        }
        if (interrupted()) throw VoiceQuestionInterrupted()
        if (used == WAV_HEADER_BYTES) return null
        recordingWavHeader(used - WAV_HEADER_BYTES).copyInto(input)
        return input.copyOf(used)
    } finally {
        input.fill(0)
        samples.fill(0)
    }
}

internal class ProtectedMediaDataSource(private val reader: ProtectedStore.MediaReader) : MediaDataSource() {
    override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int =
        try { reader.readAt(position, buffer, offset, size) }
        catch (error: Exception) { throw java.io.IOException(error) }

    override fun getSize(): Long = reader.size.toLong()
    override fun close() = reader.close()
}
