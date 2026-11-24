package co.twoweeks.memoed

import com.google.mlkit.genai.common.GenAiException
import dev.memoed.core.MemoedFirebaseSdkPort
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test

class ForegroundModelTest {
    private fun refusal(code: Int) = GenAiException("[ErrorCode $code] synthetic AICore refusal", null, code)

    @Test
    fun backgroundUseRefusalBecomesTheRetryablePortSignal() = runBlocking {
        val refused = refusal(GenAiException.ErrorCode.BACKGROUND_USE_BLOCKED)
        try {
            foregroundOnly<Int> { throw refused }
            fail("A background refusal must not return a count")
        } catch (blocked: MemoedFirebaseSdkPort.BackgroundUseBlocked) {
            assertSame(refused, blocked.cause)
        }
    }

    @Test
    fun otherModelErrorsAndCountsPassThrough() = runBlocking {
        assertEquals(30, GenAiException.ErrorCode.BACKGROUND_USE_BLOCKED)
        assertEquals(11, foregroundOnly { 11 })
        for (code in listOf(GenAiException.ErrorCode.BUSY, GenAiException.ErrorCode.NOT_AVAILABLE,
            GenAiException.ErrorCode.PER_APP_BATTERY_USE_QUOTA_EXCEEDED, GenAiException.ErrorCode.UNKNOWN)) {
            val other = refusal(code)
            try {
                foregroundOnly<Int> { throw other }
                fail("Error $code must not return a count")
            } catch (passed: GenAiException) {
                assertSame(other, passed)
            }
        }
    }
}
