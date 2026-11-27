package dev.memoed.core

import java.io.File
import java.security.MessageDigest
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** Actual Core effects, synthetic SDK observations: no Firebase app or account. */
class HybridTypedReceiptTests {
    private fun effect(subset: Boolean = false): JSONObject {
        val root = File(requireNotNull(System.getenv("MEMOED_ANDROID_EFFECT_FIXTURE"))).parentFile
        return JSONObject(File(root, "android-hybrid-${if (subset) "cloud-subset" else "prefer"}.json").readText())
    }

    private fun event(e: JSONObject, source: String): JSONObject {
        val request = e.getJSONObject("request")
        val hash = MessageDigest.getInstance("SHA-256")
            .digest("{\"steps\":[],\"type\":\"plan\"}".toByteArray())
            .joinToString("") { "%02x".format(it) }
        return JSONObject().put("type", "sdk_typed_plan_returned_v2").put("effectId", e.getString("id"))
            .put("request", request).put("provenance", source)
            .put("typedObject", JSONObject("""{"type":"plan","steps":[]}"""))
            .put("typedReceipt", JSONObject().put("candidateCount", 1).put("sdkFinish", 0).put("typedObjectSha256", hash))
            .put("observation", JSONObject().put("sdkVersion", request.getString("sdkVersion"))
                .put("modelId", request.getJSONObject("modelProfile").getString(if (source == "on_device") "localModel" else "cloudModel"))
                .put("startedAtMs", request.getLong("dispatchedAtMs")).put("finishedAtMs", request.getLong("dispatchedAtMs"))
                .put("usage", JSONObject.NULL).put("rawSha256", JSONObject.NULL).put("traceId", "synthetic-hybrid-typed"))
    }

    @Test fun preferredLocalReceiptBindsTypedResponseAndUnusedCloud() {
        val e = effect()
        val r = JSONObject(inferenceReceipt(e.toString(), event(e, "on_device").toString(), "owner-synthetic", "prefer_on_device"))
        assertEquals("sdk_hybrid", r.getString("routeOrigin"))
        assertEquals("prefer_on_device", r.getString("selectedMode"))
        assertEquals("on_device", r.getString("provenance"))
        assertEquals(1, r.getInt("observedLocal"))
        assertEquals(0, r.getInt("observedCloud"))
        assertEquals(1, r.getInt("verifiedUnused"))
        assertFalse(r.getBoolean("fallbackObserved"))
        assertTrue(r.getJSONObject("observation").isNull("usage"))
    }

    @Test fun cloudFallbackReceiptDoesNotInventAFailedLocalDispatchOrRefund() {
        val e = effect()
        val r = JSONObject(inferenceReceipt(e.toString(), event(e, "in_cloud").toString(), "owner-synthetic", "prefer_on_device"))
        assertEquals("in_cloud", r.getString("provenance"))
        assertEquals(0, r.getInt("observedLocal"))
        assertEquals(1, r.getInt("observedCloud"))
        assertEquals(0, r.getInt("verifiedUnused"))
        assertTrue(r.getBoolean("fallbackObserved"))
    }

    @Test fun unknownSourceReceiptDoesNotFillCountersWithZero() {
        val e = effect()
        val r = JSONObject(inferenceReceipt(e.toString(), event(e, "unknown").toString(), "owner-synthetic", "prefer_on_device"))
        for (key in listOf("observedLocal", "observedCloud", "verifiedUnused", "fallbackObserved")) assertTrue(key, r.isNull(key))
    }

    @Test fun cloudSubsetRejectsALocalTypedResponse() {
        val e = effect(true)
        assertEquals("only_in_cloud", e.getString("mode"))
        assertEquals("receipt_route_violation", assertThrows(MemoedReceiptException::class.java) {
            inferenceReceipt(e.toString(), event(e, "on_device").toString(), "owner-synthetic", "prefer_on_device")
        }.code)
    }

    @Test fun hybridReceiptRejectsAnUnmatchedTypedObjectHash() {
        val e = effect()
        val forged = event(e, "on_device").apply { getJSONObject("typedObject").put("steps", org.json.JSONArray("[{}]")) }
        assertEquals("receipt_event_mismatch", assertThrows(MemoedReceiptException::class.java) {
            inferenceReceipt(e.toString(), forged.toString(), "owner-synthetic", "prefer_on_device")
        }.code)
    }

    @Test fun legacyTypedEventCannotClaimTheHybridTransport() {
        val e = effect()
        val old = event(e, "on_device").put("type", "sdk_typed_plan_returned_v1").apply { remove("provenance") }
        assertEquals("receipt_event_mismatch", assertThrows(MemoedReceiptException::class.java) {
            inferenceReceipt(e.toString(), old.toString(), "owner-synthetic", "prefer_on_device")
        }.code)
    }
}
