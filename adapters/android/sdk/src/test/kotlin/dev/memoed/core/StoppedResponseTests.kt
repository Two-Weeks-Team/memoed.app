package dev.memoed.core

import com.google.firebase.ai.InferenceSource
import com.google.firebase.ai.type.*
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

@OptIn(PublicPreviewAPI::class)
class StoppedResponseTests {
    // The SDK constructors are Kotlin-internal, public JVM constructors. This
    // test creates genuine pinned SDK values without a network/model call.
    private fun response(): GenerateContentResponse {
        val candidate = Candidate::class.java.declaredConstructors.single { it.parameterCount == 7 }
            .newInstance(Content.Builder().text("Original partial response").build(), emptyList<SafetyRating>(), null, FinishReason.MAX_TOKENS, null, null, null)
        val usage = UsageMetadata::class.java.declaredConstructors.single { it.parameterCount == 10 }
            .newInstance(12, 3, 15, 0, emptyList<Any>(), emptyList<Any>(), emptyList<Any>(), 0, 0, emptyList<Any>())
        return GenerateContentResponse::class.java.declaredConstructors.single { it.parameterCount == 5 }
            .newInstance(listOf(candidate), InferenceSource.IN_CLOUD, null, usage, "reported-model") as GenerateContentResponse
    }
    @Test fun stoppedResponsePreservesKnownDispatchTextUsageAndFinishReason() = runBlocking {
        val response=response()
        val stopped=ResponseStoppedException::class.java.declaredConstructors.single { it.parameterCount == 2 }.newInstance(response,null) as ResponseStoppedException
        val observed=generateObservedResponse { throw stopped }
        assertSame(response,observed)
        val effect=JSONObject().put("id","test:1").put("request",JSONObject().put("modelProfile",JSONObject().put("localModel","local").put("cloudModel","cloud")))
        val event=JSONObject(sdkResponseEvent(effect,observed,"18.2.0",1000,1001))
        assertEquals("sdk_returned",event.getString("type"));assertEquals("max_tokens",event.getString("finishReason"))
        assertEquals(1,event.getInt("observedCloud"));assertEquals(0,event.getInt("observedLocal"))
        assertEquals("Original partial response",event.getString("rawOutput"))
        assertEquals("reported-model",event.getJSONObject("observation").getString("returnedModelId"))
        assertEquals(12,event.getJSONObject("observation").getJSONObject("usage").getInt("inputTokens"))
    }
    @Test fun blockedResponseIsRetainedButAnExceptionWithoutResponseStillFails() = runBlocking {
        val response=response()
        val blocked=PromptBlockedException::class.java.declaredConstructors.single { it.parameterCount == 3 }.newInstance(response,null,"blocked") as PromptBlockedException
        assertSame(response,generateObservedResponse { throw blocked })
        val missing=PromptBlockedException::class.java.declaredConstructors.single { it.parameterCount == 3 }.newInstance(null,null,"blocked") as PromptBlockedException
        try { generateObservedResponse {throw missing};fail("must not invent a completed response") } catch(actual:PromptBlockedException){assertSame(missing,actual)}
    }
}
