package co.twoweeks.memoed

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AutomaticMediaAnalysisTest {
    private val photo = AutomaticMediaAnalysis.Item("synthetic-photo", 1, "en")

    @Test fun savedMediaStartsAutomaticallyAfterItsFirstPermission() = runBlocking {
        var choice = AutomaticMediaAnalysis.Choice.UNDECIDED
        val invoked = CompletableDeferred<String>()
        val automation = AutomaticMediaAnalysis(this, { choice }, { choice = it }) { item, _ ->
            invoked.complete(item.id)
            AutomaticMediaAnalysis.Status.COMPLETE
        }
        automation.saved(photo)
        assertFalse(invoked.isCompleted)
        automation.choose(AutomaticMediaAnalysis.Choice.ENABLED)
        assertEquals(photo.id, withTimeout(1_000) { invoked.await() })
    }

    @Test fun pendingItemResumesWhenNetworkReturnsAndDuplicateSaveDoesNotInvokeAgain() = runBlocking {
        var network = false
        var inputs = 0
        var saved = emptyList<AutomaticMediaAnalysis.Item>()
        val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {}, savePending = { saved = it }) { _, permit ->
            if (!network) AutomaticMediaAnalysis.Status.WAITING_NETWORK else {
                permit.started()
                inputs++
                AutomaticMediaAnalysis.Status.COMPLETE
            }
        }
        automation.saved(photo)
        withTimeout(1_000) { automation.state.first { it.latest?.status == AutomaticMediaAnalysis.Status.WAITING_NETWORK } }
        assertEquals(listOf(photo), saved)
        assertEquals(0, inputs)
        network = true
        automation.resume()
        withTimeout(1_000) { automation.state.first { it.latest?.status == AutomaticMediaAnalysis.Status.COMPLETE } }
        automation.saved(photo)
        automation.resume()
        assertEquals(1, inputs)
        assertTrue(saved.isEmpty())
    }

    @Test fun revokingAndEnablingAgainCannotAuthorizeAnOldAttachment() = runBlocking {
        val started = CompletableDeferred<Unit>()
        val resume = CompletableDeferred<Unit>()
        var allowed = AutomaticMediaAnalysis.Choice.ENABLED
        var attached = false
        val automation = AutomaticMediaAnalysis(this, { allowed }, { allowed = it }) { _, permit ->
            permit.started()
            started.complete(Unit)
            resume.await()
            attached = runCatching { permit.use { true } }.getOrDefault(false)
            AutomaticMediaAnalysis.Status.FAILED
        }
        automation.saved(photo)
        withTimeout(1_000) { started.await() }
        automation.choose(AutomaticMediaAnalysis.Choice.DISABLED)
        automation.choose(AutomaticMediaAnalysis.Choice.ENABLED)
        resume.complete(Unit)
        withTimeout(1_000) { automation.state.first { it.latest?.status == AutomaticMediaAnalysis.Status.FAILED } }
        assertFalse(attached)
    }

    @Test fun offlineSavesBothResumeAfterApplicationRecreation() = runBlocking {
        val audio = AutomaticMediaAnalysis.Item("synthetic-audio", 1, "ko")
        var saved = emptyList<AutomaticMediaAnalysis.Item>()
        val offline = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
            savePending = { saved = it }) { _, _ -> AutomaticMediaAnalysis.Status.WAITING_NETWORK }
        offline.saved(photo)
        offline.saved(audio)
        withTimeout(1_000) { offline.state.first { it.latest?.status == AutomaticMediaAnalysis.Status.WAITING_NETWORK } }
        assertEquals(listOf(photo, audio), saved)
        val dispatched = mutableListOf<AutomaticMediaAnalysis.Item>()
        val restarted = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
            loadPending = { saved }) { item, _ ->
            dispatched += item
            AutomaticMediaAnalysis.Status.COMPLETE
        }
        restarted.resume()
        val settled = withTimeout(1_000) { restarted.state.first { it.latest?.status == AutomaticMediaAnalysis.Status.COMPLETE } }
        assertEquals(2L, settled.completionRevision)
        assertEquals(listOf(photo, audio), dispatched)
    }

    @Test fun earlierAnalysisCompletionRemainsObservableWhileNewerSaveWaits() = runBlocking {
        val next = AutomaticMediaAnalysis.Item("newer-audio", 1, "en")
        val entered = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {}) { item, permit ->
            if (item == photo) {
                permit.started()
                entered.complete(Unit)
                finish.await()
                AutomaticMediaAnalysis.Status.COMPLETE
            } else AutomaticMediaAnalysis.Status.WAITING_NETWORK
        }
        try {
            automation.saved(photo)
            withTimeout(1_000) { entered.await() }
            automation.saved(next)
            assertEquals(AutomaticMediaAnalysis.Status.RUNNING, automation.state.value.statusFor(photo.id))
            finish.complete(Unit)
            val waiting = withTimeout(1_000) {
                automation.state.first { it.latest?.status == AutomaticMediaAnalysis.Status.WAITING_NETWORK }
            }
            assertEquals(next, waiting.latest?.item)
            assertEquals(photo, waiting.lastFinished?.item)
            assertEquals(AutomaticMediaAnalysis.Status.COMPLETE, waiting.statusFor(photo.id))
            assertEquals(1L, waiting.completionRevision)
            // A collector that missed the intermediate completion still sees the feed refresh revision.
            assertEquals(1L, automation.state.first().completionRevision)
        } finally {
            finish.complete(Unit)
        }
    }

    @Test fun enablingInSettingsNeverSendsMediaSavedWhenAutomaticAnalysisWasDisabled() = runBlocking {
        val stopped = AutomaticMediaAnalysis.Item("saved-while-off-b", 1, "en")
        val stoppedLater = AutomaticMediaAnalysis.Item("saved-while-off-c", 1, "en")
        val newlyAllowed = AutomaticMediaAnalysis.Item("saved-after-enabling", 1, "en")
        var choice = AutomaticMediaAnalysis.Choice.UNDECIDED
        val invoked = mutableListOf<AutomaticMediaAnalysis.Item>()
        val automation = AutomaticMediaAnalysis(this, { choice }, { choice = it }) { item, _ ->
            invoked += item
            AutomaticMediaAnalysis.Status.COMPLETE
        }
        automation.saved(photo)
        automation.choose(AutomaticMediaAnalysis.Choice.DISABLED)
        automation.saved(stopped)
        automation.saved(stoppedLater)
        automation.choose(AutomaticMediaAnalysis.Choice.ENABLED)
        automation.saved(newlyAllowed)
        withTimeout(1_000) {
            automation.state.first { it.statusFor(newlyAllowed.id) == AutomaticMediaAnalysis.Status.COMPLETE }
        }
        assertEquals(listOf(newlyAllowed), invoked)
    }

    @Test fun explicitOffDropsUnstartedMediaButCloudOffKeepsTheAuthorizedSelection() = runBlocking {
        var cloud = false
        var persisted = emptyList<AutomaticMediaAnalysis.Item>()
        val observed = mutableListOf<AutomaticMediaAnalysis.Item>()
        val waiting = CompletableDeferred<Unit>()
        val next = AutomaticMediaAnalysis.Item("saved-after-regrant", 1, "en")
        val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
            savePending = { persisted = it }) { item, permit ->
            permit.use {}
            if (cloud) {
                observed += item
                AutomaticMediaAnalysis.Status.COMPLETE
            } else {
                waiting.complete(Unit)
                AutomaticMediaAnalysis.Status.WAITING_CLOUD
            }
        }
        automation.saved(photo)
        withTimeout(1_000) { waiting.await() }
        automation.cloudRevoked()
        assertEquals(listOf(photo), persisted)
        automation.choose(AutomaticMediaAnalysis.Choice.DISABLED)
        assertTrue(persisted.isEmpty())
        cloud = true
        automation.choose(AutomaticMediaAnalysis.Choice.ENABLED)
        automation.saved(next)
        withTimeout(1_000) { automation.state.first { it.statusFor(next.id) == AutomaticMediaAnalysis.Status.COMPLETE } }
        assertEquals(listOf(next), observed)
    }

    @Test fun failedPendingWriteReportsAnalysisFailureWithoutDispatchingTheSavedMedia() = runBlocking {
        val next = AutomaticMediaAnalysis.Item("next-original", 1, "en")
        var rejectWrite = true
        val invoked = mutableListOf<AutomaticMediaAnalysis.Item>()
        val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
            savePending = { if (rejectWrite) error("PENDING_WRITE_FAILED") }) { item, _ ->
            invoked += item
            AutomaticMediaAnalysis.Status.COMPLETE
        }
        assertTrue("An automatic registration failure must preserve the original save result",
            runCatching { automation.saved(photo) }.isSuccess)
        assertEquals(AutomaticMediaAnalysis.Status.FAILED, automation.state.value.statusFor(photo.id))
        rejectWrite = false
        automation.resume()
        automation.saved(next)
        withTimeout(1_000) { automation.state.first { it.statusFor(next.id) == AutomaticMediaAnalysis.Status.COMPLETE } }
        assertEquals(listOf(next), invoked)
    }

    @Test fun routeGrantAndRevisionFailuresBeforeDurableRunWaitForOneWake() = runBlocking {
        for (failure in listOf("ANALYSIS_UNCONFIGURED", "GRANT_FAILED", "AUTO_MEDIA_REVOKED")) {
            var recorded = false
            var ready = false
            var attempts = 0
            var sdkCalls = 0
            var pending = emptyList<AutomaticMediaAnalysis.Item>()
            val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
                savePending = { pending = it }, hasRecordedRun = { recorded }) { _, permit ->
                attempts++
                permit.started() // This UI marker precedes routing; it is not a durable run or SDK call.
                if (!ready) error(failure)
                recorded = true
                sdkCalls++
                AutomaticMediaAnalysis.Status.COMPLETE
            }
            automation.saved(photo)
            yield()
            assertEquals(failure, AutomaticMediaAnalysis.Status.WAITING_CLOUD, automation.state.value.statusFor(photo.id))
            assertEquals(listOf(photo), pending)
            assertEquals(1, attempts)
            assertEquals(0, sdkCalls)
            ready = true
            yield()
            assertEquals("Recovery alone does not poll or retry", 1, attempts)
            automation.resume()
            yield()
            assertEquals(AutomaticMediaAnalysis.Status.COMPLETE, automation.state.value.statusFor(photo.id))
            assertEquals(2, attempts)
            assertEquals(1, sdkCalls)
            automation.resume()
            yield()
            assertEquals(2, attempts)
            assertTrue(pending.isEmpty())
        }
    }

    @Test fun unrecordedFailureResultWaitsForNetworkButRecordedFailureNeverRetries() = runBlocking {
        for (recorded in listOf(false, true)) {
            var attempts = 0
            var pending = emptyList<AutomaticMediaAnalysis.Item>()
            val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
                savePending = { pending = it }, hasRecordedRun = { recorded }, online = { false }) { _, _ ->
                attempts++ // A durable pointer can exist even without Permit.started or an SDK dispatch.
                AutomaticMediaAnalysis.Status.FAILED
            }
            automation.saved(photo)
            yield()
            assertEquals(if (recorded) AutomaticMediaAnalysis.Status.FAILED else AutomaticMediaAnalysis.Status.WAITING_NETWORK,
                automation.state.value.statusFor(photo.id))
            assertEquals(if (recorded) emptyList() else listOf(photo), pending)
            if (recorded) {
                repeat(3) { automation.resume(); yield() }
                assertEquals(1, attempts)
            }
        }
    }

    @Test fun automaticChoiceWaitsForExplicitCloudGrantAndProceedsIfAlreadyGranted() = runBlocking {
        for (initialCloud in listOf(false, true)) {
            var cloud = initialCloud
            var choice = AutomaticMediaAnalysis.Choice.UNDECIDED
            var sdkCalls = 0
            val automation = AutomaticMediaAnalysis(this, { choice }, { choice = it }) { _, _ ->
                if (!cloud) AutomaticMediaAnalysis.Status.WAITING_CLOUD else {
                    sdkCalls++
                    AutomaticMediaAnalysis.Status.COMPLETE
                }
            }
            automation.saved(photo)
            automation.choose(AutomaticMediaAnalysis.Choice.ENABLED)
            yield()
            assertEquals(initialCloud, cloud)
            assertEquals(if (initialCloud) 1 else 0, sdkCalls)
            assertEquals(if (initialCloud) AutomaticMediaAnalysis.Status.COMPLETE else AutomaticMediaAnalysis.Status.WAITING_CLOUD,
                automation.state.value.statusFor(photo.id))
            if (!initialCloud) {
                cloud = true // Only the independent purpose decision opens this gate.
                automation.resume()
                yield()
                assertEquals(AutomaticMediaAnalysis.Status.COMPLETE, automation.state.value.statusFor(photo.id))
                assertEquals(1, sdkCalls)
            }
        }
    }

    @Test fun revokedPermitBeforeDurableCommitStaysPendingUntilAnotherWake() = runBlocking {
        var recorded = false
        var attempts = 0
        var sdkCalls = 0
        var pending = emptyList<AutomaticMediaAnalysis.Item>()
        val entered = CompletableDeferred<Unit>()
        val finishRoute = CompletableDeferred<Unit>()
        val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {},
            savePending = { pending = it }, hasRecordedRun = { recorded }) { _, permit ->
            attempts++
            if (attempts == 1) {
                permit.started()
                entered.complete(Unit)
                finishRoute.await()
                permit.use {} // Real revision rejection, before any durable commit.
            }
            recorded = true
            sdkCalls++
            AutomaticMediaAnalysis.Status.COMPLETE
        }
        automation.saved(photo)
        withTimeout(1_000) { entered.await() }
        automation.cloudRevoked()
        finishRoute.complete(Unit)
        val held = withTimeout(1_000) { automation.state.first { it.active == null } }
        assertEquals(AutomaticMediaAnalysis.Status.WAITING_CLOUD, held.statusFor(photo.id))
        assertEquals(listOf(photo), pending)
        assertEquals(0, sdkCalls)
        automation.resume()
        withTimeout(1_000) { automation.state.first { it.statusFor(photo.id) == AutomaticMediaAnalysis.Status.COMPLETE } }
        assertEquals(2, attempts)
        assertEquals(1, sdkCalls)
    }

    @Test fun duplicateSaveDoesNotRetryAHeldAttemptWithoutAConditionWake() = runBlocking {
        var attempts = 0
        val automation = AutomaticMediaAnalysis(this, { AutomaticMediaAnalysis.Choice.ENABLED }, {}) { _, _ ->
            attempts++
            AutomaticMediaAnalysis.Status.WAITING_NETWORK
        }
        automation.saved(photo)
        yield()
        assertEquals(1, attempts)
        automation.saved(photo)
        yield()
        assertEquals(1, attempts)
        automation.resume()
        yield()
        assertEquals(2, attempts)
    }
}
