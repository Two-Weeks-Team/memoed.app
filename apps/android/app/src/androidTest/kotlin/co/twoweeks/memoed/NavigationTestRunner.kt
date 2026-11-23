package co.twoweeks.memoed

import android.app.Activity
import android.app.Application
import android.app.Instrumentation
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import android.test.InstrumentationTestRunner
import java.util.concurrent.atomic.AtomicInteger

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

    override fun newApplication(loader: ClassLoader, className: String, context: Context): Application =
        if (className == MemoedApplication::class.java.name) {
            Instrumentation.newApplication(NavigationTestApplication::class.java, context)
        } else super.newApplication(loader, className, context)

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

class NavigationTestApplication : MemoedApplication() {
    val voiceCaptures = AtomicInteger()

    override suspend fun captureQuestionAudio(stop: () -> Boolean): ByteArray? {
        var seeded = false
        return collectVoiceQuestion(stop, { false }) { samples, limit ->
            if (seeded) 0
            else {
                seeded = true
                samples.fill(73, toIndex = limit)
                voiceCaptures.incrementAndGet()
                limit
            }
        }
    }
}
