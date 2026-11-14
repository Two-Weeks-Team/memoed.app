package dev.memoed.core
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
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
}
