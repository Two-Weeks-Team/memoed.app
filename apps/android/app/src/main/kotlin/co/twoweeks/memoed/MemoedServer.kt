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
import java.nio.charset.CharacterCodingException
import java.security.MessageDigest
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/** The Memoed server requests used by enrollment and Sync; [MemoedServer] is the HTTP implementation. */
internal interface MemoedServerApi {
    /** The origin requests go to; a registration records it as its `authorityOrigin`. */
    val origin: URI

    /** POSTs a JSON command and returns its `result` object. */
    suspend fun post(path: String, command: JSONObject, credentials: MemoedServer.Credentials,
        headers: Map<String, String> = emptyMap(), maxResponseBytes: Int = 65_536): JSONObject

    /** Uploads an original's bytes (`POST /v0/sync-original`). */
    suspend fun upload(headers: Map<String, String>, bytes: ByteArray, credentials: MemoedServer.Credentials): JSONObject

    /** Downloads an original (`GET /v0/sync-original`) and checks its size and SHA-256 before returning it. */
    suspend fun download(headers: Map<String, String>, expectedSha256: String, maxBytes: Int,
        credentials: MemoedServer.Credentials): MemoedServer.Download
}

/**
 * HTTP connection to the Memoed server for owner-only authority routes (device enrollment) and account Sync.
 * Production uses [https]. The debug source set adds a factory for a cleartext loopback origin
 * (`http://127.0.0.1:<port>`, reached through `adb reverse`) for a local synthetic server; nothing else is accepted.
 * Release builds have no network security config, so the platform refuses cleartext there even if such an origin
 * were constructed.
 */
internal class MemoedServer internal constructor(override val origin: URI) : MemoedServerApi {
    init {
        require(AndroidVoiceAuthority.isHttpsOrigin(origin) || isLoopbackHttp(origin)) { "SERVER_ORIGIN" }
    }

    data class Credentials(val idToken: String, val appCheck: String) {
        override fun toString() = "Credentials(idToken=<redacted>, appCheck=<redacted>)"
    }

    /** A non-200 reply; [code] is the server's `error` value, or a local code when the error body is unusable. */
    class Failure(val status: Int, val code: String) : IllegalStateException("SERVER_$status:$code")

    class Download(val bytes: ByteArray, val sha256: String, val mime: String)

    override suspend fun post(path: String, command: JSONObject, credentials: Credentials,
        headers: Map<String, String>, maxResponseBytes: Int): JSONObject {
        require(path in JSON_PATHS)
        val body = command.toString().encodeToByteArray()
        require(body.size <= MAX_JSON_BODY)
        val text = exchange(path, "POST", credentials, headers + ("Content-Type" to "application/json"), body) { status, stream, _ ->
            if (status != 200) throw failure(status, stream)
            readBounded(stream, maxResponseBytes).decodeToString(throwOnInvalidSequence = true)
        }
        return JSONObject(text).getJSONObject("result")
    }

    override suspend fun upload(headers: Map<String, String>, bytes: ByteArray, credentials: Credentials): JSONObject {
        require(bytes.isNotEmpty())
        val text = exchange(ORIGINAL_PATH, "POST", credentials,
            headers + ("Content-Type" to "application/octet-stream"), bytes) { status, stream, _ ->
            if (status != 200) throw failure(status, stream)
            readBounded(stream, 65_536).decodeToString(throwOnInvalidSequence = true)
        }
        return JSONObject(text).getJSONObject("result")
    }

    override suspend fun download(headers: Map<String, String>, expectedSha256: String, maxBytes: Int,
        credentials: Credentials): Download = exchange(ORIGINAL_PATH, "GET", credentials, headers, null) { status, stream, reply ->
        if (status != 200) throw failure(status, stream)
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
        const val MAX_ERROR_BYTES = 65_536
        const val ERROR_BODY_TOO_LARGE = "error_body_too_large"
        const val ERROR_BODY_NOT_UTF8 = "error_body_not_utf8"

        /** The production origin, for example `https://api.memoed.app`. */
        fun https(origin: URI): MemoedServer {
            require(AndroidVoiceAuthority.isHttpsOrigin(origin)) { "SERVER_ORIGIN" }
            return MemoedServer(URI(origin.scheme, null, origin.host, origin.port, null, null, null))
        }

        /** `http://127.0.0.1:<port>` exactly: the only cleartext origin, used by the debug harness. */
        fun isLoopbackHttp(origin: URI): Boolean =
            origin.scheme == "http" && origin.host == "127.0.0.1" && origin.port in 1024..65_535 &&
                origin.rawUserInfo == null && origin.rawQuery == null && origin.rawFragment == null &&
                origin.rawPath.orEmpty() in setOf("", "/")

        /**
         * The [Failure] for a non-200 reply. An error body is read up to [MAX_ERROR_BYTES]; a larger or non-UTF-8
         * body, or one without a string `error`, still becomes a [Failure] with a local code, so callers that branch
         * on the status see every server refusal the same way.
         */
        internal fun failure(status: Int, stream: InputStream): Failure {
            val bytes = try {
                readBounded(stream, MAX_ERROR_BYTES)
            } catch (_: ResponseTooLarge) {
                return Failure(status, ERROR_BODY_TOO_LARGE)
            }
            val text = try {
                bytes.decodeToString(throwOnInvalidSequence = true)
            } catch (_: CharacterCodingException) {
                return Failure(status, ERROR_BODY_NOT_UTF8)
            }
            val code = runCatching { JSONObject(text).getString("error") }.getOrNull()
            return Failure(status, code?.takeIf { it.isNotEmpty() && it.length <= 128 } ?: "unknown")
        }

        fun sha256Hex(bytes: ByteArray): String =
            MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it.toInt() and 0xff) }

        private class ResponseTooLarge : IllegalStateException("SERVER_RESPONSE_TOO_LARGE")

        private fun readBounded(stream: InputStream, limit: Int): ByteArray {
            val output = ByteArrayOutputStream()
            val buffer = ByteArray(16_384)
            while (true) {
                val count = stream.read(buffer)
                if (count < 0) break
                output.write(buffer, 0, count)
                if (output.size() > limit) throw ResponseTooLarge()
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
