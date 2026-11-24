package co.twoweeks.memoed

import com.google.mlkit.genai.common.FeatureStatus
import com.google.mlkit.genai.common.GenAiException
import com.google.mlkit.genai.prompt.Feature
import com.google.mlkit.genai.prompt.Generation
import com.google.mlkit.genai.prompt.GenerativeModel
import com.google.mlkit.genai.prompt.TextPart
import com.google.mlkit.genai.prompt.generateContentRequest
import com.google.mlkit.genai.prompt.generateTypedContentRequest
import com.google.mlkit.genai.schema.annotations.Generable
import com.google.mlkit.genai.schema.annotations.Guide
import dev.memoed.core.MemoedFirebaseSdkPort
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanInput
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanResult
import org.json.JSONArray
import org.json.JSONObject

internal suspend fun firebaseTextDevice(): Questions.TextDevice? {
    val (model, sdk) = MemoedFirebaseSdkPort.readyTextDevice(MlKitPlanDevice) ?: return null
    return Questions.TextDevice(model, typedPlan = true) { effect, authorize ->
        if (JSONObject(effect).getString("kind") == "measure_input") {
            sdk.measure(effect, authorize)
        } else {
            sdk.invoke(effect, authorizeDispatch = authorize)
        }
    }
}

@Generable
data class MlKitQuestionPlan(
    @Guide(enumValues = ["plan"]) val type: String,
    val steps: List<MlKitQuestionStep>,
)

@Generable
data class MlKitQuestionStep(
    @Guide(enumValues = ["search_sources", "get_evidence", "get_related", "read_saved_source"]) val tool: String,
    val sources: List<MlKitQuestionSource>,
)

@Generable
data class MlKitQuestionSource(val originalId: String, val revision: Long)

private fun MlKitQuestionPlan.json() = JSONObject().put("type", type).put("steps", JSONArray(steps.map { step ->
    JSONObject().put("tool", step.tool).put("sources", JSONArray(step.sources.map {
        JSONObject().put("originalId", it.originalId).put("revision", it.revision)
    }))
}))

internal fun mlKitPlanRequest(input: TypedPlanInput) = generateTypedContentRequest(
    generateContentRequest(TextPart(input.prompt)) {
        maxOutputTokens = input.maxOutputTokens
        candidateCount = 1
    },
    MlKitQuestionPlan::class,
    includeSchemaInPrompt = true,
)

/**
 * AICore refuses ML Kit use while the app is not in the foreground ([ErrorCode 30] Background usage is blocked). The
 * port reports that refusal as an unmeasured, retryable state instead of an unknown failure; other errors pass through.
 */
internal suspend fun <T> foregroundOnly(call: suspend () -> T): T = try {
    call()
} catch (refused: GenAiException) {
    if (refused.errorCode == GenAiException.ErrorCode.BACKGROUND_USE_BLOCKED) {
        throw MemoedFirebaseSdkPort.BackgroundUseBlocked(refused)
    }
    throw refused
}

private object MlKitPlanDevice : MemoedFirebaseSdkPort.TypedPlanDevice {
    private suspend fun <T> withModel(input: TypedPlanInput, dispatch: suspend (GenerativeModel) -> T): T {
        val model = Generation.getClient()
        try {
            if (model.checkStatus() != FeatureStatus.AVAILABLE || model.getBaseModelName() != input.model ||
                Feature.STRUCTURED_OUTPUT !in model.getAvailableFeatures()) throw UnsupportedOperationException()
            return dispatch(model)
        } finally {
            model.close()
        }
    }

    override suspend fun count(request: TypedPlanInput, authorize: suspend () -> Unit): Int = foregroundOnly {
        withModel(request) { model ->
            val typed = mlKitPlanRequest(request)
            authorize()
            model.countTokens(typed).totalTokens
        }
    }

    override suspend fun generate(request: TypedPlanInput, authorize: suspend () -> Unit): TypedPlanResult =
        withModel(request) { model ->
            val typed = mlKitPlanRequest(request)
            authorize()
            val candidates = model.generateContent(typed).candidates
            val only = candidates.singleOrNull()
            TypedPlanResult(candidates.size, only?.finishReason, only?.response?.json())
        }
}
