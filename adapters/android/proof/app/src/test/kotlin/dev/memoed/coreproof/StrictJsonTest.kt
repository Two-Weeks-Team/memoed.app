package dev.memoed.coreproof

import org.junit.Assert.*
import org.junit.Test

class StrictJsonTest {
    private fun rejects(text: String, code: String) {
        try { StrictJson.parse(text); fail("accepted: $text") } catch (e: JsonSyntaxError) { assertEquals(code, e.code) }
    }
    @Test fun roundTripsEscapesAndIntegers() {
        val v = StrictJson.parse("""{"a":"x\"\\\/\n\u0001é","b":[-1,0,9007199254740991,true,null]}""")
        val again = StrictJson.parse(StrictJson.write(v))
        assertEquals(v, again)
        assertEquals("x\"\\/\n\u0001é", (v as Map<*, *>)["a"])
    }
    @Test fun rejectsLenientOrAmbiguousJson() {
        rejects("""{"a":1,"a":2}""", "duplicate_key")
        rejects("""{"a":1.5}""", "non_integer")
        rejects("""{"a":1e3}""", "non_integer")
        rejects("""{"a":1} x""", "trailing_data")
        rejects("""{'a':1}""", "object_key")
        rejects("""{a:1}""", "object_key")
        rejects("""{"a":01}""", "number")
        rejects("{\"a\":\"\u0001\"}", "control_character")
        rejects("""{"a":99999999999999999999}""", "number_range")
        rejects("[".repeat(60) + "]".repeat(60), "depth")
    }
    @Test fun errorCodesNeverContainInput() {
        try { StrictJson.parse("""{"secret":"${TestFixtures.FAKE_TOKEN}" """) ; fail() } catch (e: JsonSyntaxError) {
            assertFalse(e.message!!.contains(TestFixtures.FAKE_TOKEN))
        }
    }
    @Test fun unicodeEscapesRequireExactlyFourHexDigits() {
        // Kotlin's toIntOrNull(16) accepts a sign; RFC 8259 allows only hex digits.
        for (escape in listOf("\\u+041", "\\u-041", "\\u-000", "\\u 041", "\\u004", "\\u00g1")) {
            rejects("{\"a\":\"" + escape + "\"}", "escape")
        }
        assertEquals("A\u00ff\uFFFF", (StrictJson.parse("{\"a\":\"\\u0041\\u00FF\\uffff\"}") as Map<*, *>)["a"])
    }
}
