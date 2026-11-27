package co.twoweeks.memoed

import com.google.firebase.FirebaseApp
import com.google.firebase.ai.FirebaseAI
import com.google.firebase.ai.GenerativeModel
import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.InferenceSource
import com.google.firebase.ai.OnDeviceModelStatus
import com.google.firebase.ai.annotations.Generable
import com.google.firebase.ai.annotations.Guide
import com.google.firebase.ai.type.FinishReason
import com.google.firebase.ai.type.GenerativeBackend
import com.google.firebase.ai.type.GenerationConfig
import com.google.firebase.ai.type.JsonSchema
import com.google.firebase.ai.type.PublicPreviewAPI
import dev.memoed.core.MemoedFirebaseSdkPort
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanInput
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanResult
import kotlin.coroutines.cancellation.CancellationException
import org.json.JSONArray
import org.json.JSONObject

internal suspend fun firebaseTextDevice(): Questions.TextDevice? {
    val (model, sdk) = MemoedFirebaseSdkPort.readyTextDevice(FirebasePlanDevice) ?: return null
    return Questions.TextDevice(model, typedPlan = true) { effect, authorize ->
        if (JSONObject(effect).getString("kind") == "measure_input") {
            sdk.measure(effect, authorize)
        } else {
            sdk.invoke(effect, authorizeDispatch = authorize)
        }
    }
}

/*
 * The typed plan schema. Firebase AI Logic's KSP processor (firebase-ai-ksp-processor) generates `firebaseAISchema()`
 * from these classes; on-device and hybrid structured output require it (manual JsonSchema is cloud-only).
 * Each class needs an empty companion object for the generated extension.
 */
@Generable
data class TypedQuestionPlan(
    @Guide(enumValues = ["plan"]) val type: String,
    val steps: List<TypedQuestionStep>,
) {
    companion object
}

@Generable
data class TypedQuestionStep(
    @Guide(enumValues = ["search_sources", "get_evidence", "get_related", "read_saved_source"]) val tool: String,
    val sources: List<TypedQuestionSource>,
) {
    companion object
}

@Generable
data class TypedQuestionSource(val originalId: String, val revision: Long) {
    companion object
}

private fun TypedQuestionPlan.json() = JSONObject().put("type", type).put("steps", JSONArray(steps.map { step ->
    JSONObject().put("tool", step.tool).put("sources", JSONArray(step.sources.map {
        JSONObject().put("originalId", it.originalId).put("revision", it.revision)
    }))
}))

/**
 * Everything a typed plan measurement and its dispatch send to Firebase AI Logic. Both are built from the same
 * [TypedPlanInput], so the counted and the generated request carry the same prompt and on-device configuration.
 * The model always runs in `ONLY_ON_DEVICE` mode: the SDK throws instead of falling back to the cloud model.
 */
internal data class FirebasePlanRequest(
    val prompt: String,
    val maxOutputTokens: Int,
    val candidateCount: Int,
    val schema: JsonSchema<TypedQuestionPlan>,
) {
    /** The SDK inference mode, by name. Always `ONLY_ON_DEVICE`. */
    val mode: String get() = ONLY_ON_DEVICE

    @OptIn(PublicPreviewAPI::class)
    fun onDeviceConfig() = MemoedFirebaseSdkPort.onDeviceConfiguration(
        mode = InferenceMode.ONLY_ON_DEVICE,
        maxOutputTokens = maxOutputTokens,
        candidateCount = candidateCount,
    )

    companion object {
        const val ONLY_ON_DEVICE = "ONLY_ON_DEVICE"
    }
}

internal fun firebasePlanRequest(input: TypedPlanInput) = FirebasePlanRequest(
    prompt = input.prompt,
    maxOutputTokens = input.maxOutputTokens,
    candidateCount = 1,
    schema = TypedQuestionPlan.firebaseAISchema(),
)

/** Thrown when Firebase AI Logic reports a source other than the on-device model for an `ONLY_ON_DEVICE` dispatch. */
internal class OnDeviceProvenanceMismatch(source: String) : Exception("ON_DEVICE_PROVENANCE_MISMATCH:$source")

/**
 * AICore refuses on-device use while the app is not in the foreground. Firebase AI Logic On-Device 16.0.0-beta08 has
 * no error code of its own for it: the refusal arrives as a `FirebaseAIOnDeviceUnknownException` whose cause chain
 * keeps AICore's `[ErrorCode 30] Background usage is blocked` message. The port reports it as an unmeasured,
 * retryable state instead of an unknown failure; other errors pass through.
 */
internal suspend fun <T> foregroundOnly(call: suspend () -> T): T = try {
    call()
} catch (refused: Exception) {
    if (refused !is CancellationException && aiCoreBackgroundRefusal(refused)) {
        throw MemoedFirebaseSdkPort.BackgroundUseBlocked(refused)
    }
    throw refused
}

private const val AICORE_BACKGROUND_USE_BLOCKED = "[ErrorCode 30]"

internal fun aiCoreBackgroundRefusal(error: Throwable): Boolean =
    generateSequence(error) { it.cause.takeIf { cause -> cause !== it } }.take(8)
        .any { it.message?.trimStart()?.startsWith(AICORE_BACKGROUND_USE_BLOCKED) == true }

/** Firebase AI Logic finish reasons in the integer form the typed plan receipt records (0 stop, 1 max_tokens). */
private fun FinishReason?.receiptCode(): Int? = when (this) {
    null -> null
    FinishReason.STOP -> 0
    FinishReason.MAX_TOKENS -> 1
    else -> -1
}

@OptIn(PublicPreviewAPI::class)
private object FirebasePlanDevice : MemoedFirebaseSdkPort.TypedPlanDevice {
    // Required by the SDK even for ONLY_ON_DEVICE; this mode never calls it.
    private const val CLOUD_MODEL_UNUSED = "gemini-3.5-flash-lite"

    private suspend fun <T> withModel(
        input: TypedPlanInput,
        dispatch: suspend (GenerativeModel, FirebasePlanRequest) -> T,
    ): T {
        val app = try {
            FirebaseApp.getInstance()
        } catch (_: IllegalStateException) {
            throw UnsupportedOperationException()
        }
        val request = firebasePlanRequest(input)
        val model = FirebaseAI.getInstance(app, GenerativeBackend.googleAI()).generativeModel(
            modelName = CLOUD_MODEL_UNUSED,
            onDeviceConfig = request.onDeviceConfig(),
        )
        val local = model.onDeviceExtension ?: throw UnsupportedOperationException()
        if (local.checkStatus() != OnDeviceModelStatus.AVAILABLE || local.getModelName() != input.model) {
            throw UnsupportedOperationException()
        }
        return dispatch(model, request)
    }

    override suspend fun count(request: TypedPlanInput, authorize: suspend () -> Unit): Int = foregroundOnly {
        withModel(request) { model, plan ->
            authorize()
            model.countTokens(plan.prompt).totalTokens
        }
    }

    override suspend fun generate(request: TypedPlanInput, authorize: suspend () -> Unit): TypedPlanResult =
        withModel(request) { model, plan ->
            authorize()
            val generated = model.generateObject(plan.schema, plan.prompt)
            val response = generated.response
            if (response.inferenceSource != InferenceSource.ON_DEVICE) {
                throw OnDeviceProvenanceMismatch(response.inferenceSource.toString())
            }
            val candidates = response.candidates
            val only = candidates.singleOrNull()
            val typed = if (only == null) null else generated.getObject()
            TypedPlanResult(candidates.size, only?.finishReason.receiptCode(), typed?.json())
        }
}

/** The typed schema is shared with ONLY; the SDK owns the single PREFER fallback decision. */
@OptIn(PublicPreviewAPI::class)
internal class FirebaseHybridPlanDevice(private val app: suspend () -> FirebaseApp) : MemoedFirebaseSdkPort.HybridPlanDevice {
    private suspend fun model(input: MemoedFirebaseSdkPort.HybridPlanInput, mode: InferenceMode): GenerativeModel =
        FirebaseAI.getInstance(app(), GenerativeBackend.googleAI(), useLimitedUseAppCheckTokens = true).generativeModel(
            modelName = input.cloudModel,
            generationConfig = GenerationConfig.Builder().apply {
                maxOutputTokens = input.maxOutputTokens
                candidateCount = 1
            }.build(),
            onDeviceConfig = MemoedFirebaseSdkPort.onDeviceConfiguration(mode, input.maxOutputTokens),
        )

    override suspend fun count(request: MemoedFirebaseSdkPort.HybridPlanInput, mode: InferenceMode,
        authorize: suspend () -> Unit): Int = foregroundOnly {
        require(mode == InferenceMode.ONLY_ON_DEVICE || mode == InferenceMode.ONLY_IN_CLOUD)
        authorize()
        val model = model(request, mode)
        if (mode == InferenceMode.ONLY_ON_DEVICE) {
            val local = model.onDeviceExtension ?: throw UnsupportedOperationException()
            if (local.checkStatus() != OnDeviceModelStatus.AVAILABLE || local.getModelName() != request.localModel) {
                throw UnsupportedOperationException()
            }
        }
        authorize()
        model.countTokens(request.prompt).totalTokens
    }

    override suspend fun generate(request: MemoedFirebaseSdkPort.HybridPlanInput,
        authorize: suspend () -> Unit): MemoedFirebaseSdkPort.HybridPlanResult {
        require(request.mode == InferenceMode.PREFER_ON_DEVICE || request.mode == InferenceMode.ONLY_IN_CLOUD)
        val model = model(request, request.mode)
        authorize()
        val generated = model.generateObject(TypedQuestionPlan.firebaseAISchema(), request.prompt)
        val response = generated.response
        val only = response.candidates.singleOrNull()
        val usage = response.usageMetadata?.let {
            JSONObject().put("inputTokens", it.promptTokenCount).put("outputTokens", it.candidatesTokenCount ?: JSONObject.NULL)
                .put("thinkingTokens", it.thoughtsTokenCount).put("cachedTokens", it.cachedContentTokenCount)
        }
        return MemoedFirebaseSdkPort.HybridPlanResult(response.candidates.size, only?.finishReason.receiptCode(),
            if (only == null) null else generated.getObject()?.json(), response.inferenceSource, usage, response.modelVersion)
    }
}
