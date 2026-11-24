package co.twoweeks.memoed

import com.google.android.gms.tasks.Task
import com.google.firebase.FirebaseApp
import com.google.firebase.appcheck.FirebaseAppCheck
import com.google.firebase.appcheck.playintegrity.PlayIntegrityAppCheckProviderFactory
import com.google.firebase.auth.FirebaseAuth
import dev.memoed.core.MemoedFirebaseSdkPort
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeout
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal class FirebaseVoiceSession private constructor(
    private val app: FirebaseApp,
    private val auth: FirebaseAuth,
    private val ownerId: String,
) {
    data class Tokens(val idToken: String, val appCheckToken: String)

    suspend fun tokens(): Tokens = withTimeout(4_000) {
        val user = checkNotNull(auth.currentUser)
        check(user.uid == ownerId)
        val token = checkNotNull(user.getIdToken(false).awaitVoiceResult().token)
        val appCheck = appCheck(app).getAppCheckToken(false).awaitVoiceResult().token
        check(auth.currentUser?.uid == ownerId && token.isNotEmpty() && appCheck.isNotEmpty())
        Tokens(token, appCheck)
    }

    fun sdk(media: (String) -> ByteArray) = MemoedFirebaseSdkPort(
        app = {
            check(auth.currentUser?.uid == ownerId)
            app
        },
        resolveMedia = media,
        useLimitedUseAppCheckTokens = true,
    )

    companion object {
        private var configuredApp: FirebaseApp? = null

        fun open(appId: String, ownerId: String): FirebaseVoiceSession? {
            val app = try { FirebaseApp.getInstance() } catch (_: IllegalStateException) { return null }
            if (app.options.applicationId != appId) return null
            val auth = FirebaseAuth.getInstance(app)
            if (auth.currentUser?.uid != ownerId) return null
            return FirebaseVoiceSession(app, auth, ownerId)
        }

        @Synchronized
        private fun appCheck(app: FirebaseApp): FirebaseAppCheck {
            val appCheck = FirebaseAppCheck.getInstance(app)
            if (configuredApp !== app) {
                appCheck.installAppCheckProviderFactory(PlayIntegrityAppCheckProviderFactory.getInstance(), false)
                configuredApp = app
            }
            return appCheck
        }
    }
}

private suspend fun <T> Task<T>.awaitVoiceResult(): T = suspendCancellableCoroutine { continuation ->
    addOnCompleteListener { completed ->
        when {
            completed.isCanceled -> continuation.cancel()
            completed.isSuccessful -> continuation.resume(completed.result)
            else -> continuation.resumeWithException(completed.exception ?: IllegalStateException("FIREBASE_SESSION_UNAVAILABLE"))
        }
    }
}
