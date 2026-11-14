package dev.memoed.coreproof

import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction

/** Rejection codes are fixed identifiers; they never echo any config value. */
class ConfigRejected(val code: String) : Exception(code) {
    override fun fillInStackTrace(): Throwable = this
}

/** RAM-only proof configuration. toString() is redacted so secrets cannot reach
 * logs, UI text or socket responses by accident. */
class ProofConfig internal constructor(
    val apiKey: String,
    val appId: String,
    val projectId: String,
    val projectNumber: String,
    /** Independent limited-use App Check tokens; each may be served once. */
    val appCheckTokens: List<String>,
    val appCheckExpiresAtMs: Long,
    val stopAtMs: Long,
    val sessionId: String,
    val specJson: String,
    val configurationJson: String,
    val sdkVersion: String,
    val absoluteDeadlineMs: Long,
) {
    override fun toString() = "ProofConfig(session=$sessionId, sdk=$sdkVersion, secrets=REDACTED)"
}

object ProofConfigParser {
    const val MAX_BYTES = 64 * 1024
    /** A debug-attested App Check token is expected to be short-lived. */
    const val MAX_TOKEN_HORIZON_MS = 60 * 60 * 1000L
    const val MAX_RUN_HORIZON_MS = 60 * 60 * 1000L
    val STABLE_CLOUD = "18.2.0"
    val LOCAL_BETA = "18.2.0+ondevice16.0.0-beta08"
    const val MAX_TOKENS = 16
    private val KEYS = setOf("apiKey", "appId", "projectId", "projectNumber", "appCheckTokens",
        "appCheckExpiresAtMs", "stopAtMs", "fixture", "sessionId")
    private val API_KEY = Regex("^[A-Za-z0-9_-]{20,128}$")
    private val APP_ID = Regex("^1:([0-9]{1,20}):android:[0-9a-f]{8,64}$")
    private val PROJECT_ID = Regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$")
    private val PROJECT_NUMBER = Regex("^[0-9]{1,20}$")
    private val TOKEN = Regex("^[A-Za-z0-9._-]{16,8192}$")
    private val SESSION = Regex("^[A-Za-z0-9._:-]{1,64}$")

    /** Validates everything before any Firebase/SDK object can be created. */
    fun parse(bytes: ByteArray, nowMs: Long): ProofConfig {
        if (bytes.isEmpty() || bytes.size > MAX_BYTES) throw ConfigRejected("config_size")
        val text = try {
            Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: Exception) { throw ConfigRejected("config_encoding") }
        val root = try { StrictJson.parse(text) } catch (_: JsonSyntaxError) { throw ConfigRejected("config_json") }
        if (root !is Map<*, *>) throw ConfigRejected("config_shape")
        if (root.keys != KEYS) throw ConfigRejected("config_fields")
        fun string(name: String, pattern: Regex): String {
            val v = root[name] as? String ?: throw ConfigRejected("invalid_$name")
            if (!pattern.matches(v)) throw ConfigRejected("invalid_$name")
            return v
        }
        fun long(name: String): Long = root[name] as? Long ?: throw ConfigRejected("invalid_$name")
        val apiKey = string("apiKey", API_KEY)
        val appId = string("appId", APP_ID)
        val projectId = string("projectId", PROJECT_ID)
        val projectNumber = string("projectNumber", PROJECT_NUMBER)
        if (APP_ID.find(appId)!!.groupValues[1] != projectNumber) throw ConfigRejected("app_project_mismatch")
        val rawTokens = root["appCheckTokens"] as? List<*> ?: throw ConfigRejected("invalid_appCheckTokens")
        if (rawTokens.isEmpty() || rawTokens.size > MAX_TOKENS) throw ConfigRejected("app_check_token_count")
        val tokens = rawTokens.map { t ->
            val v = t as? String ?: throw ConfigRejected("invalid_appCheckTokens")
            if (!TOKEN.matches(v)) throw ConfigRejected("invalid_appCheckTokens")
            v
        }
        if (tokens.toSet().size != tokens.size) throw ConfigRejected("duplicate_app_check_token")
        val sessionId = string("sessionId", SESSION)
        val tokenExpiry = long("appCheckExpiresAtMs")
        if (tokenExpiry <= nowMs || tokenExpiry - nowMs > MAX_TOKEN_HORIZON_MS) throw ConfigRejected("app_check_expiry")
        val stopAt = long("stopAtMs")
        if (stopAt <= nowMs || stopAt - nowMs > MAX_RUN_HORIZON_MS) throw ConfigRejected("stop_at")

        val fixture = root["fixture"] as? Map<*, *> ?: throw ConfigRejected("invalid_fixture")
        if (fixture.keys != setOf("spec", "configuration")) throw ConfigRejected("invalid_fixture")
        val spec = fixture["spec"] as? Map<*, *> ?: throw ConfigRejected("invalid_fixture_spec")
        val configuration = fixture["configuration"] as? Map<*, *> ?: throw ConfigRejected("invalid_fixture_configuration")
        val host = configuration["host"] as? Map<*, *> ?: throw ConfigRejected("invalid_fixture_configuration")
        if (host["platform"] != "android" || host["surface"] != "firebase_android") throw ConfigRejected("fixture_platform")
        val sdkVersion = host["sdkVersion"] as? String ?: throw ConfigRejected("fixture_sdk_version")
        if (sdkVersion != STABLE_CLOUD && sdkVersion != LOCAL_BETA) throw ConfigRejected("fixture_sdk_version")
        val specNow = spec["nowMs"] as? Long ?: throw ConfigRejected("invalid_fixture_spec")
        val specDeadline = spec["deadlineMs"] as? Long ?: throw ConfigRejected("invalid_fixture_spec")
        val specStop = spec["stopAtMs"] as? Long ?: throw ConfigRejected("invalid_fixture_spec")
        if (specNow > nowMs) throw ConfigRejected("fixture_clock")
        // The parent's stopAt is the outer bound; the fixture may only narrow it.
        if (specDeadline > stopAt || specStop > stopAt) throw ConfigRejected("fixture_deadline_after_stop")
        val deadline = minOf(stopAt, tokenExpiry, specDeadline, specStop)
        if (deadline <= nowMs) throw ConfigRejected("deadline_passed")
        val specJson = StrictJson.write(spec)
        val configurationJson = StrictJson.write(configuration)
        // The result returns a Core snapshot that embeds the fixture; it must not carry secrets.
        for (secret in listOf(apiKey, appId) + tokens) {
            if (specJson.contains(secret) || configurationJson.contains(secret)) throw ConfigRejected("secret_in_fixture")
        }
        return ProofConfig(apiKey, appId, projectId, projectNumber, tokens, tokenExpiry, stopAt, sessionId,
            specJson, configurationJson, sdkVersion, deadline)
    }
}
