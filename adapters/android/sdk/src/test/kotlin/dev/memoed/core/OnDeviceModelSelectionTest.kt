package dev.memoed.core

import com.google.firebase.ai.InferenceMode
import com.google.firebase.ai.OnDeviceModelOption
import com.google.firebase.ai.type.PublicPreviewAPI
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

@OptIn(PublicPreviewAPI::class)
class OnDeviceModelSelectionTest {
    @Test fun localAndPreferModesSelectThePreviewCategory() {
        for (mode in listOf(InferenceMode.ONLY_ON_DEVICE, InferenceMode.PREFER_ON_DEVICE, InferenceMode.PREFER_IN_CLOUD)) {
            val config = MemoedFirebaseSdkPort.onDeviceConfiguration(mode, 37, candidateCount = 3)
            assertEquals(mode, config.mode)
            assertEquals(OnDeviceModelOption.PREVIEW, config.modelOption)
            assertEquals(37, config.maxOutputTokens)
            assertEquals(3, config.candidateCount)
        }
    }

    @Test fun cloudOnlyDoesNotSelectALocalModel() {
        val config = MemoedFirebaseSdkPort.onDeviceConfiguration(InferenceMode.ONLY_IN_CLOUD, 13)
        assertEquals(InferenceMode.ONLY_IN_CLOUD, config.mode)
        assertNull(config.modelOption)
        assertEquals(13, config.maxOutputTokens)
    }
}
