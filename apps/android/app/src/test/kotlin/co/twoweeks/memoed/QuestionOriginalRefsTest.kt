package co.twoweeks.memoed

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

class QuestionOriginalRefsTest {
    @Test
    fun conflictingActuallyReadOriginalRemainsOpenableBesideTheFocusedAnswer() {
        val artifact = """{"answer":{"sources":[{"originalId":"host","revision":2},{"originalId":"voice","revision":2}]},
            "explainPacket":{"cards":[
                {"source":{"originalId":"old-correction","revision":3},"holdReason":"matching_records_differ","evidence":{}},
                {"source":{"originalId":"host","revision":2},"holdReason":"matching_records_differ","evidence":{}}]},
            "readResults":[{"records":[{"original":{"id":"old-correction"},"revision":3},{"original":{"id":"host"},"revision":2}]}]}"""
        val refs = checkNotNull(questionOriginalRefs(artifact))
        assertEquals(listOf("host", "voice", "old-correction"), (0 until refs.length()).map { refs.getJSONObject(it).getString("originalId") })
        assertEquals(3, refs.getJSONObject(2).getLong("revision"))
    }

    @Test
    fun unreadOrDifferentRevisionConflictCardDoesNotAddAnOriginal() {
        val artifact = JSONObject("""{"answer":{"sources":[{"originalId":"host","revision":2}]},
            "explainPacket":{"cards":[{"source":{"originalId":"foreign","revision":3},"holdReason":"matching_records_differ","evidence":{}}]},
            "readResults":[{"records":[{"original":{"id":"foreign"},"revision":2}]}]}""")
        assertEquals(1, questionOriginalRefs(artifact.toString())!!.length())
    }
}
