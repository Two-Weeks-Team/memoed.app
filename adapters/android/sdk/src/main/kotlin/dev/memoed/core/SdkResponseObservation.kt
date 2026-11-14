package dev.memoed.core

import com.google.firebase.ai.InferenceSource
import com.google.firebase.ai.type.*
import org.json.JSONObject

/** Rich SDK exceptions are completed observations; Rust still rejects unsafe output. */
internal suspend fun generateObservedResponse(generate: suspend () -> GenerateContentResponse): GenerateContentResponse =
    try { generate() }
    catch (error: ResponseStoppedException) { error.response }
    catch (error: PromptBlockedException) { error.response ?: throw error }

@OptIn(PublicPreviewAPI::class)
internal fun sdkResponseEvent(effect: JSONObject, response: GenerateContentResponse, sdkVersion: String, started: Long, finished: Long): String {
    val id=effect.getString("id");val request=effect.getJSONObject("request");val profile=request.getJSONObject("modelProfile")
    val local=response.inferenceSource==InferenceSource.ON_DEVICE;val cloud=response.inferenceSource==InferenceSource.IN_CLOUD
    val usage=response.usageMetadata?.let { u -> JSONObject().put("inputTokens",u.promptTokenCount).put("outputTokens",u.candidatesTokenCount ?: JSONObject.NULL).put("thinkingTokens",u.thoughtsTokenCount).put("cachedTokens",u.cachedContentTokenCount) } ?: JSONObject.NULL
    val reason=response.candidates.firstOrNull()?.finishReason
    val finish=when { reason==FinishReason.STOP -> "stop"; local&&reason==null -> "stop"; reason==FinishReason.MAX_TOKENS -> "max_tokens"; reason==FinishReason.SAFETY||response.promptFeedback?.blockReason!=null -> "safety"; else -> "other" }
    return JSONObject().put("type","sdk_returned").put("effectId",id).put("request",request)
        .put("provenance",if(local) "on_device" else if(cloud) "in_cloud" else "unknown")
        .put("observedLocal",if(local) 1 else 0).put("observedCloud",if(cloud) 1 else 0).put("verifiedUnused",0)
        .put("finishReason",finish).put("rawOutput",response.text ?: "")
        .put("observation",JSONObject().put("sdkVersion",sdkVersion).put("modelId",if(local) profile.getString("localModel") else profile.getString("cloudModel"))
            .put("returnedModelId",response.modelVersion ?: JSONObject.NULL).put("startedAtMs",started).put("finishedAtMs",finished).put("traceId",id).put("usage",usage).put("rawSha256",JSONObject.NULL)).toString()
}
