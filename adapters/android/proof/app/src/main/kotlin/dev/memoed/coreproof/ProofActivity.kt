package dev.memoed.coreproof

import android.app.Activity
import android.os.Bundle
import android.widget.TextView

/** English status only: run state and result/failure type. Never config values. */
class ProofActivity : Activity() {
    private lateinit var label: TextView
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        label = TextView(this).apply { textSize = 18f; setPadding(48, 96, 48, 48) }
        setContentView(label)
        render(ProofStatus.current)
        ProofStatus.listener = { text -> runOnUiThread { render(text) } }
        ProofServer.start(this) { ProofStatus.update(it) }
    }
    override fun onDestroy() { ProofStatus.listener = null; super.onDestroy() }
    private fun render(text: String) {
        label.text = "Memoed Core Proof\n\nSynthetic local authority/store · actual Android SDK port\n\n$text"
    }
}

object ProofStatus {
    @Volatile var current: String = "Starting"
        private set
    @Volatile var listener: ((String) -> Unit)? = null
    fun update(text: String) {
        current = text.take(160)
        listener?.invoke(current)
    }
}
