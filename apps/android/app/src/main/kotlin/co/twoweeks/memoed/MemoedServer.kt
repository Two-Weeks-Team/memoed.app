package co.twoweeks.memoed

import com.google.android.gms.tasks.Task
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.suspendCancellableCoroutine
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.security.MessageDigest
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * HTTP connection to the Memoed server for owner-only authority routes (device enrollment) and account Sync.
 * Production uses [https]. A debug harness may name a cleartext loopback origin (`http://127.0.0.1:<port>`,
 * reached through `adb reverse`) for a local synthetic server; nothing else is accepted.
 */
internal class MemoedServer private constructor(val origin: URI) {
    data class Credentials(val idToken: String, val appCheck: String)

    /** A non-200 reply; [code] is the server's `error` value. */
    class Failure(val status: Int, val code: String) : IllegalStateException("SERVER_$status:$code")

    class Download(val bytes: ByteArray, val sha256: String, val mime: String)

    /** POSTs a JSON command and returns its `result` object. */
    suspend fun post(path: String, command: JSONObject, credentials: Credentials,
        headers: Map<String, String> = emptyMap(), maxResponseBytes: Int = 65_536): JSONObject {
        require(path in JSON_PATHS)
        val body = command.toString().encodeToByteArray()
        require(body.size <= MAX_JSON_BODY)
        val text = exchange(path, "POST", credentials, headers + ("Content-Type" to "application/json"), body) { status, stream, _ ->
            val json = readBounded(stream, maxResponseBytes).decodeToString(throwOnInvalidSequence = true)
            if (status != 200) throw Failure(status, runCatching { JSONObject(json).getString("error") }.getOrDefault("unknown"))
            json
        }
        return JSONObject(text).getJSONObject("result")
    }

    /** Uploads an original's bytes (`POST /v0/sync-original`). */
    suspend fun upload(headers: Map<String, String>, bytes: ByteArray, credentials: Credentials): JSONObject {
        require(bytes.isNotEmpty())
        val text = exchange(ORIGINAL_PATH, "POST", credentials,
            headers + ("Content-Type" to "application/octet-stream"), bytes) { status, stream, _ ->
            val json = readBounded(stream, 65_536).decodeToString(throwOnInvalidSequence = true)
            if (status != 200) throw Failure(status, runCatching { JSONObject(json).getString("error") }.getOrDefault("unknown"))
            json
        }
        return JSONObject(text).getJSONObject("result")
    }

    /** Downloads an original (`GET /v0/sync-original`) and checks its size and SHA-256 before returning it. */
    suspend fun download(headers: Map<String, String>, expectedSha256: String, maxBytes: Int,
        credentials: Credentials): Download = exchange(ORIGINAL_PATH, "GET", credentials, headers, null) { status, stream, reply ->
        if (status != 200) {
            val json = readBounded(stream, 65_536).decodeToString()
            throw Failure(status, runCatching { JSONObject(json).getString("error") }.getOrDefault("unknown"))
        }
        val bytes = readBounded(stream, maxBytes)
        val actual = sha256Hex(bytes)
        check(actual == expectedSha256 && reply.getHeaderField("x-memoed-sha256") == expectedSha256) { "SYNC_ORIGINAL_DIGEST" }
        Download(bytes, actual, reply.getHeaderField("x-memoed-original-mime").orEmpty())
    }

    private suspend fun <T> exchange(path: String, method: String, credentials: Credentials, headers: Map<String, String>,
        body: ByteArray?, read: (Int, InputStream, HttpURLConnection) -> T): T = runInterruptible(Dispatchers.IO) {
        val connection = origin.resolve(path).toURL().openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            connection.connectTimeout = 5_000
            connection.readTimeout = if (path == ORIGINAL_PATH) 60_000 else 15_000
            connection.setRequestProperty("Authorization", "Bearer ${credentials.idToken}")
            connection.setRequestProperty("X-Firebase-AppCheck", credentials.appCheck)
            for ((name, value) in headers) connection.setRequestProperty(name, value)
            if (body != null) {
                connection.doOutput = true
                connection.setFixedLengthStreamingMode(body.size)
                connection.outputStream.use { it.write(body) }
            }
            val status = connection.responseCode
            check(status in 200..599)
            val stream = (if (status == 200) connection.inputStream else connection.errorStream)
                ?: throw Failure(status, "empty")
            stream.use { read(status, it, connection) }
        } finally {
            connection.disconnect()
        }
    }

    companion object {
        const val AUTHORITY_PATH = "/v0/authority"
        const val SYNC_PATH = "/v0/sync"
        const val ORIGINAL_PATH = "/v0/sync-original"
        private val JSON_PATHS = setOf(AUTHORITY_PATH, SYNC_PATH)
        private const val MAX_JSON_BODY = 393_216

        /** The production origin, for example `https://api.memoed.app`. */
        fun https(origin: URI): MemoedServer {
            require(AndroidVoiceAuthority.isHttpsOrigin(origin)) { "SERVER_ORIGIN" }
            return MemoedServer(URI(origin.scheme, null, origin.host, origin.port, null, null, null))
        }

        /** Debug harness only: a cleartext origin on the device's own loopback interface. */
        internal fun loopback(port: Int): MemoedServer {
            require(port in 1024..65_535) { "SERVER_ORIGIN" }
            return MemoedServer(URI("http", null, "127.0.0.1", port, null, null, null))
        }

        fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

        private fun readBounded(stream: InputStream, limit: Int): ByteArray {
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(16_384)
            while (true) {
                val count = stream.read(buffer)
                if (count < 0) break
                output.write(buffer, 0, count)
                check(output.size() <= limit) { "SERVER_RESPONSE_TOO_LARGE" }
            }
            return output.toByteArray()
        }
    }
}

/** Awaits a Play services task on a coroutine. */
internal suspend fun <T> Task<T>.awaitMemoed(): T = suspendCancellableCoroutine { continuation ->
    addOnCompleteListener { completed ->
        when {
            completed.isCanceled -> continuation.cancel()
            completed.isSuccessful -> continuation.resume(completed.result)
            else -> continuation.resumeWithException(completed.exception ?: IllegalStateException("TASK_FAILED"))
        }
    }
}
