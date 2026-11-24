package co.twoweeks.memoed

import android.Manifest
import android.annotation.SuppressLint
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaDataSource
import android.media.MediaRecorder
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import co.twoweeks.memoed.store.ProtectedStore
import kotlinx.coroutines.CompletableDeferred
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
internal suspend fun MemoedApplication.captureMicrophone(context: Context, session: RecordingSession): MediaWriteResult {
    if (!context.hasMicrophone()) return MediaWriteResult(null, interrupted = true)
    val minimum = AudioRecord.getMinBufferSize(RECORDING_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT)
    check(minimum > 0) { "MICROPHONE_UNAVAILABLE" }
    val recorder = AudioRecord(MediaRecorder.AudioSource.MIC, RECORDING_SAMPLE_RATE,
        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, CHECKPOINT_BYTES))
    var draft: ProtectedStore.RecordingDraft? = null
    var saved: String? = null
    try {
        check(recorder.state == AudioRecord.STATE_INITIALIZED) { "MICROPHONE_UNAVAILABLE" }
        val activeDraft = useStore { beginRecording() }
        draft = activeDraft
        collectRecording(session, start = {
            if (context.hasMicrophone()) recorder.startRecording()
        }, stop = {
            if (recorder.recordingState == AudioRecord.RECORDSTATE_RECORDING) runCatching { recorder.stop() }
        }, interrupted = {
            !context.hasMicrophone() || recorder.recordingState != AudioRecord.RECORDSTATE_RECORDING ||
                (Build.VERSION.SDK_INT >= 29 && recorder.activeRecordingConfiguration?.isClientSilenced == true)
        }, read = { samples, count ->
            recorder.read(samples, 0, count, AudioRecord.READ_NON_BLOCKING)
        }, observeInterruption = { report ->
            if (Build.VERSION.SDK_INT >= 29) {
                val callback = object : AudioManager.AudioRecordingCallback() {
                    override fun onRecordingConfigChanged(configs: MutableList<AudioRecordingConfiguration>) {
                        report(!context.hasMicrophone() || configs.any { it.isClientSilenced })
                    }
                }
                recorder.registerAudioRecordingCallback(context.mainExecutor, callback)
                ({ recorder.unregisterAudioRecordingCallback(callback) })
            } else null
        }) { data -> useStore { appendRecording(activeDraft, data) } }
    } finally {
        recorder.release()
        withContext(NonCancellable) {
            draft?.let { saved = useStore { finishRecording(it) } }
        }
    }
    return MediaWriteResult(saved, session.wasInterrupted())
}

internal data class MediaWriteResult(val id: String?, val interrupted: Boolean = false) {
    fun status() = when {
        interrupted && id != null -> R.string.recording_interrupted_saved
        interrupted -> R.string.recording_interrupted_empty
        id == null -> R.string.recording_empty
        else -> R.string.media_saved
    }
}

internal class RecordingSession {
    private var end: Boolean? = null
    private var stopMic: (() -> Unit)? = null

    @Synchronized fun start(start: () -> Unit, stop: () -> Unit): Boolean {
        if (end != null) return false
        stopMic = stop
        start()
        return true
    }

    @Synchronized fun stop(interrupted: Boolean) {
        if (end != null) return
        end = interrupted
        val stop = stopMic
        stopMic = null
        stop?.invoke()
    }

    @Synchronized fun accept(samples: () -> Unit): Boolean {
        if (end != null) return false
        samples()
        return true
    }

    @Synchronized fun ended() = end != null
    @Synchronized fun wasInterrupted() = end == true
}

internal suspend fun collectRecording(session: RecordingSession, start: () -> Unit, stop: () -> Unit,
    interrupted: () -> Boolean, read: (ShortArray, Int) -> Int,
    observeInterruption: ((Boolean) -> Unit) -> (() -> Unit)? = { null },
    append: suspend (ByteArray) -> Unit) {
    val chunk = ByteArray(CHECKPOINT_BYTES)
    val samples = ShortArray(1_600)
    var used = 0
    var total = 0
    var unobserve: (() -> Unit)? = null
    suspend fun checkpoint() {
        if (used == 0) return
        val data = chunk.copyOf(used)
        try { append(data) } finally { data.fill(0) }
        total += used
        used = 0
    }
    try {
        val started = try {
            unobserve = observeInterruption { if (it) session.stop(interrupted = true) }
            session.start(start, stop)
        } catch (_: SecurityException) {
            session.stop(interrupted = true)
            return
        }
        if (!started) return
        while (!session.ended() && total + used < PCM_LIMIT) {
            if (interrupted()) {
                session.stop(interrupted = true)
                break
            }
            val available = minOf(samples.size, (chunk.size - used) / 2, (PCM_LIMIT - total - used) / 2)
            val count = try { read(samples, available) } catch (_: SecurityException) { -1 }
            if (count < 0 || interrupted()) {
                session.stop(interrupted = true)
                break
            }
            if (!session.accept {
                    for (i in 0 until count) {
                        val value = samples[i].toInt()
                        chunk[used++] = value.toByte()
                        chunk[used++] = (value shr 8).toByte()
                    }
                }) break
            if (used == chunk.size) checkpoint()
            if (count == 0) delay(20)
        }
    } finally {
        session.stop(interrupted = false)
        try {
            try { unobserve?.invoke() }
            finally { withContext(NonCancellable) { checkpoint() } }
        }
        finally { chunk.fill(0); samples.fill(0) }
    }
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

internal enum class VoiceQuestionEnd { SUBMIT, CANCELLED, INTERRUPTED }

internal class VoiceQuestionSession(val hold: Boolean) {
    private val decision = CompletableDeferred<VoiceQuestionEnd>()

    fun stopped() = decision.isCompleted

    @Synchronized fun finish(end: VoiceQuestionEnd) = decision.complete(end)

    @Synchronized fun whileRecording(action: () -> Unit): Boolean {
        if (stopped()) return false
        action()
        return true
    }

    fun limitReached() {
        if (!hold) finish(VoiceQuestionEnd.SUBMIT)
    }
    suspend fun awaitEnd() = decision.await()
    suspend fun endIfDecided() = if (stopped()) awaitEnd() else null
}

@SuppressLint("MissingPermission")
internal suspend fun captureVoiceQuestion(context: Context, session: VoiceQuestionSession): ByteArray? {
    if (session.stopped()) return null
    if (!context.hasMicrophone()) throw VoiceQuestionInterrupted()
    val minimum = AudioRecord.getMinBufferSize(RECORDING_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT)
    check(minimum > 0) { "MICROPHONE_UNAVAILABLE" }
    val recorder = AudioRecord(MediaRecorder.AudioSource.MIC, RECORDING_SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT, maxOf(minimum, CHECKPOINT_BYTES))
    try {
        check(recorder.state == AudioRecord.STATE_INITIALIZED) { "MICROPHONE_UNAVAILABLE" }
        if (!session.whileRecording {
                if (!context.hasMicrophone()) throw VoiceQuestionInterrupted()
                recorder.startRecording()
            }) return null
        return collectVoiceQuestion(
            session,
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
    session: VoiceQuestionSession,
    interrupted: () -> Boolean,
    onLimit: () -> Unit = session::limitReached,
    read: (ShortArray, Int) -> Int,
): ByteArray? {
    val input = ByteArray(30 * CHECKPOINT_BYTES + WAV_HEADER_BYTES)
    val samples = ShortArray(1_600)
    var used = WAV_HEADER_BYTES
    try {
        while (!session.stopped() && used < input.size) {
            if (interrupted()) throw VoiceQuestionInterrupted()
            val count = read(samples, minOf(samples.size, (input.size - used) / 2))
            if (count < 0 || interrupted()) throw VoiceQuestionInterrupted()
            if (!session.whileRecording {
                    for (i in 0 until count) {
                        input[used++] = samples[i].toByte()
                        input[used++] = (samples[i].toInt() shr 8).toByte()
                    }
                    if (used == input.size) onLimit()
                }) break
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
