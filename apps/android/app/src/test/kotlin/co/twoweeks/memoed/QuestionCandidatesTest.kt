package co.twoweeks.memoed

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class QuestionCandidatesTest {
    private fun card(id: String, body: String) = AppServices.Evidence(id, body, "reference", "{}", "{}")

    // Local search is the boundary here: this in-memory index uses the same all-query-words match
    // contract. The assertions exercise recall, not a model response or an invented answer.
    private fun recall(query: String, vararg records: AppServices.Evidence): List<AppServices.Evidence> =
        selectQuestionCandidates(query) { text ->
            val terms = words(text)
            records.filter { terms.isNotEmpty() && words(it.excerpt).containsAll(terms) }.take(8)
        }

    private fun words(text: String) = Regex("[\\p{L}\\p{N}]+").findAll(text).map { it.value.lowercase() }.toSet()

    @Test
    fun recallsAudioWithSharedIdentifierWhenQuestionWordsAreAbsentFromAsr() {
        val old = card("old-correction", "Correction: Gate code: 9176. Arrival: 18:30.")
        val host = card("host", "Host message. Gate code #6384* — keypad on left post, gravel driveway past the cedars.")
        val voice = card("drive-voice", "6384 star. Gravel driveway past the cedars. Parking was difficult.")
        val unrelated = card("unrelated-voice", "A quiet driveway was a good place to park.")
        val result = recall("Airbnb gate code?", old, host, voice, unrelated)
        assertEquals(listOf("old-correction", "host", "drive-voice"), result.map { it.sourceId })
        assertEquals("Correction: Gate code: 9176. Arrival: 18:30.", result.first().excerpt)
    }

    @Test
    fun literalHitStillRecallsAnOriginalSharingTheIdentifier() {
        val host = card("host", "Entry code 6384 is on the left post.")
        val voice = card("voice", "6384 star, gravel driveway.")
        assertEquals(listOf("host", "voice"), recall("Entry code", host, voice).map { it.sourceId })
    }

    @Test
    fun commonWordsAndSmallNumbersDoNotExpandTheQuestionScope() {
        val receipt = card("receipt", "Receipt: 2 items with food on the left.")
        val unrelated = card("unrelated", "2 items with food on the left, other event.")
        assertEquals(listOf("receipt"), recall("Receipt?", receipt, unrelated).map { it.sourceId })
    }

    @Test
    fun doesNotExpandAgainFromARecalledSource() {
        val host = card("host", "Entry code 6384.")
        val voice = card("voice", "6384 driveway, parking code 7295.")
        val other = card("other", "7295 museum locker.")
        assertEquals(listOf("host", "voice"), recall("Entry code", host, voice, other).map { it.sourceId })
    }

    @Test
    fun noHitDoesNotFallBackToEverySource() {
        assertTrue(recall("Unmatched question?", card("unrelated", "parking 6384")).isEmpty())
    }

    @Test
    fun recallsASecondMediumWithTwoSharedDistinctiveWords() {
        val note = card("note", "Weekend notes: Seabright parking was a nightmare.")
        val voice = card("voice", "Parking was a nightmare near Seabright.")
        val unrelated = card("unrelated", "Weekend with parking at a different museum.")
        assertEquals(listOf("note", "voice"), recall("Weekend notes?", note, voice, unrelated).map { it.sourceId })
    }

    @Test
    fun boundedRecallKeepsPrimaryCardsAndNeverExceedsEightSources() {
        val host = card("host", "Entry code 6384.")
        val recordings = (1..12).map { card("voice-$it", "6384 star, recording $it.") }
        val result = recall("Entry code", host, *recordings.toTypedArray())
        assertEquals(8, result.size)
        assertEquals("host", result.first().sourceId)
        assertEquals(result.size, result.map { it.sourceId }.distinct().size)
    }

    @Test
    fun aSharedYearDoesNotRecallAnUnrelatedRecording() {
        for (weakNumber in listOf("2026", "2031", "20271127", "1200000")) {
            val photo = card("receipt-photo", "Juniper vet receipt $weakNumber. Total 87.")
            val note = card("personal-note", "Juniper receipt: ask vet about dosage.")
            val train = card("train-audio", "Train tickets for $weakNumber were expensive.")
            assertEquals(listOf("receipt-photo", "personal-note"),
                recall("Juniper receipt?", photo, note, train).map { it.sourceId })
        }
    }
}
