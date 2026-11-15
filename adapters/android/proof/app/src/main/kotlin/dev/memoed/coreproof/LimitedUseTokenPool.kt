package dev.memoed.coreproof

import java.util.concurrent.atomic.AtomicInteger

/** RAM-only pool of independent limited-use App Check tokens issued by the parent.
 * Each token is handed out at most once (atomic index), never after the common expiry,
 * and the pool refuses duplicate input. No token text appears in toString/results. */
class LimitedUseTokenPool(tokens: List<String>, private val expiresAtMs: Long, private val clock: () -> Long) {
    private val values: Array<String>
    private val next = AtomicInteger(0)
    private val standardRefusals = AtomicInteger(0)
    private val refusals = AtomicInteger(0)

    init {
        require(tokens.isNotEmpty() && tokens.size <= ProofConfigParser.MAX_TOKENS) { "token_count" }
        require(tokens.toSet().size == tokens.size) { "duplicate_token" }
        values = tokens.toTypedArray()
    }

    sealed interface Take {
        class Issued(val token: String) : Take { override fun toString() = "Issued(REDACTED)" }
        data object Expired : Take
        data object Exhausted : Take
    }

    fun take(): Take {
        if (clock() >= expiresAtMs) { refusals.incrementAndGet(); return Take.Expired }
        val index = next.getAndIncrement()
        if (index >= values.size) { refusals.incrementAndGet(); return Take.Exhausted }
        return Take.Issued(values[index])
    }

    fun expiresAt(): Long = expiresAtMs

    /** The standard (cached, persisted) App Check path is refused on purpose. */
    fun recordStandardRefusal() { standardRefusals.incrementAndGet() }

    /** Counts only. */
    fun stats(): Map<String, Any?> = linkedMapOf(
        "limitedUseTokensProvided" to values.size.toLong(),
        "limitedUseTokensIssued" to minOf(next.get(), values.size).toLong(),
        "limitedUseRefusals" to refusals.get().toLong(),
        "standardTokenRequestsRefused" to standardRefusals.get().toLong(),
    )

    override fun toString() = "LimitedUseTokenPool(size=${values.size}, tokens=REDACTED)"

    companion object {
        const val STANDARD_TOKEN_DISABLED = "standard_app_check_token_disabled"
        const val EXPIRED = "limited_use_token_expired"
        const val EXHAUSTED = "limited_use_token_pool_exhausted"
    }
}
