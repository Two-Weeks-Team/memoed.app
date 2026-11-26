package co.twoweeks.memoed

import dev.memoed.core.MemoedFirebaseSdkPort
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test

class ForegroundModelTest {
    /**
     * The shape Firebase AI Logic On-Device 16.0.0-beta08 gives an AICore refusal: an SDK exception ("Unknown
     * exception" for codes it does not map) whose cause is the on-device error carrying AICore's message.
     */
    private fun refusal(code: Int) = IllegalStateException(
        "Unknown exception",
        RuntimeException("[ErrorCode $code] synthetic AICore refusal"),
    )

    @Test
    fun backgroundUseRefusalBecomesTheRetryablePortSignal() = runBlocking {
        val refused = refusal(30)
        try {
            foregroundOnly<Int> { throw refused }
            fail("A background refusal must not return a count")
        } catch (blocked: MemoedFirebaseSdkPort.BackgroundUseBlocked) {
            assertSame(refused, blocked.cause)
        }
    }

    @Test
    fun otherModelErrorsAndCountsPassThrough() = runBlocking {
        assertEquals(11, foregroundOnly { 11 })
        // AICore BUSY (9), NOT_AVAILABLE (8), PER_APP_BATTERY_USE_QUOTA_EXCEEDED (27), UNKNOWN (0); 300 is not 30.
        for (code in listOf(9, 8, 27, 0, 300)) {
            val other = refusal(code)
            try {
                foregroundOnly<Int> { throw other }
                fail("Error $code must not return a count")
            } catch (passed: IllegalStateException) {
                assertSame(other, passed)
            }
        }
    }

    @Test
    fun cancellationIsNeverReclassified() = runBlocking {
        val cancelled = CancellationException("[ErrorCode 30] cancelled while measuring")
        try {
            foregroundOnly<Int> { throw cancelled }
            fail("Cancellation must propagate")
        } catch (passed: CancellationException) {
            assertSame(cancelled, passed)
        }
    }
}
