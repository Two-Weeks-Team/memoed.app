package co.twoweeks.memoed

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Schedules only sources observed at the normal save boundary. Core owns durable runs and reservations. */
internal class AutomaticMediaAnalysis(
    private val scope: CoroutineScope,
    private val loadChoice: () -> Choice,
    private val saveChoice: (Choice) -> Unit,
    loadPending: () -> List<Item> = { emptyList() },
    private val savePending: (List<Item>) -> Unit = {},
    private val hasRecordedRun: suspend (Item) -> Boolean? = { null },
    private val online: () -> Boolean = { true },
    private val analyze: suspend (Item, Permit) -> Status,
) {
    enum class Choice { UNDECIDED, ENABLED, DISABLED }
    enum class Status { NEEDS_CONSENT, DISABLED, WAITING_CLOUD, WAITING_NETWORK, RUNNING, COMPLETE, FAILED, UNSUPPORTED }
    data class Item(val id: String, val generation: Long, val locale: String)
    data class Update(val item: Item, val status: Status)
    data class Snapshot(
        val latest: Update? = null,
        val active: Item? = null,
        val lastFinished: Update? = null,
        val completionRevision: Long = 0,
    ) {
        fun statusFor(id: String): Status? = when {
            active?.id == id -> Status.RUNNING
            latest?.item?.id == id -> latest.status
            lastFinished?.item?.id == id -> lastFinished.status
            else -> null
        }
    }

    private val lock = Any()
    private val pending = linkedMapOf<Pair<String, Long>, Item>()
    private val waitingThisWake = mutableSetOf<Pair<String, Long>>()
    private var choice = loadChoice()
    private var revision = 0L
    private var wake = 0L
    private var running = false
    private val updates = MutableStateFlow(Snapshot(latest = loadPending()
        .let {
            when (choice) {
                Choice.ENABLED -> it
                Choice.UNDECIDED -> it.takeLast(1)
                Choice.DISABLED -> emptyList()
            }
        }
        .onEach { pending[it.id to it.generation] = it }
        .lastOrNull()?.let { Update(it, waitingStatus()) }))
    val state = updates.asStateFlow()

    inner class Permit internal constructor(private val item: Item, private val revision: Long) {
        var began = false
            private set

        fun <T> use(action: () -> T): T = synchronized(lock) {
            check(choice == Choice.ENABLED && revision == this@AutomaticMediaAnalysis.revision) { "AUTO_MEDIA_REVOKED" }
            action()
        }
        fun started() = use {
            began = true
            updates.value = updates.value.copy(active = item)
            publish(item, Status.RUNNING)
        }
    }

    fun saved(item: Item) = synchronized(lock) {
        if (choice == Choice.DISABLED) {
            updates.value = updates.value.copy(latest = Update(item, Status.DISABLED))
            return@synchronized
        }
        val key = item.id to item.generation
        if (key !in pending && updates.value.latest?.item?.let { it.id to it.generation } != key) {
            val next = if (choice == Choice.UNDECIDED) listOf(item) else pending.values + item
            try {
                savePending(next)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                updates.value = updates.value.copy(latest = Update(item, Status.FAILED))
                return@synchronized
            }
            if (choice == Choice.UNDECIDED) pending.clear()
            pending[key] = item
            updates.value = updates.value.copy(latest = Update(item, waitingStatus()))
        }
        schedule()
    }

    fun choose(value: Choice) = synchronized(lock) {
        if (choice != value) {
            // Clear revoked or legacy OFF-period markers before persisting a new grant.
            if (choice == Choice.DISABLED || value == Choice.DISABLED) {
                pending.clear()
                savePending(emptyList())
            }
            saveChoice(value)
            choice = value
            revision++
            val item = if (value == Choice.DISABLED) updates.value.latest?.item else pending.values.lastOrNull()
            item?.let { publish(it, waitingStatus()) }
        }
        resumeLocked()
    }

    fun cloudRevoked() = synchronized(lock) {
        revision++
        pending.values.lastOrNull()?.let { publish(it, waitingStatus()) }
    }

    fun resume() = synchronized(lock) { resumeLocked() }

    private fun resumeLocked() {
        wake++
        waitingThisWake.clear()
        schedule()
    }

    private fun waitingStatus() = when (choice) {
        Choice.UNDECIDED -> Status.NEEDS_CONSENT
        Choice.DISABLED -> Status.DISABLED
        Choice.ENABLED -> Status.WAITING_CLOUD
    }

    private fun publish(item: Item, status: Status) {
        if (updates.value.latest?.item == item) updates.value = updates.value.copy(latest = Update(item, status))
    }

    private fun schedule() {
        if (running || choice != Choice.ENABLED) return
        val item = pending.values.firstOrNull { (it.id to it.generation) !in waitingThisWake } ?: return
        val token = revision
        val observedWake = wake
        running = true
        scope.launch {
            val permit = Permit(item, token)
            val outcome = try {
                analyze(item, permit)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                Status.FAILED
            }
            // RUNNING is a UI marker before routing. Only a checked absence of the durable
            // pointer allows a held attempt; an unreadable pointer remains terminal.
            val unrecordedFailure = outcome == Status.FAILED && try {
                hasRecordedRun(item) == false
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            }
            val status = if (unrecordedFailure) {
                if (online()) Status.WAITING_CLOUD else Status.WAITING_NETWORK
            } else outcome
            synchronized(lock) {
                running = false
                val stillWaiting = status in setOf(Status.WAITING_CLOUD, Status.WAITING_NETWORK)
                if (!stillWaiting) {
                    pending.remove(item.id to item.generation)
                    waitingThisWake.remove(item.id to item.generation)
                    savePending(pending.values.toList())
                } else if (observedWake == wake) {
                    waitingThisWake += item.id to item.generation
                }
                val current = updates.value
                updates.value = current.copy(
                    active = null,
                    lastFinished = if (stillWaiting) current.lastFinished else Update(item, status),
                    // Stay observable even if StateFlow conflates this transition with a later wait or completion.
                    completionRevision = current.completionRevision + if (status == Status.COMPLETE) 1 else 0,
                )
                if (stillWaiting) {
                    if (token == revision) current.latest?.item?.let { publish(it, status) }
                } else if (token == revision || permit.began || status == Status.COMPLETE) publish(item, status)
                schedule()
            }
        }
    }
}
