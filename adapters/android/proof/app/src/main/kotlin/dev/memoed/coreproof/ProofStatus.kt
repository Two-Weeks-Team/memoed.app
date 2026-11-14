package dev.memoed.coreproof

/** Subscribe before replay; queued UI notifications read current at render time. */
object ProofStatus {
    private val lock = Any()
    @Volatile var current: String = "Starting"
        private set
    private var listener: (() -> Unit)? = null
    fun subscribe(notify: () -> Unit): () -> Unit {
        synchronized(lock) { listener = notify }
        notify()
        return { synchronized(lock) { if (listener === notify) listener = null } }
    }
    fun update(text: String) {
        val notify = synchronized(lock) { current = text.take(160); listener }
        notify?.invoke()
    }
}
