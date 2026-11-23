package dev.memoed.core
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PortTests {
    private fun effect() = JSONObject(File(requireNotNull(System.getenv("MEMOED_ANDROID_EFFECT_FIXTURE"))).readText())
    private suspend fun invoke(e: JSONObject, calls: AtomicInteger): JSONObject {
        val port=MemoedFirebaseSdkPort(app={calls.incrementAndGet();error("EXPECTED_NO_APP")})
        return JSONObject(port.invoke(e.toString()))
    }
    @Test fun actualCoreCanonicalPayloadAndOfficialSchemaReachOnlyTheAppPort() = runBlocking {
        val calls=AtomicInteger();val result=invoke(effect(),calls)
        assertEquals(1,calls.get());assertEquals("unknown",result.getString("error"));assertTrue(result.getBoolean("noDispatchVerified"))
    }
    @Test fun corruptHashCannotInitializeFirebase() = runBlocking {
        val e=effect();e.getJSONObject("request").getJSONObject("payload").put("sha256","corrupt")
        val calls=AtomicInteger();val result=invoke(e,calls)
        assertEquals(0,calls.get());assertEquals("invalid_response",result.getString("error"))
    }
    @Test fun onlyLocalGuardRunsBeforeFirebaseInitialization() = runBlocking {
        val e=effect();e.getJSONObject("request").put("mode","only_on_device")
        val calls=AtomicInteger();val result=invoke(e,calls)
        assertEquals(0,calls.get());assertEquals("unsupported",result.getString("error"))
    }
    @Test fun expiredEffectCannotInitializeFirebase() = runBlocking {
        val e=effect();e.getJSONObject("request").put("deadlineMs",1)
        val calls=AtomicInteger();val result=invoke(e,calls)
        assertEquals(0,calls.get());assertEquals("deadline",result.getString("error"))
    }
    @Test fun missingRustAdmissionCannotInitializeFirebase() = runBlocking {
        val e=effect();e.put("inputVerified",false)
        val calls=AtomicInteger();val result=invoke(e,calls)
        assertEquals(0,calls.get());assertEquals("input_rejected",result.getString("error"));assertTrue(result.getBoolean("noDispatchVerified"))
    }
    @Test fun deniedCancelledAndRevokedMeasurementNeverReachTheFirebaseApp() = runBlocking {
        val measure = effect().put("kind", "measure_input").toString()
        for (state in listOf("denied", "cancelled", "revoked")) {
            val calls = AtomicInteger()
            var checked = false
            val port = MemoedFirebaseSdkPort(app = { calls.incrementAndGet(); error("EXPECTED_NO_APP") })
            val result = JSONObject(port.measure(measure) {
                checked = true
                if (state == "cancelled") throw kotlinx.coroutines.CancellationException()
                error(state)
            })
            assertTrue(state, checked)
            assertEquals(state, 0, calls.get())
            assertEquals("input_measurement_failed", result.getString("type"))
        }
    }
    /** Actual Rust (serde_json) payload with U+2013, curly quotes, U+2026, U+0085,
     * U+2028/2029, DEL, emoji and a combining mark: the port hash must match it. */
    @Test fun actualCoreUnicodePayloadKeepsTheSerdeCanonicalHash() = runBlocking {
        val core = JSONObject(requireNotNull(javaClass.getResource("/core-unicode-payload.json")).readText(Charsets.UTF_8))
        val e = effect(); val request = e.getJSONObject("request"); val payload = request.getJSONObject("payload")
        payload.put("content", core.getJSONObject("content")).put("sha256", core.getString("sha256"))
        // The resource predates A1 schema ids: send it as the restored pre-A1 shape.
        for (key in listOf("schemaId", "locale", "sourceRevision")) request.remove(key)
        val calls = AtomicInteger(); val result = invoke(e, calls)
        assertEquals("reached the app only after the canonical hash matched", 1, calls.get())
        assertEquals("unknown", result.getString("error"))
    }
    // A1 effects written next to the env fixture by prepare_sdk_port_fixtures.py.
    private fun sibling(name: String) = File(File(requireNotNull(System.getenv("MEMOED_ANDROID_EFFECT_FIXTURE"))).parentFile, "android-$name.json")
    private suspend fun invokeWithMedia(e: JSONObject, calls: AtomicInteger): JSONObject {
        val port = MemoedFirebaseSdkPort(app = { calls.incrementAndGet(); error("EXPECTED_NO_APP") },
            resolveMedia = { handle -> "memoed-synthetic-media:${JSONObject(handle).getString("id")}".toByteArray(Charsets.UTF_8) })
        return JSONObject(port.invoke(e.toString()))
    }
    @Test fun a1AsrOcrMemoSchemasAndLocalesReachOnlyTheAppPort() = runBlocking {
        for ((name, schemaId, locale) in listOf(Triple("asr", "asr@1", "ko"), Triple("ocr", "ocr@1", "en"), Triple("memo", "memo-draft@2", "ko"))) {
            val e = JSONObject(sibling(name).readText()); val request = e.getJSONObject("request")
            assertEquals(schemaId, request.getString("schemaId")); assertEquals(locale, request.getString("locale"))
            val calls = AtomicInteger(); val result = invokeWithMedia(e, calls)
            assertEquals(name, 1, calls.get()); assertEquals(name, "unknown", result.getString("error")); assertTrue(result.getBoolean("noDispatchVerified"))
        }
    }
    @Test fun a1SchemaIdentityMismatchCannotInitializeFirebase() = runBlocking {
        // Re-hashed payloads: only the A1 identity check can refuse them.
        for (name in listOf("asr-content-schema-id", "asr-output-type")) {
            val calls = AtomicInteger(); val result = invokeWithMedia(JSONObject(sibling(name).readText()), calls)
            assertEquals(name, 0, calls.get()); assertEquals(name, "invalid_response", result.getString("error"))
        }
        for (key in listOf("schemaId", "sourceRevision")) {
            val e = JSONObject(sibling("asr").readText()); e.getJSONObject("request").remove(key)
            val calls = AtomicInteger(); val result = invokeWithMedia(e, calls)
            assertEquals(key, 0, calls.get()); assertEquals(key, "invalid_response", result.getString("error"))
        }
        for ((key, value, expected) in listOf(Triple("schemaId", "asr@2", "unsupported"), Triple("locale", "en", "invalid_response"), Triple("task", "vision", "unsupported"))) {
            val e = JSONObject(sibling("asr").readText()); e.getJSONObject("request").put(key, value)
            val calls = AtomicInteger(); val result = invokeWithMedia(e, calls)
            assertEquals(key, 0, calls.get()); assertEquals(key, expected, result.getString("error"))
        }
    }
    /** Order-free structural JSON value; every golden number is integral. */
    private fun plain(v: Any?): Any? = when (v) {
        null, JSONObject.NULL -> null
        is JSONObject -> v.keys().asSequence().toList().associateWith { plain(v.get(it)) }
        is JSONArray -> (0 until v.length()).map { plain(v.get(it)) }
        is Number -> v.toLong()
        else -> v
    }
    @Test fun receiptsReproduceTheSharedGoldens() {
        val goldens = JSONArray(sibling("receipts").readText())
        assertTrue(goldens.length() >= 30)
        for (i in 0 until goldens.length()) {
            val g = goldens.getJSONObject(i); val binding = g.getJSONObject("binding")
            val build = { inferenceReceipt(g.getJSONObject("effect").toString(), g.getJSONObject("event").toString(), binding.getString("ownerId"), binding.getString("requestedMode")) }
            if (g.has("error")) {
                assertEquals("golden $i", g.getString("error"), assertThrows(MemoedReceiptException::class.java) { build() }.code)
                continue
            }
            val built = build()
            assertEquals("receipt $i", plain(g.getJSONObject("receipt")), plain(JSONObject(built)))
            assertFalse(built.contains(g.getJSONObject("effect").getJSONObject("request").getJSONObject("payload").getJSONObject("content").getString("prompt")))
        }
    }
    @Test fun receiptRefusesAnImpossibleBindingOrRawHash() {
        val goldens = JSONArray(sibling("receipts").readText())
        val g = (0 until goldens.length()).map { goldens.getJSONObject(it) }.first { it.getJSONObject("event").getString("type") == "sdk_returned" }
        val effect = g.getJSONObject("effect").toString(); val event = g.getJSONObject("event")
        assertEquals("receipt_binding_invalid", assertThrows(MemoedReceiptException::class.java) { inferenceReceipt(effect, event.toString(), "owner-synthetic", "only_on_device") }.code)
        event.getJSONObject("observation").put("rawSha256", "0".repeat(64))
        assertEquals("receipt_raw_hash_mismatch", assertThrows(MemoedReceiptException::class.java) { inferenceReceipt(effect, event.toString(), "owner-synthetic", "only_in_cloud") }.code)
    }
}
