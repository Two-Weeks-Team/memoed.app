package co.twoweeks.memoed

import android.test.InstrumentationTestCase
import android.util.Log
import co.twoweeks.memoed.store.ProtectedStore
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/** Opt-in metadata export after a normal-app question settles; dispatches no inference and writes no question/consent.
 * Opening ProtectedStore still performs its normal schema, readiness and lease initialization. */
@Suppress("DEPRECATION")
class QuestionDiagnosticsTest : InstrumentationTestCase() {
    /** Reads only analysis of the explicitly selected original hash; never starts or retries it. */
    fun testOptInMediaAnalysisMetadata() {
        val runner = instrumentation as NavigationTestRunner
        if (!runner.questionDiagnostics) return
        val digest = runner.mediaDiagnosticsSha256 ?: return
        require(digest.matches(Regex("[0-9a-f]{64}")))
        val context = instrumentation.targetContext
        // The product's normal local recovery initializes the feed; it performs no SDK dispatch.
        val ids = AppServices.open(context).use { services ->
            services.feedPage().records.filter { it.media?.digest == digest }.map { it.id }
        }
        ProtectedStore(context, AppServices.OWNER).use { store ->
            val generation = store.generation()
            val rows = JSONArray()
            for (id in ids) {
                val source = JSONObject(checkNotNull(store.source(id)))
                if (source.getJSONObject("original").getString("sha256") != digest) continue
                val row = JSONObject().put("sourceId", id).put("originalSha256", digest)
                    .put("contentAttached", !source.isNull("content")).put("rowRevision", source.getLong("rowRevision"))
                store.mediaAnalysisRun(id, generation)?.let { runId ->
                    val loaded = JSONObject(checkNotNull(store.mediaAnalysisJournal(runId, id, generation).load()))
                    val state = loaded.getJSONObject("state")
                    row.put("runId", runId)
                    for (key in listOf("status", "reason", "hostFailures", "inferenceError", "ledger", "traces",
                        "inputMeasurements", "reservations", "pending", "cleanupTarget", "revision")) {
                        if (state.has(key)) row.put(key, state.get(key))
                    }
                    val spec = state.getJSONObject("spec")
                    row.put("startedAtMs", spec.opt("nowMs")).put("deadlineMs", spec.opt("deadlineMs"))
                }
                rows.put(row)
            }
            File(context.filesDir, "media-analysis-diagnostics.json").writeText(JSONObject()
                .put("cloudAiConsent", store.purposeConsent().cloudAi).put("analyses", rows).toString())
        }
    }

    fun testOptInLatestQuestionMetadata() {
        if (!(instrumentation as NavigationTestRunner).questionDiagnostics) return
        val context = instrumentation.targetContext
        ProtectedStore(context, AppServices.OWNER).use { store ->
            val generation = store.generation()
            val report = JSONObject().put("schema", "memoed-question-diagnostics/v1")
                .put("cloudAiConsent", store.purposeConsent().cloudAi)
            store.latestQuestion(generation)?.let { id ->
                val loaded = JSONObject(checkNotNull(store.questionJournal(id, generation).load()))
                val state = loaded.getJSONObject("state")
                report.put("runId", id).put("status", state.opt("status")).put("reason", state.opt("reason"))
                    .put("hostFailures", state.optJSONArray("hostFailures") ?: JSONArray())
                    .put("selection", state.opt("selection")).put("endedAtMs", state.opt("lastNowMs"))
                state.optJSONObject("spec")?.let { spec ->
                    report.put("runStartedAtMs", spec.opt("nowMs")).put("deadlineMs", spec.opt("deadlineMs"))
                }
                loaded.optJSONObject("view")?.let { view ->
                    val artifact = view.optJSONObject("artifact")
                    report.put("publishedArtifactPresent", artifact != null)
                    artifact?.optJSONObject("answer")?.let { answer ->
                        report.put("answerStatus", answer.opt("status")).put("answerOrigin", answer.opt("origin"))
                    }
                }
                val ledger = state.optJSONObject("ledger")
                report.put("ledger", JSONObject().apply {
                    for (key in listOf("logicalCalls", "observedCloud", "observedLocal", "limit", "reserved", "committed", "unknown", "cloudReserved")) {
                        if (ledger?.has(key) == true) put(key, ledger.get(key))
                    }
                })
                fun metadataRows(name: String, keys: List<String>) = JSONArray().apply {
                    val source = state.optJSONArray(name) ?: return@apply
                    for (index in 0 until source.length()) {
                        val row = source.getJSONObject(index)
                        put(JSONObject().apply { for (key in keys) if (row.has(key)) put(key, row.get(key)) })
                    }
                }
                report.put("traces", metadataRows("traces", listOf("request", "observation", "provenance", "error",
                    "observedCloud", "observedLocal", "verifiedUnused", "finishReason", "typedPlanReceiptV1")))
                // Core retains every dispatch trace for this bounded run; only a completed snapshot is final.
                report.put("traceHistoryComplete", state.optString("status") == "completed" && state.has("traces"))
                report.put("inputMeasurements", metadataRows("inputMeasurements", listOf("method", "sdkVersion",
                    "modelId", "modelConfigDigest", "payloadSha256", "mediaSha256", "responseSha256",
                    "startedAtMs", "finishedAtMs", "totalTokens", "completeEnvelope")))
            }
            // The app's private directory retains the run ID for joining its server export; no original or token is copied.
            File(context.filesDir, "question-diagnostics.json").writeText(report.toString())
            Log.i("MemoedQuestionDiagnostics", report.toString())
        }
    }
}
