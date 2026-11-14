package dev.memoed.coreproof

import android.app.Activity
import android.os.Bundle
import android.widget.TextView

/** English status only: run state and result/failure type. Never config values. */
class ProofActivity : Activity() {
    private lateinit var label: TextView
    private var unsubscribe: (() -> Unit)? = null
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        label = TextView(this).apply { textSize = 18f; setPadding(48, 96, 48, 48) }
        setContentView(label)
        unsubscribe = ProofStatus.subscribe { runOnUiThread { if (!isDestroyed) render(ProofStatus.current) } }
        ProofServer.start(this) { ProofStatus.update(it) }
    }
    override fun onDestroy() { unsubscribe?.invoke(); unsubscribe = null; super.onDestroy() }
    private fun render(text: String) {
        label.text = "Memoed Core Proof\n\nSynthetic local authority/store · actual Android SDK port\n\n$text"
    }
}
