package co.twoweeks.memoed

import android.app.Activity
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.test.InstrumentationTestRunner

@Suppress("DEPRECATION")
class NavigationTestRunner : InstrumentationTestRunner() {
    var expectedLanguage: String? = null
        private set
    var fontScale: Float? = null
        private set

    override fun onCreate(arguments: Bundle) {
        expectedLanguage = arguments.getString("expectedLanguage")
        fontScale = arguments.getString("fontScale")?.toFloat()
        super.onCreate(arguments)
    }

    override fun newActivity(loader: ClassLoader, className: String, intent: Intent): Activity {
        return super.newActivity(loader, className, intent).apply {
            fontScale?.let { scale ->
                if (className == "co.twoweeks.memoed.MainActivity") {
                    applyOverrideConfiguration(Configuration().apply { fontScale = scale })
                }
            }
        }
    }
}
