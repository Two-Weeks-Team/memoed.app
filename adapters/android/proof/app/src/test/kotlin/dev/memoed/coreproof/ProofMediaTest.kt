package dev.memoed.coreproof

import java.io.RandomAccessFile
import java.nio.file.Files
import org.junit.Assert.*
import org.junit.Test

class ProofMediaTest {
    @Test fun originalBytesAreReadOnlyFromTheOwnedProofDirectory() {
        val directory = Files.createTempDirectory("memoed-proof-media-test").toFile()
        try {
            val original = byteArrayOf(0, 13, 10, 127, -1)
            directory.resolve("synthetic-reference-frame").writeBytes(original)
            val media = ProofMedia(directory)
            assertArrayEquals(original, media.resolve("{\"id\":\"synthetic-reference-frame\"}"))
            for (id in listOf("../outside", "/outside", "missing", "", "a/b")) {
                try { media.resolve("{\"id\":\"$id\"}"); fail("accepted foreign or missing media") }
                catch (_: IllegalArgumentException) { }
            }
            val large = directory.resolve("large")
            RandomAccessFile(large, "rw").use { it.setLength(10L * 1024 * 1024 + 1) }
            try { media.resolve("{\"id\":\"large\"}"); fail("accepted oversized input") }
            catch (_: IllegalArgumentException) { }
        } finally { directory.deleteRecursively() }
    }
}
