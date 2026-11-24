package dev.memoed.core

import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** An on-device typed plan whose model refuses use while the app is in the background (AICore BACKGROUND_USE_BLOCKED). */
class TypedPlanForegroundTests {
    private fun sibling(name: String) = File(File(requireNotNull(System.getenv("MEMOED_ANDROID_EFFECT_FIXTURE"))).parentFile, "android-$name.json")

    /** The actual Rust plan measurement, routed to the typed on-device transport and re-hashed. */
    private fun typedPlan(kind: String): JSONObject {
        val e = JSONObject(sibling("measure").readText()).put("kind", kind).put("mode", "only_on_device")
        if (kind == "invoke_sdk") e.put("inputVerified", true)
        val r = e.getJSONObject("request").put("mode", "only_on_device").put("transportId", ANDROID_TYPED_PLAN_TRANSPORT)
        r.getJSONObject("modelProfile").put("localModel", "synthetic-nano")
        val payload = r.getJSONObject("payload")
        val content = payload.getJSONObject("content")
        content.put("thinkingLevel", JSONObject.NULL)
            .put("promptVersion", content.getString("promptVersion") + ":mlkit-typed-schema-in-prompt@1")
        payload.put("sha256", firebaseWireDigest(content))
        return e
    }

    private class Device(val failure: (() -> Exception)?) : MemoedFirebaseSdkPort.TypedPlanDevice {
        val counts = AtomicInteger()
        val generations = AtomicInteger()
        override suspend fun count(request: MemoedFirebaseSdkPort.TypedPlanInput, authorize: suspend () -> Unit): Int {
            authorize()
            failure?.let { throw it() }
            counts.incrementAndGet()
            return 120
        }
        override suspend fun generate(request: MemoedFirebaseSdkPort.TypedPlanInput, authorize: suspend () -> Unit):
            MemoedFirebaseSdkPort.TypedPlanResult {
            authorize()
            failure?.let { throw it() }
            generations.incrementAndGet()
            error("UNEXPECTED_GENERATION")
        }
    }

    private suspend fun run(effect: JSONObject, device: Device): JSONObject {
        val deadline = effect.getJSONObject("request").getLong("deadlineMs")
        val port = MemoedFirebaseSdkPort(app = { error("TYPED_PORT_REQUIRES_LOCAL_PLAN") }, localGuard = { true },
            clock = { deadline - 30_000 }, typedDevice = device)
        val raw = if (effect.getString("kind") == "measure_input") port.measure(effect.toString())
            else port.invoke(effect.toString())
        return JSONObject(raw)
    }

    @Test fun theSameTypedMeasurementCountsInTheForeground() = runBlocking {
        val device = Device(null)
        val result = run(typedPlan("measure_input"), device)
        assertEquals(result.toString(), "input_measured", result.getString("type"))
        assertEquals(1, device.counts.get())
        assertEquals("ml_kit_android_typed_plan_count_tokens_v1",
            result.getJSONArray("measurements").getJSONObject(0).getString("method"))
    }

    @Test fun aBackgroundRefusedMeasurementIsUnavailableNotUnknown() = runBlocking {
        val device = Device { MemoedFirebaseSdkPort.BackgroundUseBlocked(IllegalStateException("[ErrorCode 30] synthetic")) }
        val result = run(typedPlan("measure_input"), device)
        assertEquals("input_measurement_failed", result.getString("type"))
        assertEquals("unavailable", result.getString("error"))
        assertFalse("A refused count never reroutes to another model", result.has("localUnavailable"))
        assertEquals(0, device.counts.get())
    }

    @Test fun otherMeasurementFailuresStayUnknown() = runBlocking {
        val result = run(typedPlan("measure_input"), Device { IllegalStateException("synthetic AICore failure") })
        assertEquals("input_measurement_failed", result.getString("type"))
        assertEquals("unknown", result.getString("error"))
    }

    @Test fun aBackgroundRefusedGenerationStaysAnUnverifiedUnknownDispatch() = runBlocking {
        val device = Device { MemoedFirebaseSdkPort.BackgroundUseBlocked() }
        val result = run(typedPlan("invoke_sdk"), device)
        assertEquals("sdk_failed", result.getString("type"))
        assertEquals("unknown", result.getString("error"))
        assertFalse("The dispatch was authorized, so it is not verified as unused", result.getBoolean("noDispatchVerified"))
        assertEquals(0, device.generations.get())
    }
}
