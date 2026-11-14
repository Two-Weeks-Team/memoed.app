package dev.memoed.coreproof

import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import org.junit.Assert.*
import org.junit.Test

/** Synthetic tokens only. Verifies the RAM pool and the public AppCheckProvider contract;
 * nothing here exchanges, sends or persists a real App Check token. */
class LimitedUseTokenTest {
    private val tokens = (1..16).map { "synthetic.limited.use.%02d.not.real".format(it) }

    @Test fun concurrentTakesNeverReturnTheSameTokenTwice() {
        val pool = LimitedUseTokenPool(tokens, Long.MAX_VALUE) { 0 }
        val issued = Collections.synchronizedList(mutableListOf<String>())
        val exhausted = AtomicLong()
        val start = CountDownLatch(1)
        val workers = Executors.newFixedThreadPool(8)
        repeat(64) {
            workers.execute {
                start.await()
                when (val t = pool.take()) {
                    is LimitedUseTokenPool.Take.Issued -> issued += t.token
                    LimitedUseTokenPool.Take.Exhausted -> exhausted.incrementAndGet()
                    LimitedUseTokenPool.Take.Expired -> fail("not expired")
                }
            }
        }
        start.countDown(); workers.shutdown(); assertTrue(workers.awaitTermination(10, TimeUnit.SECONDS))
        assertEquals(16, issued.size)
        assertEquals("each token exactly once", tokens.toSet(), issued.toSet())
        assertEquals(48, exhausted.get())
        assertEquals(16L, pool.stats()["limitedUseTokensIssued"])
        assertEquals(48L, pool.stats()["limitedUseRefusals"])
    }
    @Test fun expiryAndDuplicateInputFail() {
        val now = AtomicLong(1_000)
        val pool = LimitedUseTokenPool(tokens.take(2), 2_000) { now.get() }
        assertTrue(pool.take() is LimitedUseTokenPool.Take.Issued)
        now.set(2_000)
        assertSame(LimitedUseTokenPool.Take.Expired, pool.take())
        assertEquals(1L, pool.stats()["limitedUseTokensIssued"])
        try { LimitedUseTokenPool(listOf(tokens[0], tokens[0]), 2_000) { 0 }; fail() } catch (e: IllegalArgumentException) { assertEquals("duplicate_token", e.message) }
        try { LimitedUseTokenPool(emptyList(), 2_000) { 0 }; fail() } catch (_: IllegalArgumentException) {}
    }
    @Test fun noTokenTextInToStringOrStats() {
        val pool = LimitedUseTokenPool(tokens.take(3), Long.MAX_VALUE) { 0 }
        val issued = pool.take()
        val text = listOf(pool.toString(), issued.toString(), pool.stats().toString(),
            LimitedUseAppCheckProviderFactory.provider(pool).toString()).joinToString()
        tokens.forEach { assertFalse(text.contains(it)) }
    }
    @Test fun standardTokenFailsWithAFixedErrorAndLimitedUseIssuesEachOnce() {
        val pool = LimitedUseTokenPool(tokens.take(2), Long.MAX_VALUE) { 0 }
        val provider = LimitedUseAppCheckProviderFactory.provider(pool)
        val standard = provider.token
        assertTrue(standard.isComplete); assertFalse(standard.isSuccessful)
        assertEquals(LimitedUseTokenPool.STANDARD_TOKEN_DISABLED, standard.exception?.message)
        val first = provider.limitedUseToken; val second = provider.limitedUseToken; val third = provider.limitedUseToken
        assertTrue(first.isSuccessful && second.isSuccessful)
        assertEquals(setOf(tokens[0], tokens[1]), setOf(first.result.token, second.result.token))
        assertFalse(third.isSuccessful)
        assertEquals(LimitedUseTokenPool.EXHAUSTED, third.exception?.message)
        assertFalse(first.result.toString().contains(tokens[0]))
        assertEquals(1L, pool.stats()["standardTokenRequestsRefused"])
        // The standard refusal never consumed a pooled token.
        assertEquals(2L, pool.stats()["limitedUseTokensIssued"])
    }
}
