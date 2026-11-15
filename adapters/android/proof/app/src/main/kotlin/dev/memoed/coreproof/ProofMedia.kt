package dev.memoed.coreproof

import java.io.File
import java.io.ByteArrayOutputStream

/** Proof-only input directory populated with synthetic files by the local controller.
 * Return original bytes. The SDK port independently checks the Core manifest hash,
 * length and MIME; this resolver makes no inference or workflow decisions. */
internal class ProofMedia(private val directory: File) {
    fun resolve(handle: String): ByteArray {
        val id = (StrictJson.parse(handle) as? Map<*, *>)?.get("id") as? String
        require(id != null && id.matches(Regex("^[A-Za-z0-9_-]{1,64}$"))) { "MEDIA_ID_INVALID" }
        val file = File(directory, id)
        require(file.isFile && file.canonicalFile.parentFile == directory.canonicalFile) { "MEDIA_FILE_MISSING" }
        require(file.length() in 1..MAX_BYTES.toLong()) { "MEDIA_SIZE_INVALID" }
        val bytes = file.inputStream().use { input ->
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val count = input.read(buffer)
                if (count < 0) break
                require(output.size() + count <= MAX_BYTES) { "MEDIA_SIZE_INVALID" }
                output.write(buffer, 0, count)
            }
            output.toByteArray()
        }
        require(bytes.size in 1..MAX_BYTES) { "MEDIA_SIZE_INVALID" }
        return bytes
    }

    private companion object { const val MAX_BYTES = 10 * 1024 * 1024 }
}
