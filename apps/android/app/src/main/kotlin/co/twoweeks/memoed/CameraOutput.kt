package co.twoweeks.memoed

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Binder
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.Process
import android.provider.MediaStore
import androidx.core.content.FileProvider
import java.io.File
import java.io.OutputStream
import java.util.UUID

private const val CAMERA_URI_GRANTS = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

class CameraOutputProvider : FileProvider() {
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor? {
        if (Binder.getCallingUid() != Process.myUid()) {
            val segments = uri.pathSegments
            val target = if (segments.size == 2 && segments.first() == "capture") {
                CameraOutput.fromFileName(segments.last())
            } else null
            val allowed = when (target?.kind) {
                MediaKind.PHOTO -> mode in setOf("w", "wt", "wa")
                MediaKind.VIDEO -> mode in setOf("w", "wt", "wa", "r", "rw")
                else -> false
            }
            if (!allowed) throw SecurityException("Unsupported camera output access")
        }
        return super.openFile(uri, mode)
    }
}

internal class CameraOutput private constructor(val id: String, val kind: MediaKind) {
    val fileName get() = id + if (kind == MediaKind.PHOTO) ".jpg" else ".mp4"

    private fun file(context: Context) = File(directory(context), fileName)

    private fun uri(context: Context) = uriForFile(context, file(context))

    fun intent(context: Context): Intent {
        val output = uri(context)
        return Intent(if (kind == MediaKind.PHOTO) MediaStore.ACTION_IMAGE_CAPTURE else MediaStore.ACTION_VIDEO_CAPTURE)
            .addFlags(grantFlags())
            .putExtra(MediaStore.EXTRA_OUTPUT, output)
            .apply {
                clipData = ClipData.newRawUri("camera output", output)
                if (kind == MediaKind.VIDEO) putExtra(MediaStore.EXTRA_SIZE_LIMIT, MAX_MEDIA_BYTES.toLong())
            }
    }

    fun revoke(context: Context) {
        context.revokeUriPermission(uri(context), CAMERA_URI_GRANTS)
    }

    private fun grantFlags() = if (kind == MediaKind.VIDEO) CAMERA_URI_GRANTS else Intent.FLAG_GRANT_WRITE_URI_PERMISSION

    fun discard(context: Context) {
        discardFile(context, file(context))
    }

    fun copyTo(context: Context, output: OutputStream) {
        val file = file(context)
        check(file.isFile && file.length() in 1L..MAX_MEDIA_BYTES.toLong()) { "INVALID_CAMERA_SIZE" }
        file.inputStream().use { input ->
            val valid = when (kind) {
                MediaKind.PHOTO -> BitmapFactory.Options().apply {
                    inJustDecodeBounds = true
                    BitmapFactory.decodeFileDescriptor(input.fd, null, this)
                }.let { it.outWidth > 0 && it.outHeight > 0 }
                MediaKind.VIDEO -> {
                    val reader = MediaMetadataRetriever()
                    try {
                        reader.setDataSource(input.fd)
                        reader.extractMetadata(MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO) == "yes"
                    } finally {
                        reader.release()
                    }
                }
                MediaKind.AUDIO -> false
            }
            check(valid) { "INVALID_CAMERA_FORMAT" }
            input.channel.position(0)
            input.copyTo(output)
        }
    }

    fun state() = Bundle().apply {
        putString("id", id)
        putString("kind", kind.wire)
    }

    companion object {
        private fun uriForFile(context: Context, file: File) =
            FileProvider.getUriForFile(context, "${context.packageName}.camera-output", file)

        fun discardFile(context: Context, file: File) {
            runCatching {
                context.revokeUriPermission(uriForFile(context, file), CAMERA_URI_GRANTS)
            }
            file.delete()
        }

        fun directory(context: Context) = File(context.cacheDir, "camera-output")

        fun create(context: Context, kind: MediaKind): CameraOutput {
            require(kind == MediaKind.PHOTO || kind == MediaKind.VIDEO)
            val output = CameraOutput(UUID.randomUUID().toString(), kind)
            val folder = directory(context)
            check(folder.isDirectory || folder.mkdir())
            check(output.file(context).createNewFile())
            return output
        }

        fun restore(state: Bundle?): CameraOutput? {
            val id = state?.getString("id") ?: return null
            val kind = when (state.getString("kind")) {
                MediaKind.PHOTO.wire -> MediaKind.PHOTO
                MediaKind.VIDEO.wire -> MediaKind.VIDEO
                else -> return null
            }
            return identified(id, kind)
        }

        fun fromFileName(name: String): CameraOutput? = when {
            name.endsWith(".jpg") -> identified(name.removeSuffix(".jpg"), MediaKind.PHOTO)
            name.endsWith(".mp4") -> identified(name.removeSuffix(".mp4"), MediaKind.VIDEO)
            else -> null
        }

        private fun identified(id: String, kind: MediaKind): CameraOutput? =
            if (runCatching { UUID.fromString(id).toString() }.getOrNull() == id) CameraOutput(id, kind) else null
    }
}

internal class CameraOutputs(private val context: Context) {
    private val owned = mutableSetOf<String>()

    @Synchronized
    fun create(kind: MediaKind): CameraOutput = CameraOutput.create(context, kind).also { owned.add(it.fileName) }

    @Synchronized
    fun restoreAndPrune(state: Bundle?): CameraOutput? {
        val restored = CameraOutput.restore(state)
        if (restored != null) owned.add(restored.fileName)
        CameraOutput.directory(context).listFiles()?.forEach {
            if (it.isFile && it.name !in owned) CameraOutput.discardFile(context, it)
        }
        return restored
    }

    @Synchronized
    fun release(output: CameraOutput) {
        output.discard(context)
        owned.remove(output.fileName)
    }
}
