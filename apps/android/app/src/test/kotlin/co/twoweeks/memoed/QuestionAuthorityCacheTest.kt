package co.twoweeks.memoed

import co.twoweeks.memoed.store.ProtectedStore
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Test

class QuestionAuthorityCacheTest {
    private class Fixture(voice: Boolean = false) {
        var snapshots = 0
        var elapsed = 0L
        var wallOffset = 0L
        var mutationError = false
        var duringSnapshot: (suspend () -> Unit)? = null
        val now = System.currentTimeMillis()
        val question = Questions.RouteRequest("a".repeat(64), "run-a", now + 45_000, if (voice) "{}" else null,
            requireCurrentConsent = {})
        val authority = M103QuestionAuthority(post = { _, body ->
            val operation = JSONObject(body).getString("operation")
            if (operation == "snapshot") {
                snapshots++
                val action = duringSnapshot
                duringSnapshot = null
                action?.invoke()
            } else if (mutationError) {
                return@M103QuestionAuthority JSONObject().put("error", "synthetic_failure").toString()
            }
            JSONObject().put("result", JSONObject().put("observedAtMs", System.currentTimeMillis())
                .put("serverSequence", snapshots)).toString()
        })
        val run = M103QuestionAuthority.VoiceRun(JSONObject(),
            ProtectedStore.QuestionAuthority("owner-a", 1, question.deadlineMs, question.deadlineMs, "a".repeat(64)))
        val host = M103VoiceHost(authority, "workspace-a", "requester-a", question, run, emptyMap(),
            wallClock = { System.currentTimeMillis() + wallOffset }, monotonic = { elapsed })
        suspend fun mutate() = authority.submit(JSONObject().put("operation", "register_scope"))
    }

    @Test
    fun repeatedAuthorityReadsReuseTheSameFreshServerSnapshot() = runBlocking {
        val fixture = Fixture()
        val first = fixture.host.authority()
        val second = fixture.host.authority()
        assertEquals("Core may read the same authority repeatedly without another challenge round trip", 1, fixture.snapshots)
        assertEquals(first, second)
    }

    @Test
    fun voiceAuthorityReadsKeepTheirExistingFreshSnapshotBehavior() = runBlocking {
        val fixture = Fixture(voice = true)
        fixture.host.authority()
        fixture.host.authority()
        assertEquals(2, fixture.snapshots)
    }

    @Test
    fun theFiveSecondBoundaryRequiresANewSnapshot() = runBlocking {
        val fixture = Fixture()
        val first = fixture.host.authority()
        fixture.elapsed = 4_999
        assertEquals(first, fixture.host.authority())
        fixture.elapsed = 5_000
        assertNotEquals(first, fixture.host.authority())
        assertEquals(2, fixture.snapshots)
    }

    @Test
    fun completedAndFailedCommandsBothInvalidatePriorSnapshots() = runBlocking {
        for (failed in listOf(false, true)) {
            val fixture = Fixture()
            val first = fixture.host.authority()
            fixture.host.authority()
            fixture.mutationError = failed
            val command = runCatching { fixture.mutate() }
            assertEquals(failed, command.isFailure)
            assertNotEquals(first, fixture.host.authority())
            assertEquals(2, fixture.snapshots)
        }
    }

    @Test
    fun aSnapshotSpanningACommandCannotBeReused() = runBlocking {
        val fixture = Fixture()
        fixture.duringSnapshot = { fixture.mutate() }
        fixture.host.authority()
        fixture.host.authority()
        fixture.host.authority()
        assertEquals(2, fixture.snapshots)
    }

    @Test
    fun clockRollbackAndOldServerObservationsAreNeverReused() = runBlocking {
        for (offset in listOf(-1_000L, 26_000L)) {
            val fixture = Fixture()
            fixture.host.authority()
            fixture.host.authority()
            fixture.wallOffset = offset
            fixture.host.authority()
            fixture.host.authority()
            assertEquals(3, fixture.snapshots)
        }
        val fixture = Fixture()
        fixture.host.authority()
        fixture.elapsed = -1
        fixture.host.authority()
        assertEquals(2, fixture.snapshots)
    }
}
