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
import java.util.concurrent.TimeUnit

class CameraOutputProvider : FileProvider() {
    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor? {
        if (Binder.getCallingUid() != Process.myUid() && mode !in setOf("w", "wt", "wa")) {
            throw SecurityException("Camera output permits only writing")
        }
        return super.openFile(uri, mode)
    }
}

internal class CameraOutput private constructor(val id: String, val kind: MediaKind) {
    private fun file(context: Context) = File(directory(context), id + if (kind == MediaKind.PHOTO) ".jpg" else ".mp4")

    private fun uri(context: Context) =
        FileProvider.getUriForFile(context, "${context.packageName}.camera-output", file(context))

    fun intent(context: Context): Intent {
        val output = uri(context)
        return Intent(if (kind == MediaKind.PHOTO) MediaStore.ACTION_IMAGE_CAPTURE else MediaStore.ACTION_VIDEO_CAPTURE)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            .putExtra(MediaStore.EXTRA_OUTPUT, output)
            .apply {
                clipData = ClipData.newRawUri("camera output", output)
                if (kind == MediaKind.VIDEO) putExtra(MediaStore.EXTRA_SIZE_LIMIT, MAX_MEDIA_BYTES.toLong())
            }
    }

    fun revoke(context: Context) {
        context.revokeUriPermission(uri(context), Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    }

    fun delete(context: Context) {
        file(context).delete()
    }

    fun discard(context: Context) {
        runCatching { revoke(context) }
        delete(context)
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
        private fun directory(context: Context) = File(context.cacheDir, "camera-output")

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
            if (runCatching { UUID.fromString(id).toString() }.getOrNull() != id) return null
            val kind = when (state.getString("kind")) {
                MediaKind.PHOTO.wire -> MediaKind.PHOTO
                MediaKind.VIDEO.wire -> MediaKind.VIDEO
                else -> return null
            }
            return CameraOutput(id, kind)
        }

        fun prune(context: Context, pending: CameraOutput?) {
            val cutoff = System.currentTimeMillis() - TimeUnit.DAYS.toMillis(1)
            directory(context).listFiles()?.filter { it.isFile && it != pending?.file(context) && it.lastModified() < cutoff }
                ?.forEach { it.delete() }
        }
    }
}
