package dev.memoed.coreproof

import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class JournalTest {
    private fun state(revision: Long) = "{\"state\":{\"revision\":$revision,\"pending\":{\"id\":\"run:$revision\"}},\"view\":{}}"
    @Test fun casAcceptsOnlyTheNextRevisionAndClaimsOnce() = runBlocking {
        val j = MemoryJournal()
        assertTrue(j.commit(0, state(1)))
        assertFalse("stale expected revision", j.commit(0, state(1)))
        assertFalse("skipped revision", j.commit(1, state(3)))
        assertTrue(j.commit(1, state(2)))
        assertFalse("stale claim",j.claim("run:1",1));assertFalse("foreign pending id",j.claim("run:1",2));
        assertTrue(j.claim("run:2",2)); assertFalse(j.claim("run:2",2))
    }
    @Test fun loadOutcomeMatchesExactEffectIdAndKindLatestFirst() = runBlocking {
        val j = MemoryJournal()
        j.recordOutcome("{\"id\":\"run:4\",\"kind\":\"invoke_sdk\"}", "{\"n\":1}")
        j.recordOutcome("{\"id\":\"run:4\",\"kind\":\"measure_input\"}", "{\"n\":2}")
        j.recordOutcome("{\"id\":\"run:4\",\"kind\":\"invoke_sdk\"}", "{\"n\":3}")
        assertEquals("{\"n\":3}", j.loadOutcome("run:4", "invoke_sdk"))
        assertEquals("{\"n\":2}", j.loadOutcome("run:4", "measure_input"))
        assertNull(j.loadOutcome("run:40", "invoke_sdk"))
        assertNull(j.loadOutcome("run:4", "read_tool"))
    }
}
