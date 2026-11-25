package co.twoweeks.memoed

import com.google.firebase.FirebaseApp
import com.google.firebase.appcheck.FirebaseAppCheck

/** Installs the build type's App Check provider (debug: debug provider, release: Play Integrity) once per app. */
internal object MemoedAppCheck {
    private var configuredApp: FirebaseApp? = null

    @Synchronized
    fun of(app: FirebaseApp): FirebaseAppCheck {
        val appCheck = FirebaseAppCheck.getInstance(app)
        if (configuredApp !== app) {
            appCheck.installAppCheckProviderFactory(memoedAppCheckProviderFactory(), false)
            configuredApp = app
        }
        return appCheck
    }
}
