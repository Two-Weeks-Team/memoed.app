package co.twoweeks.memoed

import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.OnDeviceModelOption
import com.google.firebase.ai.type.PublicPreviewAPI
import dev.memoed.core.MemoedFirebaseSdkPort.TypedPlanInput
import org.junit.Assert.assertEquals
import org.junit.Test

@OptIn(PublicPreviewAPI::class)
class FirebasePlanModelSelectionTest {
    @Test fun typedPlanMeasuresAndGeneratesWithPreviewModel() {
        val request = firebasePlanRequest(TypedPlanInput("synthetic plan", 37, "nano-v4-synthetic"))
        val config = request.onDeviceConfig()
        assertEquals(InferenceMode.ONLY_ON_DEVICE, config.mode)
        assertEquals(OnDeviceModelOption.PREVIEW, config.modelOption)
        assertEquals(37, config.maxOutputTokens)
        assertEquals(1, config.candidateCount)
    }
}
