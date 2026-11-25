package co.twoweeks.memoed

import android.app.Activity
import android.content.Context
import android.os.Bundle
import android.util.Log
import android.widget.ScrollView
import android.widget.TextView
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.GoogleAuthProvider
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.File

/**
 * Debug-only connection choices for the M4-01 adb entry points.
 *
 * - `mode=production` (default): `https://api.memoed.app`, the default Firebase app, Google sign-in
 *   ([AccountSignIn]) and this build type's App Check provider (debug provider).
 * - `mode=emulator`: a local synthetic server reached through `adb reverse tcp:<serverPort>` on
 *   `http://127.0.0.1:<serverPort>`, a separate Firebase app named `memoed-m401-emulator` on the Auth emulator
 *   (`adb reverse tcp:<authPort>`), a synthetic Google account (the emulator accepts an unsigned claims JSON as the
 *   Google ID token), and a synthetic App Check token that only the local harness accepts. Nothing in this mode
 *   reaches Google or the production server.
 */
internal object DebugHarness {
    const val TAG = "MemoedM401"
    private const val EMULATOR_APP = "memoed-m401-emulator"

    /**
     * The registration file of an enrollment against the local synthetic authority. The product Cloud AI path reads
     * only [AndroidVoiceProvisioning.REGISTRATION_FILE], so a local enrollment never replaces or shadows it.
     */
    const val EMULATOR_REGISTRATION_FILE = "memoed-m401-emulator-registration.json"

    class Connection(
        val server: MemoedServer,
        val accounts: ServerAccounts,
        val firebaseAppId: String?,
        val mode: String,
        /** Sync clean-up and sign-out of this connection's account ([forgetSyncAndSignOut]). */
        val signOut: suspend (SyncContinuation, SyncClient, SyncDeviceStore, Boolean) -> List<String>,
    ) {
        val emulator get() = mode == "emulator"

        /** Where an enrollment through this connection keeps its registration. */
        fun registrationFile(context: Context) = File(context.noBackupFilesDir,
            if (emulator) EMULATOR_REGISTRATION_FILE else AndroidVoiceProvisioning.REGISTRATION_FILE)

        fun readRegistration(context: Context) =
            AndroidVoiceProvisioning.readRegistration(registrationFile(context), allowLoopbackOrigin = emulator)
    }

    fun connection(context: Context, extras: Bundle?): Connection {
        val mode = extras?.getString("mode") ?: "production"
        if (mode == "production") {
            val signIn = AccountSignIn(context)
            val appId = runCatching { FirebaseApp.getInstance().options.applicationId }.getOrNull()
            return Connection(MemoedServer.https(AndroidEnrollment.PRODUCTION_ORIGIN), signIn, appId, mode) { sync, client, devices, revoke ->
                signIn.signOut(sync, client, devices, revoke)
            }
        }
        require(mode == "emulator") { "DEBUG_MODE" }
        val serverPort = extras?.getInt("serverPort", 2630) ?: 2630
        val authPort = extras?.getInt("authPort", 9099) ?: 9099
        val projectId = extras?.getString("projectId") ?: "demo-memoed-m401"
        require(projectId.startsWith("demo-")) { "DEBUG_EMULATOR_PROJECT" }
        val appCheck = extras?.getString("appCheckToken") ?: "m401-synthetic-app-check"
        val sub = extras?.getString("googleSub") ?: "m401-synthetic-google-account"
        val app = emulatorApp(context, projectId, authPort)
        val accounts = ServerAccounts {
            val auth = FirebaseAuth.getInstance(app)
            val user = auth.currentUser ?: checkNotNull(auth.signInWithCredential(GoogleAuthProvider.getCredential(
                JSONObject().put("sub", sub).put("email", "$sub@example.test").put("email_verified", true).toString(), null,
            )).awaitMemoed().user)
            val token = checkNotNull(user.getIdToken(false).awaitMemoed().token)
            ServerAccount(user.uid, MemoedServer.Credentials(token, appCheck))
        }
        return Connection(loopbackServer(serverPort), accounts, extras?.getString("firebaseAppId"), mode) { sync, client, devices, revoke ->
            forgetSyncAndSignOut(sync, client, devices, revoke) { FirebaseAuth.getInstance(app).signOut() }
        }
    }

    @Synchronized
    private fun emulatorApp(context: Context, projectId: String, authPort: Int): FirebaseApp =
        FirebaseApp.getApps(context).firstOrNull { it.name == EMULATOR_APP } ?: FirebaseApp.initializeApp(context,
            FirebaseOptions.Builder().setProjectId(projectId).setApplicationId("1:000000000000:android:0000000000000000")
                .setApiKey("m401-emulator-only-key").build(), EMULATOR_APP).also {
            FirebaseAuth.getInstance(it).useEmulator("127.0.0.1", authPort)
        }

    /** Runs [work], shows and logs its JSON result, and keeps it in `files/m401-debug/<name>.json`. */
    fun run(activity: Activity, name: String, scope: CoroutineScope, work: suspend () -> JSONObject) {
        val text = TextView(activity).apply { setPadding(32, 32, 32, 32); setTextIsSelectable(true) }
        activity.setContentView(ScrollView(activity).apply { addView(text) })
        text.text = "$name: running"
        scope.launch {
            val result = try {
                work().put("ok", true)
            } catch (error: Throwable) {
                Log.w(TAG, "$name failed", error)
                JSONObject().put("ok", false).put("error", error.javaClass.simpleName)
                    .put("code", (error as? MemoedServer.Failure)?.code ?: (error as? AccountSignIn.Unavailable)?.code
                        ?: error.message.orEmpty().take(200))
                    .apply { if (error is MemoedServer.Failure) put("status", error.status) }
            }
            result.put("action", name).put("buildProvider", MEMOED_APP_CHECK_PROVIDER).put("at", System.currentTimeMillis())
            val output = File(activity.filesDir, "m401-debug").apply { mkdirs() }
            File(output, "$name.json").writeText(result.toString(2))
            Log.i(TAG, "$name ${result}")
            text.text = result.toString(2)
        }
    }

    fun scope() = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    fun close(scope: CoroutineScope) = scope.cancel()
}
