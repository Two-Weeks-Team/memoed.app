package co.twoweeks.memoed

import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.util.Base64

/**
 * The device-signed receipt that confirms an Android cloud question step (server `android-receipt.mjs`,
 * `memoed-android-question-receipt@1`).
 *
 * - Signed bytes: UTF-8 of `JSON.stringify(["memoed-android-question-receipt@1", <12 values in [FIELDS] order>])`.
 * - Signature: ECDSA P-256/SHA-256 with the enrolled Keystore key, as 64-byte raw r‖s, unpadded base64url.
 * - `deviceReceipt`: unpadded base64url of the UTF-8 JSON object holding the 12 fields and `signature`.
 * - `receiptSha256`: lowercase hex SHA-256 of the `deviceReceipt` string.
 *
 * The receipt is the device's own statement that the provider call returned. The server does not observe the
 * provider call or its consumption.
 */
internal object AndroidQuestionReceipt {
    const val VERSION = "memoed-android-question-receipt@1"
    const val HYBRID_VERSION = "memoed-android-question-receipt@2"
    val FIELDS = listOf(
        "ownerId", "workspaceId", "requesterSessionId", "generation", "runId", "scopeDigest",
        "effectId", "effectSha256", "kind", "inputSha256", "outcome", "observedAtMs",
    )
    private val OUTCOMES = mapOf("measure_input" to "input_measured", "invoke_sdk" to "sdk_returned")
    private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L
    private val ID = Regex("[A-Za-z0-9._:-]{1,128}")
    private val EFFECT_ID = Regex("[A-Za-z0-9._:-]{1,149}")
    private val DIGEST = Regex("[0-9a-f]{64}")

    data class Fields(
        val ownerId: String,
        val workspaceId: String,
        val requesterSessionId: String,
        val generation: Long,
        val runId: String,
        val scopeDigest: String,
        val effectId: String,
        val effectSha256: String,
        val kind: String,
        val inputSha256: String,
        val outcome: String,
        val observedAtMs: Long,
        val sourceAware: Boolean = false,
        val inferenceSource: String? = null,
    ) {
        init {
            require(listOf(ownerId, workspaceId, requesterSessionId, runId).all(ID::matches)) { "RECEIPT_ID" }
            require(EFFECT_ID.matches(effectId)) { "RECEIPT_EFFECT_ID" }
            require(listOf(scopeDigest, effectSha256, inputSha256).all(DIGEST::matches)) { "RECEIPT_DIGEST" }
            require(if (sourceAware) when (kind) {
                "measure_input" -> outcome in setOf("input_measured", "input_measurement_failed") && inferenceSource == null
                "invoke_sdk" -> outcome in setOf("sdk_returned", "sdk_typed_plan_returned_v2") &&
                    inferenceSource in setOf("on_device", "in_cloud")
                else -> false
            } else OUTCOMES[kind] == outcome && inferenceSource == null) { "RECEIPT_OUTCOME" }
            require(generation in 1..MAX_SAFE_INTEGER && observedAtMs in 0..MAX_SAFE_INTEGER) { "RECEIPT_INTEGER" }
        }

        /** Values in [FIELDS] order. */
        fun values(): List<Any?> = listOf(
            ownerId, workspaceId, requesterSessionId, generation, runId, scopeDigest,
            effectId, effectSha256, kind, inputSha256, outcome, observedAtMs,
        ) + if (sourceAware) listOf(inferenceSource) else emptyList()

        fun names() = FIELDS + if (sourceAware) listOf("inferenceSource") else emptyList()
    }

    fun outcomeFor(kind: String): String = requireNotNull(OUTCOMES[kind]) { "RECEIPT_KIND" }

    /** UTF-8 of `JSON.stringify([VERSION, ...values])`, the bytes the server verifies. */
    fun signedBytes(fields: Fields): ByteArray =
        (listOf(if (fields.sourceAware) HYBRID_VERSION else VERSION) + fields.values())
            .joinToString(",", "[", "]", transform = ::json).encodeToByteArray()

    /** Signs [fields] with the enrolled key and returns the `deviceReceipt` string. */
    fun sign(fields: Fields, key: PrivateKey): String {
        val der = Signature.getInstance("SHA256withECDSA").run {
            initSign(key)
            update(signedBytes(fields))
            sign()
        }
        return encode(fields, rawSignature(der))
    }

    /** The `deviceReceipt` for [fields] and a 64-byte raw r‖s [signature]. */
    fun encode(fields: Fields, signature: ByteArray): String {
        require(signature.size == 64) { "RECEIPT_SIGNATURE" }
        val members = fields.names().zip(fields.values()) + ("signature" to base64Url(signature))
        val receipt = members.joinToString(",", "{", "}") { (name, value) -> json(name) + ":" + json(value) }
        return base64Url(receipt.encodeToByteArray()).also { check(it.length <= 4_096) { "RECEIPT_TOO_LARGE" } }
    }

    fun sha256Hex(deviceReceipt: String): String =
        MessageDigest.getInstance("SHA-256").digest(deviceReceipt.encodeToByteArray())
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }

    /** Converts a DER ECDSA signature (SEQUENCE of two INTEGERs) to 64-byte r‖s. */
    fun rawSignature(der: ByteArray): ByteArray {
        require(der.size in 8..72 && der[0] == 0x30.toByte() && der[1].toInt() == der.size - 2) { "RECEIPT_DER" }
        var position = 2
        val raw = ByteArray(64)
        for (offset in listOf(0, 32)) {
            require(position + 2 <= der.size && der[position++] == 2.toByte()) { "RECEIPT_DER" }
            val length = der[position++].toInt()
            require(length in 1..33 && position + length <= der.size && der[position] >= 0) { "RECEIPT_DER" }
            val pad = if (length > 1 && der[position] == 0.toByte()) 1 else 0
            val width = length - pad
            require(width <= 32) { "RECEIPT_DER" }
            der.copyInto(raw, offset + 32 - width, position + pad, position + length)
            position += length
        }
        require(position == der.size) { "RECEIPT_DER" }
        return raw
    }

    /** JSON text for a string or safe integer, as `JSON.stringify` writes it. */
    internal fun json(value: Any?): String = when (value) {
        null -> "null"
        is Long -> value.also { require(it in -MAX_SAFE_INTEGER..MAX_SAFE_INTEGER) }.toString()
        is Int -> value.toString()
        is String -> quote(value)
        else -> throw IllegalArgumentException("RECEIPT_VALUE")
    }

    // JSON.stringify string quoting (ECMA-262 QuoteJSONString): short escapes, \u00xx for other controls,
    // \udxxx for lone surrogates, everything else literal.
    private fun quote(text: String): String = buildString(text.length + 2) {
        append('"')
        var index = 0
        while (index < text.length) {
            val char = text[index]
            when {
                char == '"' -> append("\\\"")
                char == '\\' -> append("\\\\")
                char == '\b' -> append("\\b")
                char == '\u000c' -> append("\\f")
                char == '\n' -> append("\\n")
                char == '\r' -> append("\\r")
                char == '\t' -> append("\\t")
                char < ' ' -> append("\\u%04x".format(char.code))
                char.isHighSurrogate() && index + 1 < text.length && text[index + 1].isLowSurrogate() -> {
                    append(char).append(text[index + 1])
                    index++
                }
                char.isSurrogate() -> append("\\u%04x".format(char.code))
                else -> append(char)
            }
            index++
        }
        append('"')
    }

    private fun base64Url(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
}
