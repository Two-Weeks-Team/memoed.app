package dev.memoed.core

import example.memoed.MemoedExecutionContext
import example.memoed.MemoedJournal
import example.memoed.MemoedPorts
import example.memoed.MemoedRuntime
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assume.assumeTrue
import org.junit.Test

class PlanCheckpointCompatibilityTest {
    private val now = 1100L
    private val runId = "synthetic-goal-1"
    private val sdk = "18.2.0+ondevice16.0.0-beta08"
    private val profile = "android-question-device-text"
    private val configDigest = "$profile-v1"

    private fun obj(vararg values: Pair<String, Any>) = JSONObject().apply {
        for ((key, value) in values) put(key, value)
    }

    private fun canonical(value: Any?): String = when (value) {
        is JSONObject -> value.keys().asSequence().sorted().joinToString(",", "{", "}") {
            JSONObject.quote(it) + ":" + canonical(value.get(it))
        }
        is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { canonical(value.get(it)) }
        is String -> JSONObject.quote(value)
        else -> value.toString()
    }

    private fun sha(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes)
        .joinToString("") { "%02x".format(it) }

    private data class Payload(val version: String, val bytes: ByteArray, val content: ByteArray, val hash: String) {
        fun matches(other: Payload) = version == other.version && hash == other.hash &&
            bytes.contentEquals(other.bytes) && content.contentEquals(other.content)
    }

    private fun payload(request: JSONObject): Payload {
        check(request.getString("task") == "plan" && request.getString("surface") == "firebase_android")
        check(request.getString("mode") == "only_on_device")
        check(request.getString("locale") == "ko" && request.getString("sdkVersion") == sdk)
        val payload = request.getJSONObject("payload")
        val content = payload.getJSONObject("content")
        val bytes = canonical(content).encodeToByteArray()
        val hash = payload.getString("sha256")
        check(sha(bytes) == hash)
        return Payload(content.getString("promptVersion"), canonical(payload).encodeToByteArray(), bytes, hash)
    }

    private class Journal(var saved: String? = null) : MemoedJournal {
        private val claims = mutableSetOf<String>()
        private val outcomes = mutableMapOf<Pair<String, String>, String>()
        override suspend fun commit(expectedRevision: Long, result: String): Boolean {
            if ((saved?.let { state(it).getLong("revision") } ?: 0L) != expectedRevision ||
                state(result).getLong("revision") != expectedRevision + 1) return false
            saved = result
            return true
        }
        override suspend fun claim(effectId: String, expectedRevision: Long): Boolean {
            val state = state(checkNotNull(saved))
            return state.getLong("revision") == expectedRevision &&
                state.getJSONObject("pending").getString("id") == effectId && claims.add(effectId)
        }
        override suspend fun recordOutcome(effect: String, event: String) {
            val e = JSONObject(effect)
            check(outcomes.put(e.getString("id") to e.getString("kind"), event) == null)
        }
        override suspend fun load(runId: String): String? = saved
        override suspend fun loadOutcome(effectId: String, kind: String): String? = outcomes[effectId to kind]
    }

    private fun typedSourceVersions() = JSONArray().put(obj("sourceId" to "synthetic-note",
        "rowRevision" to 1, "contentRevision" to 1, "accessEpoch" to 1,
        "tombstoneGeneration" to 0, "contentDigest" to sha("synthetic-note".encodeToByteArray())))

    private fun authority(typed: Boolean) = obj("ownerId" to "synthetic-owner", "scopeDigest" to "synthetic-scope-1",
        "epoch" to 1, "sourceRevision" to 1, "cloudAi" to false, "sync" to false, "share" to false,
        "deleted" to false, "observedAtMs" to now, "leaseGeneration" to 1, "serverSequence" to 1,
        "sourceVersions" to if (typed) typedSourceVersions() else JSONArray())

    private inner class Ports(val typed: Boolean = false) : MemoedPorts {
        var measured: Payload? = null
        var countBoundary = 0
        var invokeBoundary = 0
        var hostReservations = 0
        private val port = MemoedFirebaseSdkPort(
            // JVM substitutes the count at the injection boundary: stop before Firebase initialization.
            app = { countBoundary++; error("SYNTHETIC_COUNT_BOUNDARY") },
            localGuard = { raw -> payload(JSONObject(raw)); true },
            beforeDispatch = { raw ->
                payload(JSONObject(raw).getJSONObject("request"))
                invokeBoundary++
                error("STOP_BEFORE_SDK")
            },
            clock = { now },
            typedDevice = object : MemoedFirebaseSdkPort.TypedPlanDevice {
                override suspend fun count(request: MemoedFirebaseSdkPort.TypedPlanInput, authorize: suspend () -> Unit): Int {
                    authorize()
                    countBoundary++
                    check(request.model == "synthetic-device")
                    return 128
                }
                override suspend fun generate(request: MemoedFirebaseSdkPort.TypedPlanInput, authorize: suspend () -> Unit):
                    MemoedFirebaseSdkPort.TypedPlanResult = error("UNEXPECTED_DISPATCH")
            },
        )
        override suspend fun authority() = this@PlanCheckpointCompatibilityTest.authority(typed).toString()
        override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
            val e = JSONObject(effect)
            val event = obj("effectId" to e.getString("id"))
            return when (e.getString("kind")) {
                "refresh_authority" -> event.put("type", "authority_refreshed")
                "measure_input" -> {
                    check(measured == null)
                    val request = e.getJSONObject("request")
                    val input = payload(request)
                    val model = request.getJSONObject("modelProfile")
                    val stopped = JSONObject(port.measure(effect))
                    measured = input
                    if (request.getString("transportId") == ANDROID_TYPED_PLAN_TRANSPORT) {
                        check(stopped.getString("type") == "input_measured" && countBoundary == 1)
                        return stopped.toString()
                    }
                    check(stopped.getString("error") == "unknown" && countBoundary == 1)
                    val receipt = obj("method" to "firebase_android_on_device_count_tokens",
                        "payloadSha256" to input.hash, "mediaSha256" to JSONObject.NULL, "sdkVersion" to sdk,
                        "modelId" to model.getString("localModel"), "modelConfigDigest" to model.getString("configDigest"),
                        "totalTokens" to 128, "startedAtMs" to now, "finishedAtMs" to now, "completeEnvelope" to true,
                        "responseSha256" to sha(canonical(obj("totalTokens" to 128)).encodeToByteArray()))
                    event.put("type", "input_measured").put("measurements", JSONArray().put(receipt))
                }
                "reserve_attempts" -> { hostReservations++; reservation(e) }
                else -> error("UNEXPECTED_HOST_DISPATCH")
            }.toString()
        }
        suspend fun stopBeforeSdk(effect: JSONObject) {
            val stopped = JSONObject(port.invoke(effect.toString()))
            check(stopped.getString("type") == "sdk_failed" && stopped.getString("error") == "unknown")
            check(stopped.getBoolean("noDispatchVerified") && invokeBoundary == 1)
        }
    }

    private fun reservation(effect: JSONObject) = obj("effectId" to effect.getString("id"),
        "type" to "reservation_committed", "receiptId" to "synthetic-reservation")

    private fun core(request: String): String {
        val child = ProcessBuilder(env("MEMOED_PLAN_CORE")).redirectError(ProcessBuilder.Redirect.INHERIT).start()
        child.outputStream.use { it.write(request.encodeToByteArray()) }
        val output = child.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        check(child.waitFor() == 0)
        return output
    }

    private fun runtime(ports: Ports, journal: Journal, scope: CoroutineScope) =
        MemoedRuntime(::core, ports, journal, scope, clock = { now })

    private suspend fun measureAndReserve(runtime: MemoedRuntime, journal: Journal, typed: Boolean = false) {
        val fixture = JSONObject(File(env("MEMOED_PLAN_FIXTURE")).readText())
        val spec = fixture.getJSONObject("spec").put("locale", "ko").put("inputText", "저장한 바닷가 기록이 있나요?")
        spec.getJSONObject("scope").put("cloudAi", false)
        if (typed) {
            spec.getJSONObject("scope").put("sources", JSONArray().put(obj("originalId" to "synthetic-note", "revision" to 1)))
                .put("sourceVersions", typedSourceVersions())
            spec.put("records", JSONArray().put(obj("original" to obj("id" to "synthetic-note",
                "kind" to "note", "capturedAt" to "2026-11-23T00:00:00Z"), "revision" to 1, "deleted" to false)))
        }
        val config = fixture.getJSONObject("configuration").put("mode", "only_on_device")
            .put("localAllowed", true).put("transportId", if (typed) ANDROID_TYPED_PLAN_TRANSPORT else profile)
        config.put("host", obj("platform" to "android", "surface" to "firebase_android", "sdkVersion" to sdk,
            "localApi" to true, "localReady" to true, "secureContext" to true, "userActivation" to false,
            "noCloudGuardVerified" to true, "cloudApi" to false, "appCheckReady" to false))
        config.getJSONObject("modelProfile").put("id", profile).put("localModel", "synthetic-device")
            .put("configDigest", configDigest).put("evidenceId", "android-sdk-only-on-device")
            .put("thinkingLevel", JSONObject.NULL)
        config.put("bounds", JSONArray().put(obj("mode" to "only_on_device", "maximum" to 1, "cloudMaximum" to 0,
            "evidenceId" to "android-sdk-only-on-device", "configDigest" to configDigest)))
        runtime.start(spec.toString(), config.toString())
        check(runtime.step() && runtime.step())
        val s = state(checkNotNull(journal.saved))
        check(s.getString("status") == "awaiting_reservation" && s.getJSONObject("ledger").getInt("reserved") == 1)
        check(s.getJSONObject("pending").getString("kind") == "reserve_attempts")
    }

    private suspend fun verifyPrepared(label: String, saved: String, expected: Payload, ports: Ports, expectedMeasures: Int) {
        val state = state(saved)
        val checked = JSONObject(core(obj("schemaVersion" to 1, "operation" to "runtime_prepare_effect",
            "state" to state, "expectedRevision" to state.getLong("revision"), "nowMs" to now,
            "authority" to authority(ports.typed)).toString()))
        check(checked.getBoolean("ok"))
        val effect = checked.getJSONObject("result").getJSONObject("effect")
        check(effect.getString("kind") == "invoke_sdk" && effect.getBoolean("inputVerified"))
        check(effect.getString("id") == state.getJSONObject("pending").getString("id"))
        val request = effect.getJSONObject("request")
        val prepared = payload(request)
        check(prepared.matches(expected))
        val measurements = state.getJSONArray("inputMeasurements")
        check(measurements.length() == 1)
        val receipt = measurements.getJSONObject(0)
        val method = if (request.getString("transportId") == ANDROID_TYPED_PLAN_TRANSPORT)
            "ml_kit_android_typed_plan_count_tokens_v1" else "firebase_android_on_device_count_tokens"
        check(receipt.getString("method") == method)
        check(receipt.getString("payloadSha256") == prepared.hash)
        val ledger = state.getJSONObject("ledger")
        check(ledger.getInt("logicalCalls") == 1 && ledger.getInt("reserved") == 1 &&
            ledger.getInt("observedCloud") == 0 && ledger.getInt("cloudReserved") == 0)
        check(state.getJSONObject("spec").getJSONObject("scope").getBoolean("cloudAi").not())
        check(ports.countBoundary == expectedMeasures)
        ports.stopBeforeSdk(effect)
        check(ports.countBoundary == expectedMeasures)
        println("$label version=${prepared.version} contentBytes=${prepared.content.size} payloadBytes=${prepared.bytes.size} " +
            "contentSha256=${prepared.hash} payloadSha256=${sha(prepared.bytes)} " +
            "persistedMeasure=1 newMeasure=${ports.countBoundary} invokePrepared=1 portAttempt=${ports.invokeBoundary} " +
            "cloudMeasure=0 cloudInvoke=0 sdkDispatch=0")
    }

    @Test fun preFixCheckpointAndFreshKoreanPlan() = runBlocking {
        assumeTrue("Cross-version CLI and checkpoint files are required", System.getenv("MEMOED_PLAN_PHASE") != null)
        val dir = File(env("MEMOED_PLAN_EVIDENCE"))
        val pending = dir.resolve("android-ko-at1-reserve.json")
        val inflight = dir.resolve("android-ko-at1-inflight.json")
        val receipt = dir.resolve("android-ko-at1-reservation-outcome.json")
        val payloadBytes = dir.resolve("android-ko-at1-payload.json")
        val contentBytes = dir.resolve("android-ko-at1-content.json")
        if (env("MEMOED_PLAN_PHASE") == "before") {
            val journal = Journal()
            val ports = Ports()
            val runtime = runtime(ports, journal, this)
            measureAndReserve(runtime, journal)
            val expected = checkNotNull(ports.measured)
            check(expected.version == "plan@1:ko:prompt@1")
            pending.writeText(checkNotNull(journal.saved))
            val effect = state(pending.readText()).getJSONObject("pending")
            receipt.writeText(reservation(effect).toString())
            check(runtime.step() && ports.hostReservations == 1 && ports.invokeBoundary == 0)
            inflight.writeText(checkNotNull(journal.saved))
            payloadBytes.writeBytes(expected.bytes)
            contentBytes.writeBytes(expected.content)
            verifyPrepared("BASELINE_PREPARED", inflight.readText(), expected, ports, 1)
        } else {
            check(env("MEMOED_PLAN_PHASE") == "after")
            val expected = payload(state(pending.readText()).getJSONObject("inputRequest"))
            check(expected.version == "plan@1:ko:prompt@1")
            check(expected.bytes.contentEquals(payloadBytes.readBytes()) && expected.content.contentEquals(contentBytes.readBytes()))
            for (checkpoint in listOf(pending, inflight)) {
                val journal = Journal(checkpoint.readText())
                val ports = Ports()
                val runtime = runtime(ports, journal, this)
                if (checkpoint == pending) {
                    val reserve = state(checkpoint.readText()).getJSONObject("pending")
                    journal.recordOutcome(reserve.toString(), receipt.readText())
                }
                runtime.restore(runId)
                if (checkpoint == pending) check(runtime.step())
                check(ports.hostReservations == 0)
                verifyPrepared(if (checkpoint == pending) "RESTORED_RESERVE" else "RESTORED_IN_FLIGHT",
                    checkNotNull(runtime.snapshot()), expected, ports, 0)
            }
            val ports = Ports(typed = true)
            val journal = Journal()
            val runtime = runtime(ports, journal, this)
            measureAndReserve(runtime, journal, typed = true)
            val fresh = checkNotNull(ports.measured)
            check(fresh.version == "plan@1:ko:prompt@1:mlkit-typed-schema-in-prompt@1" && fresh.hash != expected.hash)
            check(runtime.step() && ports.hostReservations == 1)
            verifyPrepared("FRESH_KOREAN", checkNotNull(runtime.snapshot()), fresh, ports, 1)
        }
        for (file in listOf(pending, inflight, receipt)) {
            val bytes = file.readBytes()
            println("CHECKPOINT file=${file.name} bytes=${bytes.size} sha256=${sha(bytes)}")
        }
    }

    private companion object {
        fun env(key: String) = checkNotNull(System.getenv(key)) { "MISSING_$key" }
        fun state(saved: String) = JSONObject(saved).getJSONObject("state")
    }
}
