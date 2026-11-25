package co.twoweeks.memoed

import java.net.URI

/**
 * Debug harness only: the Memoed server on the device's own loopback interface (`adb reverse`), for the local
 * synthetic authority. Release builds do not contain this factory.
 */
internal fun loopbackServer(port: Int): MemoedServer {
    require(port in 1024..65_535) { "SERVER_ORIGIN" }
    return MemoedServer(URI("http", null, "127.0.0.1", port, null, null, null))
}
