package co.twoweeks.memoed

import android.content.ComponentName
import android.content.Intent

class CameraLifecycleApplication : MemoedApplication() {
    override fun cameraIntent(intent: Intent): Intent =
        intent.setComponent(ComponentName("$packageName.test", "co.twoweeks.memoed.SyntheticCameraActivity"))
            .putExtra("syntheticCameraMode", "hold")
}
