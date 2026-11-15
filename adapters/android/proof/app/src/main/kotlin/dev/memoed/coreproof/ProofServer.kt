package dev.memoed.coreproof

import android.content.Context
import android.net.LocalServerSocket
import android.net.LocalSocket
import kotlinx.coroutines.runBlocking
import kotlin.concurrent.thread

/** Abstract-namespace LocalServerSocket reached only through `adb forward
 * tcp:<port> localabstract:dev.memoed.coreproof.runtime` (ADB-private IPC). It is not a
 * network server: nothing listens on a TCP/IP interface of the device. */
object ProofServer {
    const val SOCKET_NAME = "dev.memoed.coreproof.runtime"
    private val gate = ProofSessionGate()
    @Volatile private var started = false

    @Synchronized fun start(context: Context, status: (String) -> Unit) {
        if (started) return
        started = true
        val app = context.applicationContext
        thread(name = "memoed-proof-socket", isDaemon = true) {
            val server = try { LocalServerSocket(SOCKET_NAME) } catch (e: Exception) {
                status("Socket unavailable: " + failureType(e)); return@thread
            }
            status("Waiting for local proof connection")
            val session = ProofSession(gate, FirebaseProofRunner(app), status = status)
            val budget = ListenerBudget()
            var closedBy: String? = null
            try {
                while (closedBy == null) {
                    val socket: LocalSocket = server.accept()
                    var peerAllowed = false
                    val consumed = socket.use { s ->
                        val uid = runCatching { s.peerCredentials.uid }.getOrDefault(-1)
                        peerAllowed = uid in ALLOWED_PEER_UIDS
                        val io = LineIO(s.inputStream, s.outputStream) { ms -> s.soTimeout = ms }
                        runCatching { runBlocking { session.serve(io, uid) } }.getOrDefault(false)
                    }
                    closedBy = budget.afterConnection(consumed, peerAllowed)
                }
            } catch (e: Exception) {
                status("Socket closed: " + failureType(e))
            } finally {
                runCatching { server.close() }
            }
            if (gate.consumed) status("Proof session ended; restart the app for another run")
            else if (closedBy != null) status("Proof listener closed ($closedBy); restart the app for another run")
        }
    }
}
