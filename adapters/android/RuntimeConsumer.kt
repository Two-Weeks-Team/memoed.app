package example.memoed
import java.io.File
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import org.json.JSONArray

private class SyntheticJournal : MemoedJournal {
    private val mutex = Mutex()
    private var saved: String? = null
    private val claims = mutableSetOf<String>()
    val outcomes = mutableListOf<String>()
    private val completed = mutableMapOf<Pair<String, String>, String>()
    var crashOnCompletion = false
    override suspend fun commit(expectedRevision: Long, result: String): Boolean = mutex.withLock {
        if ((saved?.let { JSONObject(it).getJSONObject("state").getLong("revision") } ?: 0L) != expectedRevision) return@withLock false
        if (JSONObject(result).getJSONObject("state").getLong("revision") != expectedRevision + 1) return@withLock false
        if (crashOnCompletion && JSONObject(result).getJSONObject("state").getJSONObject("ledger").getInt("committed") == 1) {
            crashOnCompletion = false; error("SIMULATED_PROCESS_EXIT")
        }
        saved = result; true
    }
    override suspend fun claim(effectId: String, expectedRevision: Long): Boolean = mutex.withLock {
        val state=saved?.let { JSONObject(it).getJSONObject("state") } ?: return@withLock false
        state.getLong("revision")==expectedRevision && state.optJSONObject("pending")?.optString("id")==effectId && claims.add(effectId)
    }
    override suspend fun recordOutcome(effect: String, event: String) { mutex.withLock {
        val e = JSONObject(effect)
        completed[e.getString("id") to e.getString("kind")] = event
        outcomes.add(event)
    } }
    override suspend fun loadOutcome(effectId: String, kind: String): String? = mutex.withLock { completed[effectId to kind] }
    override suspend fun load(runId: String): String? = mutex.withLock { saved }
    suspend fun recordedTypes(): List<String> = mutex.withLock { outcomes.map { JSONObject(it).getString("type") } }
}
private class SyntheticPorts(private val lostAck: Boolean = false, private val holdSdk: Boolean = false, private val inputTokens: Int? = null, private val sdkGate: CompletableDeferred<Unit>? = null) : MemoedPorts {
    val calls = AtomicInteger()
    var epoch = 1
    var observedAt = 1100L
    val entered = CompletableDeferred<Unit>()
    override suspend fun authority() = JSONObject().put("ownerId", "synthetic-owner").put("scopeDigest", "synthetic-scope-1")
        .put("epoch", epoch).put("sourceRevision", 1).put("cloudAi", true).put("sync", false).put("share", false)
        .put("deleted", false).put("observedAtMs", observedAt).put("leaseGeneration", 1).put("serverSequence", 1).put("sourceVersions", JSONArray()).toString()
    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
        val e = JSONObject(effect); val event = JSONObject().put("effectId", e.getString("id"))
        when (e.getString("kind")) {
            "refresh_authority" -> event.put("type", "authority_refreshed")
            "reserve_attempts" -> {
                if (lostAck) error("ACK_LOST")
                event.put("type", "reservation_committed").put("receiptId", "synthetic-" + e.getString("id"))
            }
            "measure_input" -> {
                val request=e.getJSONObject("request");val profile=request.getJSONObject("modelProfile")
                val measurement=JSONObject().put("method","firebase_cloud_count_tokens").put("sdkVersion",request.getString("sdkVersion"))
                    .put("modelId",profile.getString("cloudModel")).put("modelConfigDigest",profile.getString("configDigest"))
                    .put("payloadSha256",request.getJSONObject("payload").getString("sha256")).put("mediaSha256",JSONObject.NULL)
                    .put("totalTokens",inputTokens ?: 1).put("startedAtMs",observedAt).put("finishedAtMs",observedAt).put("completeEnvelope",true).put("responseSha256","a".repeat(64))
                event.put("type","input_measured").put("measurements",JSONArray().put(measurement))
            }
            "invoke_sdk" -> {
                val request = e.getJSONObject("request")
                calls.incrementAndGet(); entered.complete(Unit)
                if (holdSdk) awaitCancellation()
                sdkGate?.await()
                val output = if (e.getString("task") == "plan") JSONObject().put("type", "plan").put("steps", JSONArray())
                    else JSONObject().put("type", "explain").put("claim", JSONObject().put("placeId", JSONObject.NULL).put("visited", false).put("sources", JSONArray()))
                event.put("type", "sdk_completed").put("request", request).put("provenance", "in_cloud")
                    .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0).put("finishReason", "stop").put("output", output)
                    .put("observation", JSONObject().put("sdkVersion", "13.3.0").put("modelId", "gemini-3.5-flash-lite")
                        .put("startedAtMs", request.getLong("dispatchedAtMs")).put("finishedAtMs", observedAt).put("traceId", e.getString("id")).put("usage", JSONObject.NULL))
            }
            "commit_artifact" -> event.put("type", "host_completed").put("success", true).put("receiptId", "synthetic-commit").put("records", JSONArray())
            "cancel_operation", "release_reservation" -> event.put("type", "cleanup_finished").put("success", true)
            else -> error("UNEXPECTED_EFFECT")
        }
        return event.toString()
    }
}
private class SyntheticCollectionPorts(private val fixture:JSONObject):MemoedPorts {
    var commands=0
    override suspend fun authority()=fixture.getJSONObject("authority").toString()
    override suspend fun execute(effect:String,context:MemoedExecutionContext):String {
        val e=JSONObject(effect);val kind=e.getString("kind");commands++
        check(kind in listOf("start_acquisition","capture_frame","stop_acquisition","store_context"))
        if(kind=="store_context") {
            val text=e.getString("manifestJson")
            val hash=java.security.MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)).joinToString(""){"%02x".format(it.toInt() and 255)}
            check(hash==e.getString("manifestSha256"));check(JSONObject(text).similar(e.getJSONObject("manifest")))
        }
        val event=JSONObject().put("effectId",e.getString("id"))
        if(kind=="capture_frame")return event.put("type","frame_received").put("asset",fixture.getJSONObject("frameAsset")).toString()
        return event.put("type","command_completed").put("success",true).put("receiptId","synthetic-os-or-store-receipt").toString()
    }
}
private class SourceProtocolPorts(private val source:JSONObject,private val transferAuthority:JSONObject?=null):MemoedPorts {
    private var persisted:JSONObject?=null
    var commands=0
    override suspend fun authority():String = transferAuthority?.toString() ?: JSONObject().put("ownerId",source.getString("ownerId")).put("sourceId",source.getString("id")).put("rowRevision",persisted?.getLong("rowRevision")?:0).put("contentRevision",persisted?.getLong("contentRevision")?:0).put("sourceEpoch",persisted?.getLong("sourceEpoch")?:source.getLong("sourceEpoch")).put("deleted",false).put("observedAtMs",20).toString()
    override suspend fun execute(effect:String,context:MemoedExecutionContext):String {
        val e=JSONObject(effect);commands++
        if(e.getString("kind")=="dispatch_transfer")return JSONObject().put("type","handoff_accepted").put("effectId",e.getString("id")).put("payloadSha256",e.getString("payloadSha256")).put("receiptId","synthetic-handoff").toString()
        val receipt=when(e.getString("kind")) {
            "stage_original"->{val o=e.getJSONObject("original");JSONObject().put("kind","original_staged").put("sha256",o.getString("sha256")).put("bytes",o.getLong("bytes")).put("handle",o.getString("handle")).put("receiptId","synthetic-original")}
            "commit_source"->{persisted=e.getJSONObject("source");JSONObject().put("kind","source_committed").put("sourceSha256",e.getString("sourceSha256")).put("outboxSha256",e.getString("outboxSha256")).put("version",e.getJSONObject("outbox").getJSONObject("version")).put("receiptId","synthetic-tx")}
            "apply_index"->JSONObject().put("kind","index_applied").put("projectionSha256",e.getString("projectionSha256")).put("version",e.getJSONObject("version")).put("purgedScopes",e.getJSONArray("purgeScopes")).put("receiptId","synthetic-index")
            else->error("UNEXPECTED_SOURCE_IO")
        }
        return JSONObject().put("type","receipt").put("effectId",e.getString("id")).put("receipt",receipt).toString()
    }
}
private suspend fun sourceProtocolConformance(path:String,core:(String)->String,scope:CoroutineScope) {
    val source=JSONObject(File(File(path).parentFile,"source-flow.json").readText()).getJSONObject("source")
    val ports=SourceProtocolPorts(source)
    val writer=MemoedRuntime(core,ports,SyntheticJournal(),scope,engine=MemoedEngine.SOURCE,clockDomain="source-clock",clock={20})
    writer.start(JSONObject().put("runId","kotlin-source").put("clockDomain","source-clock").put("startedAtMs",10).put("stopAtMs",1000).put("mutation",JSONObject().put("type","ingest").put("source",source)).toString())
    val saved=JSONObject(writer.run()!!);check(saved.getBoolean("saved")&&saved.getBoolean("indexed"));check(ports.commands==3)
    val version=JSONObject().put("rowRevision",1).put("contentRevision",1).put("sourceEpoch",3)
    val ref=JSONObject().put("sourceId",source.getString("id")).put("version",version)
    val intent=JSONObject().put("ownerId",source.getString("ownerId")).put("purpose","share").put("selections",JSONArray().put(JSONObject().put("sourceId",source.getString("id")).put("version",version).put("excerpt",JSONObject.NULL).put("includeOriginal",false))).put("collections",JSONArray().put(JSONObject().put("id","c1").put("body","선택한 공유본").put("sources",JSONArray().put(ref))))
    val preview=JSONObject(core(JSONObject().put("schemaVersion",1).put("operation","source_transfer_preview").put("intent",intent).put("sources",JSONArray().put(source)).toString())).getJSONObject("result")
    val a=JSONObject().put("ownerId",source.getString("ownerId")).put("scopeDigest",preview.getString("payloadSha256")).put("consentEpoch",1).put("sourceVersions",preview.getJSONObject("payload").getJSONArray("sources")).put("sync",false).put("share",true).put("cloudAi",false).put("revoked",false).put("observedAtMs",20).put("serverSequence",0)
    val share=MemoedRuntime(core,SourceProtocolPorts(source,a),SyntheticJournal(),scope,engine=MemoedEngine.SOURCE_TRANSFER,clockDomain="source-clock",clock={20})
    share.start(JSONObject().put("runId","kotlin-share").put("clockDomain","source-clock").put("startedAtMs",10).put("stopAtMs",1000).put("consentEpoch",1).put("intent",intent).put("sources",JSONArray().put(source)).put("reviewedSha256",preview.getString("payloadSha256")).toString())
    val view=JSONObject(share.run()!!);check(view.getString("phase")=="handed_off"&&!view.getBoolean("delivered"))
    println("Kotlin actual Rust JNI Source/transfer shared pump: original/TX/index + preview/handoff state PASS; synthetic I/O, no OS/Firebase certification")
}

private fun pttJson(value: Any?): String = when (value) {
    is JSONObject -> value.keys().asSequence().sorted().joinToString(",", "{", "}") {
        JSONObject.quote(it) + ":" + pttJson(value.get(it))
    }
    is JSONArray -> (0 until value.length()).joinToString(",", "[", "]") { pttJson(value.get(it)) }
    is String -> JSONObject.quote(value)
    null, JSONObject.NULL -> "null"
    else -> value.toString()
}

private fun pttSha(text: String) = java.security.MessageDigest.getInstance("SHA-256")
    .digest(text.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it.toInt() and 255) }

private enum class PttRegistrationScenario { SUCCESS, DENIED, SEQUENCE_CHANGED, ACK_LOST }

private suspend fun checkPttQueryRegistration(
    fixture: JSONObject, core: (String) -> String, scope: CoroutineScope, scenario: PttRegistrationScenario,
) {
    val transcript = "Find my saved beach references."
    val inputRef = "synthetic-ptt-audio"
    val config = JSONObject(fixture.getJSONObject("configuration").toString()).apply {
        getJSONObject("modelProfile").getJSONArray("modalities").put("audio")
    }
    val spec = JSONObject(fixture.getJSONObject("spec").toString()).apply {
        put("kind", "ptt_goal").put("inputRef", inputRef).put("inputText", JSONObject.NULL).put("locale", "en")
        put("media", JSONObject().put("contextRef", inputRef).put("clockDomain", "synthetic").put("acquisitionStartMs", 0)
            .put("acquisitionEndMs", 1000).put("frames", JSONArray()).put("audioSegments",
                JSONArray().put(JSONObject().put("id", inputRef).put("sha256", pttSha("synthetic audio"))
                    .put("mimeType", "audio/wav").put("startMs", 0).put("endMs", 1000).put("serializedBytes", 200))))
    }
    val dispatched = mutableListOf<String>()
    var registered = false
    var serverSequence = 1L
    var registrationAttempts = 0
    var missingWhenPlanWasMeasured = false
    val ports = object : MemoedPorts {
        override suspend fun authority() = SyntheticPorts().authority().let {
            JSONObject(it).put("serverSequence", serverSequence).toString()
        }

        override suspend fun registerPttQuery(change: String): String {
            val request = JSONObject(change)
            check(request.getString("runId") == spec.getString("runId"))
            check(request.getLong("leaseGeneration") == 1L && request.getLong("serverSequence") == serverSequence)
            check(request.isNull("priorQueryDigest") && request.getString("queryDigest") == pttSha(transcript))
            registrationAttempts++
            if (scenario == PttRegistrationScenario.DENIED) throw MemoedAuthorityException("authority_denied")
            if (scenario == PttRegistrationScenario.SEQUENCE_CHANGED && registrationAttempts == 1) {
                serverSequence++
                throw MemoedAuthorityException("stale_sequence")
            }
            if (!registered) {
                registered = true
                serverSequence++
            }
            if (scenario == PttRegistrationScenario.ACK_LOST && registrationAttempts == 1) {
                throw java.io.IOException("SYNTHETIC_ACK_LOST")
            }
            return JSONObject().put("queryDigest", pttSha(transcript)).put("queryGeneration", 1)
                .put("serverSequence", serverSequence).toString()
        }

        override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
            val command = JSONObject(effect)
            val result = JSONObject().put("effectId", command.getString("id"))
            return when (command.getString("kind")) {
                "measure_input" -> {
                    val req = command.getJSONObject("request")
                    if (req.getString("task") == "plan" && !registered) {
                        missingWhenPlanWasMeasured = true
                        return result.put("type", "input_measurement_failed").put("error", "unsupported").toString()
                    }
                    val profile = req.getJSONObject("modelProfile")
                    val media = req.optJSONObject("media")?.let { pttSha(pttJson(it)) } ?: JSONObject.NULL
                    val observation = JSONObject().put("method", "firebase_cloud_count_tokens")
                        .put("payloadSha256", req.getJSONObject("payload").getString("sha256")).put("mediaSha256", media)
                        .put("sdkVersion", req.getString("sdkVersion")).put("modelId", profile.getString("cloudModel"))
                        .put("modelConfigDigest", profile.getString("configDigest")).put("totalTokens", 1)
                        .put("startedAtMs", 1100).put("finishedAtMs", 1100).put("completeEnvelope", true)
                        .put("responseSha256", "a".repeat(64))
                    result.put("type", "input_measured").put("measurements", JSONArray().put(observation)).toString()
                }
                "invoke_sdk" -> {
                    val req = command.getJSONObject("request")
                    val task = req.getString("task")
                    dispatched.add(task)
                    val raw = when (task) {
                        "ptt_asr" -> JSONObject().put("type", "transcript").put("inputRef", inputRef)
                            .put("text", transcript).put("uncertainty", "low").put("method", "speech_transcription")
                            .toString()
                        "plan" -> """{"type":"plan","steps":[]}"""
                        "explain" -> """{"type":"explain","claim":{"placeId":null,"visited":false,"sources":[]}}"""
                        else -> error("UNEXPECTED_PTT_TASK")
                    }
                    result.put("type", "sdk_returned").put("request", req).put("provenance", "in_cloud")
                        .put("observedLocal", 0).put("observedCloud", 1).put("verifiedUnused", 0)
                        .put("finishReason", "stop").put("rawOutput", raw).put("observation", JSONObject()
                            .put("sdkVersion", req.getString("sdkVersion")).put("modelId", req.getJSONObject("modelProfile").getString("cloudModel"))
                            .put("startedAtMs", 1100).put("finishedAtMs", 1100).put("traceId", command.getString("id"))
                            .put("usage", JSONObject.NULL)).toString()
                }
                else -> SyntheticPorts().execute(effect, context)
            }
        }
    }
    val journal = SyntheticJournal()
    var runtime = MemoedRuntime(core, ports, journal, scope, clock = { 1100 })
    runtime.start(spec.toString(), config.toString())
    if (scenario == PttRegistrationScenario.ACK_LOST) {
        val failure = runCatching { runtime.run() }.exceptionOrNull()
        check(failure is java.io.IOException && dispatched == listOf("ptt_asr")) {
            "PTT_REGISTRATION_ACK_LOSS_MUST_PRESERVE_RUN status=${runtime.view()}"
        }
        runtime = MemoedRuntime(core, ports, journal, scope, clock = { 1100 })
        runtime.restore(spec.getString("runId"))
    }
    val view = JSONObject(checkNotNull(runtime.run()))
    val state = JSONObject(checkNotNull(runtime.snapshot())).getJSONObject("state")
    if (scenario == PttRegistrationScenario.DENIED) {
        check(!missingWhenPlanWasMeasured && !registered && dispatched == listOf("ptt_asr"))
        check(view.getString("status") == "invalidated" && view.isNull("artifact") && registrationAttempts == 1)
        return
    }
    check(!missingWhenPlanWasMeasured && registered) {
        "PTT_PLAN_REQUIRES_SERVER_QUERY_REGISTRATION status=${view.getString("status")} dispatches=$dispatched query=${state.optString("pttQuery")} reason=${state.optString("reason")}"
    }
    check(dispatched == listOf("ptt_asr", "plan", "explain") && view.getString("status") == "completed")
    check(registrationAttempts == if (scenario == PttRegistrationScenario.SUCCESS) 1 else 2)
}

fun main(args: Array<String>) = runBlocking {
    val fixture = JSONObject(File(args.single()).readText())
    val core: (String) -> String = { MemoedCore.process(it.toByteArray(Charsets.UTF_8)).toString(Charsets.UTF_8) }
    val portScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    try {
        for (lost in listOf(false, true)) {
            val journal = SyntheticJournal(); val ports = SyntheticPorts(lost)
            val runtime = MemoedRuntime(core, ports, journal, portScope) { 1100 }
            runtime.start(fixture.getJSONObject("spec").toString(), fixture.getJSONObject("configuration").toString())
            runtime.send("""{"type":"tick"}""")
            check(JSONObject(runtime.snapshot()!!).getJSONObject("state").getLong("revision") == 1L);check(ports.calls.get() == 0)
            val view = JSONObject(runtime.run()!!)
            val state = JSONObject(runtime.snapshot()!!).getJSONObject("state")
            check(view.getString("status")==state.getString("status"))
            if (lost) {
                check(state.getString("reason") == "host_reservation_unknown");check(state.getJSONObject("ledger").getInt("unknown") == 1);check(ports.calls.get() == 0)
            } else {
                check(state.getString("status") == "completed");check(ports.calls.get() == 2);check(journal.outcomes.size == 9)
                val restored = MemoedRuntime(core, ports, journal, portScope) { 1100 };restored.restore("synthetic-goal-1");restored.run();check(ports.calls.get() == 2)
                ports.observedAt = 100000
                val fresh = MemoedRuntime(core, ports, journal, portScope) { 100000 }
                val freshView = JSONObject(fresh.restore("synthetic-goal-1"))
                check(freshView.getString("status") == "completed"); check(freshView.getLong("verifiedAtMs") == 100000L)
                ports.epoch = 2
                val hidden = JSONObject(fresh.refresh())
                check(hidden.getString("status") == "invalidated"); check(hidden.isNull("artifact")); check(ports.calls.get() == 2)

            }
        }
        for(tokens in listOf(1,99999)) {
            val journal=SyntheticJournal();val ports=SyntheticPorts(inputTokens=tokens)
            val runtime=MemoedRuntime(core,ports,journal,portScope) { 1100 }
            runtime.start(fixture.getJSONObject("spec").toString(),fixture.getJSONObject("configuration").toString())
            val view=JSONObject(runtime.run()!!)
            check(view.getString("status")==if(tokens==1) "completed" else "failed")
            check(ports.calls.get()==if(tokens==1) 2 else 0);check(journal.outcomes.size==if(tokens==1) 9 else 2)
        }
        run {
            val journal = SyntheticJournal(); val ports = SyntheticPorts()
            val runtime = MemoedRuntime(core, ports, journal, portScope) { 1100 }
            runtime.start(fixture.getJSONObject("spec").toString(), fixture.getJSONObject("configuration").toString())
            runtime.step(); runtime.step(); runtime.step(); journal.crashOnCompletion = true
            try { runtime.step(); error("CRASH_NOT_INJECTED") } catch (e: IllegalStateException) { check(e.message == "SIMULATED_PROCESS_EXIT") }
            val recovered = MemoedRuntime(core, ports, journal, portScope) { 1100 }
            recovered.restore("synthetic-goal-1")
            check(JSONObject(recovered.run()!!).getString("status") == "completed")
            check(ports.calls.get() == 2); check(journal.outcomes.size == 9)
        }
        for (refresh in listOf(false, true)) {
            val clock=java.util.concurrent.atomic.AtomicLong(1100)
            val gate=CompletableDeferred<Unit>();val journal=SyntheticJournal();val ports=SyntheticPorts(sdkGate=gate)
            val runtime=MemoedRuntime(core,ports,journal,portScope,clock={clock.get()})
            runtime.start(fixture.getJSONObject("spec").toString(),fixture.getJSONObject("configuration").toString())
            val running=async { runtime.run() };withTimeout(5000) { ports.entered.await() }
            clock.set(32000);ports.observedAt=32000
            if(refresh) runtime.refresh() else runtime.run()
            check(JSONObject(runtime.snapshot()!!).getJSONObject("state").getString("status")=="in_flight")
            gate.complete(Unit);withTimeout(5000) { running.await() }
            check(JSONObject(runtime.view()!!).getString("status")=="completed");check(ports.calls.get()==2)
        }
        val journal = SyntheticJournal(); val ports = SyntheticPorts()
        val original = MemoedRuntime(core, ports, journal, portScope) { 1100 }
        original.start(fixture.getJSONObject("spec").toString(), fixture.getJSONObject("configuration").toString());original.step();original.step();original.step()
        val restored = MemoedRuntime(core, ports, journal, portScope) { 47000 };restored.restore("synthetic-goal-1")
        check(JSONObject(restored.run()!!).getString("status") == "expired");check(ports.calls.get() == 0)
        val blocked = SyntheticPorts(holdSdk = true);val cancelJournal = SyntheticJournal()
        val cancelling = MemoedRuntime(core, blocked, cancelJournal, portScope) { 1100 }
        cancelling.start(fixture.getJSONObject("spec").toString(), fixture.getJSONObject("configuration").toString())
        val job = async { cancelling.run() };blocked.entered.await();cancelling.cancel();job.await()
        val cancelled = JSONObject(cancelling.snapshot()!!).getJSONObject("state")
        check(cancelled.getString("status") == "cancelled");check(cancelled.getJSONObject("ledger").getInt("unknown") == 1);check(blocked.calls.get() == 1)
        run {
            val gate=CompletableDeferred<Unit>();val entered=CompletableDeferred<Unit>();val durable=SyntheticJournal();val base=SyntheticPorts()
            val held=object:MemoedPorts {
                override suspend fun authority()=base.authority()
                override suspend fun execute(effect:String,context:MemoedExecutionContext):String {
                    val e=JSONObject(effect)
                    if(e.getString("kind")!="reserve_attempts")return base.execute(effect,context)
                    entered.complete(Unit)
                    return withContext(NonCancellable) {gate.await();JSONObject().put("type","reservation_committed").put("effectId",e.getString("id")).put("receiptId","late-actual-reservation").toString()}
                }
            }
            val r=MemoedRuntime(core,held,durable,portScope,clock={1100})
            r.start(fixture.getJSONObject("spec").toString(),fixture.getJSONObject("configuration").toString())
            val running=async {r.run()};withTimeout(5000){entered.await()};r.cancel();gate.complete(Unit);withTimeout(5000){running.await()};r.run()
            val state=JSONObject(r.snapshot()!!).getJSONObject("state")
            check(state.getString("status")=="cancelled");check(state.getJSONObject("ledger").getInt("unknown")==0) {"LATE_COMMITTED_RESERVATION_WAS_LOST"}
            check("reservation_committed" in durable.recordedTypes());check(base.calls.get()==0)
        }
        run {
            val gate = CompletableDeferred<Unit>();val journal = SyntheticJournal();val ports = SyntheticPorts(sdkGate = gate)
            val observedCompletion = CompletableDeferred<Unit>()
            val runtime = MemoedRuntime(core, ports, journal, portScope,
                onView = { view -> if (JSONObject(view).getJSONObject("ledger").getInt("committed") == 1) observedCompletion.complete(Unit) },
                clock = { 1100 })
            runtime.start(fixture.getJSONObject("spec").toString(), fixture.getJSONObject("configuration").toString())
            val uiWaiter = launch { runtime.run() };ports.entered.await();uiWaiter.cancelAndJoin()
            check("effect_failed" !in journal.recordedTypes()) { "UI_WAITER_IS_NOT_EFFECT_FAILURE" }
            gate.complete(Unit)
            withTimeout(5000) { observedCompletion.await() }
            check("sdk_completed" in journal.recordedTypes())
            check(JSONObject(runtime.run()!!).getString("status") == "completed")
            check(ports.calls.get() == 2);check(journal.recordedTypes().count { it == "sdk_completed" } == 2)
        }
        run {
            val f=JSONObject(File(File(args.single()).parentFile,"collection.json").readText())
            val journal=SyntheticJournal();val ports=SyntheticCollectionPorts(f)
            check(runCatching {MemoedRuntime(core,ports,SyntheticJournal(),portScope,engine=MemoedEngine.COLLECTION,clockDomain="host-monotonic")}.exceptionOrNull() is IllegalArgumentException) {"COLLECTION_MISSING_CLOCK_ACCEPTED"}
            val r=MemoedRuntime(core,ports,journal,portScope,engine=MemoedEngine.COLLECTION,clockDomain="host-monotonic",clock={2300})
            r.start(f.getJSONObject("spec").toString());r.run();check(ports.commands==0)
            r.send("""{"type":"tick"}""");r.run()
            r.send("""{"type":"request_frame","targetId":"synthetic-window"}""");r.run()
            r.send("""{"type":"release"}""");val view=JSONObject(r.run()!!)
            check(view.getString("phase")=="saved" && view.getInt("imageCount")==1)
            val restored=MemoedRuntime(core,ports,journal,portScope,engine=MemoedEngine.COLLECTION,clockDomain="host-monotonic",clock={3000})
            restored.restore("synthetic-collection");restored.run();check(ports.commands==4)
            println("Kotlin shared collection pump + actual JNI: hold/no early OS, frame, release/drain/Store ACK, saved restore/no replay PASS; synthetic OS/Store, SDK0")
        }
        for (scenario in PttRegistrationScenario.entries) {
            checkPttQueryRegistration(fixture, core, portScope, scenario)
            println("Android PTT registration ${scenario.name}: PASS")
        }
        sourceProtocolConformance(args.single(),core,portScope)
        println("Kotlin coroutines + actual Rust JNI: full task, strict no-op Tick, lost ACK, restore/no replay, recorded outcome crash recovery, UI waiter cancellation/late observer, expired restore/no dispatch, cancel/UNKNOWN PASS (synthetic ports)")
    } finally { portScope.cancel() }
}
