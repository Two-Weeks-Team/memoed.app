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
                    for (key in listOf("logicalCalls", "observedCloud", "observedLocal", "reservedAttempts", "attempts")) {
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
                    "observedCloud", "observedLocal", "verifiedUnused", "finishReason")))
                report.put("inputMeasurements", metadataRows("inputMeasurements", listOf("method", "sdkVersion",
                    "modelId", "startedAtMs", "finishedAtMs", "totalTokens", "completeEnvelope")))
            }
            // The app's private directory retains the run ID for joining its server export; no original or token is copied.
            File(context.filesDir, "question-diagnostics.json").writeText(report.toString())
            Log.i("MemoedQuestionDiagnostics", report.toString())
        }
    }
}
