package co.twoweeks.memoed

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class AppBoundaryTest {
    @Test
    fun olderPageFromInvalidatedTimelineCannotAppend() {
        val requests = FeedRequests()
        val older = requests.current
        val replacement = requests.invalidate()
        assertFalse(requests.isCurrent(older))
        assertTrue(requests.isCurrent(replacement))
    }

    @Test
    fun obsoleteOriginalRefusalCannotInvalidateTheReplacementTimeline() {
        val requests = FeedRequests()
        val original = requests.current
        val replacement = requests.invalidate()
        assertNull(requests.invalidateIfCurrent(original))
        assertTrue(requests.isCurrent(replacement))
        val currentRefusal = requests.invalidateIfCurrent(replacement)
        assertEquals(requests.current, currentRefusal)
        assertFalse(requests.isCurrent(replacement))
    }

    @Test
    fun acceptsMultilineNotesWithUnicodeAndChecksTheUtf8Budget() {
        assertTrue(AppServices.validNote("한국어 🏖️ e\u0301\n다음 줄"))
        assertTrue(AppServices.validNote("🌊".repeat(8_192)))
        assertFalse(AppServices.validNote("🌊".repeat(8_193)))
    }

    @Test
    fun rejectsBlankNotesAndControlCharacters() {
        assertFalse(AppServices.validNote("\n \t"))
        assertFalse(AppServices.validNote("합성\u0000메모"))
    }

    @Test
    fun recordingContainerBindsOriginalSamplesAndFormat() {
        val samples = byteArrayOf(1, 2, -3, -4)
        val wav = recordingWavHeader(samples.size) + samples
        val header = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals("RIFF", wav.decodeToString(0, 4))
        assertEquals(wav.size - 8, header.getInt(4))
        assertEquals(RECORDING_SAMPLE_RATE, header.getInt(24))
        assertEquals(samples.size, header.getInt(40))
        assertArrayEquals(samples, wav.copyOfRange(44, wav.size))
        assertTrue(runCatching { recordingWavHeader(1) }.isFailure)
    }

    @Test
    fun durationFormattingCoversZeroSecondsAndMinutes() {
        assertEquals("00:01", MemoedFormatting.durationLabel(0L))
        assertEquals("00:07", MemoedFormatting.durationLabel(7_400L))
        assertEquals("02:05", MemoedFormatting.durationLabel(125_000L))
    }
}
