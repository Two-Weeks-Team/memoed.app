package dev.memoed.coreproof

import org.junit.Assert.*
import org.junit.Test

class ProofStatusTest {
    @Test fun subscriptionReplaysCompletionAndQueuedUiReadsLatest() {
        ProofStatus.update("Ended before subscribe")
        val queued=mutableListOf<()->Unit>();val rendered=mutableListOf<String>()
        val close=ProofStatus.subscribe { queued += {rendered += ProofStatus.current} }
        ProofStatus.update("Running");ProofStatus.update("Ended after subscribe")
        queued.forEach {it()};close()
        assertTrue(rendered.isNotEmpty());assertTrue(rendered.all {it=="Ended after subscribe"})
    }
    @Test fun destroyingOlderActivityCannotUnsubscribeItsReplacement() {
        val oldClose=ProofStatus.subscribe {}
        var notifications=0;val newClose=ProofStatus.subscribe {notifications++}
        oldClose();ProofStatus.update("Ended")
        assertEquals(2,notifications);newClose();ProofStatus.update("No observer")
        assertEquals(2,notifications)
    }
}
