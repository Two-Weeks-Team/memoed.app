package co.twoweeks.memoed

import dev.memoed.core.MemoedFirebaseSdkPort
import org.json.JSONObject

internal suspend fun firebaseTextDevice(): Questions.TextDevice? {
    val (model, sdk) = MemoedFirebaseSdkPort.readyTextDevice() ?: return null
    return Questions.TextDevice(model) { effect, authorize ->
        if (JSONObject(effect).getString("kind") == "measure_input") {
            sdk.measure(effect, authorize)
        } else {
            sdk.invoke(effect, authorizeDispatch = authorize)
        }
    }
}
