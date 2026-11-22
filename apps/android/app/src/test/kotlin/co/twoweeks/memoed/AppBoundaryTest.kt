package co.twoweeks.memoed

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppBoundaryTest {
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
}
