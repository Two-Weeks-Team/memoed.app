package co.twoweeks.memoed

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.BeforeClass
import org.junit.Test
import java.io.File
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import java.util.Base64

/**
 * Fixed cross-language vector for the device-signed question receipt. The vector is produced by this Kotlin code
 * (`MEMOED_WRITE_RECEIPT_VECTOR=<path>` writes a fresh one) and the same file is verified by the server's own
 * `android-receipt.mjs` in `apps/android/tests/question-receipt-vector.test.mjs`.
 * The key pair in the vector is synthetic test material.
 */
class AndroidQuestionReceiptTest {
    companion object {
        private const val RESOURCE = "/android-question-receipt-vector.json"
        private lateinit var vector: Map<String, Any?>

        @BeforeClass
        @JvmStatic
        fun loadVector() {
            System.getenv("MEMOED_WRITE_RECEIPT_VECTOR")?.takeIf { it.isNotBlank() }?.let { File(it).writeText(generate()) }
            val text = System.getenv("MEMOED_WRITE_RECEIPT_VECTOR")?.takeIf { it.isNotBlank() }?.let { File(it).readText() }
                ?: checkNotNull(AndroidQuestionReceiptTest::class.java.getResource(RESOURCE)).readText()
            @Suppress("UNCHECKED_CAST")
            vector = MiniJson(text).value() as Map<String, Any?>
        }

        private val fields = AndroidQuestionReceipt.Fields(
            ownerId = "synthetic-owner-m401", workspaceId = "m401-workspace", requesterSessionId = "android-session-m401",
            generation = 1, runId = "run-m401-0001", scopeDigest = "a".repeat(64), effectId = "effect:m401.invoke-1",
            effectSha256 = "b".repeat(64), kind = "invoke_sdk", inputSha256 = "c".repeat(64), outcome = "sdk_returned",
            observedAtMs = 1_795_000_000_123,
        )

        private fun generate(): String {
            val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
            val receipt = AndroidQuestionReceipt.sign(fields, pair.private)
            val members = linkedMapOf<String, Any>(
                "description" to "Synthetic Kotlin-generated memoed-android-question-receipt@1 vector (test key only)",
                "version" to AndroidQuestionReceipt.VERSION,
            )
            AndroidQuestionReceipt.FIELDS.zip(fields.values()).forEach { (name, value) -> members[name] = requireNotNull(value) }
            members["publicKeySpki"] = b64(pair.public.encoded)
            members["privateKeyPkcs8"] = b64(pair.private.encoded)
            members["signedJson"] = AndroidQuestionReceipt.signedBytes(fields).decodeToString()
            members["deviceReceipt"] = receipt
            members["receiptSha256"] = AndroidQuestionReceipt.sha256Hex(receipt)
            members["escapeInput"] = ESCAPE_INPUT
            members["escapeKotlin"] = AndroidQuestionReceipt.json(ESCAPE_INPUT)
            return members.entries.joinToString(",\n  ", "{\n  ", "\n}\n") { (name, value) ->
                AndroidQuestionReceipt.json(name) + ": " + AndroidQuestionReceipt.json(value)
            }
        }

        private const val ESCAPE_INPUT = "a\"b\\c\n\t\u0001\u007f/é😀\uD800 "
        private fun b64(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        private fun unb64(text: String) = Base64.getUrlDecoder().decode(text)
    }

    private fun vectorFields() = AndroidQuestionReceipt.Fields(
        ownerId = vector["ownerId"] as String, workspaceId = vector["workspaceId"] as String,
        requesterSessionId = vector["requesterSessionId"] as String, generation = (vector["generation"] as Number).toLong(),
        runId = vector["runId"] as String, scopeDigest = vector["scopeDigest"] as String,
        effectId = vector["effectId"] as String, effectSha256 = vector["effectSha256"] as String,
        kind = vector["kind"] as String, inputSha256 = vector["inputSha256"] as String,
        outcome = vector["outcome"] as String, observedAtMs = (vector["observedAtMs"] as Number).toLong(),
    )

    @Test
    fun signedBytesMatchTheVector() {
        assertEquals(vector["signedJson"], AndroidQuestionReceipt.signedBytes(vectorFields()).decodeToString())
        assertEquals("[\"memoed-android-question-receipt@1\",\"synthetic-owner-m401\",\"m401-workspace\",\"android-session-m401\",1," +
            "\"run-m401-0001\",\"${"a".repeat(64)}\",\"effect:m401.invoke-1\",\"${"b".repeat(64)}\",\"invoke_sdk\"," +
            "\"${"c".repeat(64)}\",\"sdk_returned\",1795000000123]", AndroidQuestionReceipt.signedBytes(fields).decodeToString())
    }

    @Test
    fun receiptEncodingIsByteExactAndItsDigestMatches() {
        val receipt = vector["deviceReceipt"] as String
        @Suppress("UNCHECKED_CAST")
        val decoded = MiniJson(unb64(receipt).decodeToString()).value() as Map<String, Any?>
        assertEquals(AndroidQuestionReceipt.FIELDS + "signature", decoded.keys.toList())
        val signature = unb64(decoded["signature"] as String)
        assertEquals(64, signature.size)
        assertEquals(receipt, AndroidQuestionReceipt.encode(vectorFields(), signature))
        assertEquals(vector["receiptSha256"], AndroidQuestionReceipt.sha256Hex(receipt))
        assertTrue(receipt.matches(Regex("[A-Za-z0-9_-]+")) && receipt.length <= 4_096)
    }

    @Test
    fun vectorSignatureVerifiesAndAFreshSignatureVerifies() {
        val keys = KeyFactory.getInstance("EC")
        val public = keys.generatePublic(X509EncodedKeySpec(unb64(vector["publicKeySpki"] as String)))
        val private = keys.generatePrivate(PKCS8EncodedKeySpec(unb64(vector["privateKeyPkcs8"] as String)))
        @Suppress("UNCHECKED_CAST")
        fun verifies(receipt: String): Boolean {
            val decoded = MiniJson(unb64(receipt).decodeToString()).value() as Map<String, Any?>
            val raw = unb64(decoded["signature"] as String)
            return Signature.getInstance("SHA256withECDSAinP1363Format").run {
                initVerify(public)
                update(AndroidQuestionReceipt.signedBytes(vectorFields()))
                verify(raw)
            }
        }
        assertTrue(verifies(vector["deviceReceipt"] as String))
        assertTrue(verifies(AndroidQuestionReceipt.sign(vectorFields(), private)))
    }

    @Test
    fun quotingMatchesJsonStringify() {
        // JSON.stringify("a\"b\\c\n\t\u0001\u007f/é😀\uD800 ") in Node 24.
        assertEquals("\"a\\\"b\\\\c\\n\\t\\u0001\u007f/é😀\\ud800 \"", AndroidQuestionReceipt.json(ESCAPE_INPUT))
        assertEquals(vector["escapeKotlin"], AndroidQuestionReceipt.json(vector["escapeInput"] as String))
        assertEquals("9007199254740991", AndroidQuestionReceipt.json(9_007_199_254_740_991L))
        assertThrows(IllegalArgumentException::class.java) { AndroidQuestionReceipt.json(9_007_199_254_740_992L) }
    }

    @Test
    fun invalidFieldsAreRefused() {
        fun refused(build: () -> Unit) = assertThrows(IllegalArgumentException::class.java) { build() }
        refused { fields.copy(outcome = "input_measured") }
        refused { fields.copy(kind = "measure_input") }
        refused { fields.copy(kind = "invoke_tool", outcome = "sdk_returned") }
        refused { fields.copy(scopeDigest = "A".repeat(64)) }
        refused { fields.copy(effectSha256 = "b".repeat(63)) }
        refused { fields.copy(ownerId = "owner/with/slash") }
        refused { fields.copy(effectId = "e".repeat(150)) }
        refused { fields.copy(generation = 0) }
        refused { fields.copy(observedAtMs = 9_007_199_254_740_992L) }
        assertEquals("input_measured", fields.copy(kind = "measure_input", outcome = "input_measured").outcome)
    }

    @Test
    fun derSignaturesConvertToFixedWidthRawForm() {
        val r = ByteArray(32) { (it + 1).toByte() }.also { it[0] = 0x80.toByte() }
        val der = byteArrayOf(0x30, 38, 0x02, 33, 0x00) + r + byteArrayOf(0x02, 0x01, 0x05)
        val raw = AndroidQuestionReceipt.rawSignature(der)
        assertArrayEquals(r, raw.copyOfRange(0, 32))
        assertArrayEquals(ByteArray(31) + byteArrayOf(5), raw.copyOfRange(32, 64))
        assertThrows(IllegalArgumentException::class.java) { AndroidQuestionReceipt.rawSignature(der.copyOf(der.size - 1)) }
        assertThrows(IllegalArgumentException::class.java) { AndroidQuestionReceipt.rawSignature(der + 0) }
    }

    /** Enough JSON to read the vector (objects keep their key order). */
    private class MiniJson(private val text: String) {
        private var index = 0
        fun value(): Any? {
            skip()
            return when (val char = text[index]) {
                '{' -> {
                    index++
                    val result = LinkedHashMap<String, Any?>()
                    skip()
                    if (text[index] == '}') { index++; return result }
                    while (true) {
                        val key = value() as String
                        skip(); check(text[index++] == ':')
                        result[key] = value()
                        skip()
                        if (text[index++] == '}') return result
                    }
                    @Suppress("UNREACHABLE_CODE") result
                }
                '"' -> string()
                't' -> { index += 4; true }
                'f' -> { index += 5; false }
                'n' -> { index += 4; null }
                else -> {
                    check(char == '-' || char.isDigit())
                    val start = index
                    while (index < text.length && (text[index] == '-' || text[index].isDigit())) index++
                    text.substring(start, index).toLong()
                }
            }
        }

        private fun string(): String = buildString {
            index++
            while (true) {
                val char = text[index++]
                when (char) {
                    '"' -> return@buildString
                    '\\' -> when (val escaped = text[index++]) {
                        'n' -> append('\n'); 't' -> append('\t'); 'r' -> append('\r')
                        'b' -> append('\b'); 'f' -> append('\u000c')
                        'u' -> { append(text.substring(index, index + 4).toInt(16).toChar()); index += 4 }
                        else -> append(escaped)
                    }
                    else -> append(char)
                }
            }
        }

        private fun skip() {
            while (index < text.length && text[index].isWhitespace()) index++
        }
    }
}
