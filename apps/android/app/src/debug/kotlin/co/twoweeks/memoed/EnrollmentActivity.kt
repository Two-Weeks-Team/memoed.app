package co.twoweeks.memoed

import android.app.Activity
import android.os.Bundle
import org.json.JSONObject
import java.util.UUID

/**
 * Debug-only Key Attestation enrollment entry point (UI-owned files stay unchanged).
 *
 * ```
 * adb shell am start -W -f 0x10008000 -n co.twoweeks.memoedagent.debug/co.twoweeks.memoed.EnrollmentActivity \
 *   --es workspaceId <id> [--es sessionId <id>] [--ez replace true] [--es mode emulator --es firebaseAppId <id> ...]
 * ```
 * The result is shown, logged (tag MemoedM401) and kept in `files/m401-debug/enrollment.json`.
 *
 * `mode=production` writes the product registration file with `https://api.memoed.app`. `mode=emulator` records the
 * loopback origin it actually enrolled with in its own file ([DebugHarness.EMULATOR_REGISTRATION_FILE]), which the
 * product Cloud AI path never reads.
 */
class EnrollmentActivity : Activity() {
    private val scope = DebugHarness.scope()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) return
        val extras = intent.extras
        DebugHarness.run(this, "enrollment", scope) {
            val connection = DebugHarness.connection(applicationContext, extras)
            val request = AndroidEnrollment.Request(
                workspaceId = extras?.getString("workspaceId") ?: "m401-workspace",
                sessionId = extras?.getString("sessionId") ?: ("android-" + UUID.randomUUID().toString().take(8)),
                firebaseAppId = checkNotNull(connection.firebaseAppId) { AccountSignIn.FIREBASE_NOT_CONFIGURED },
                replaceExisting = extras?.getBoolean("replace", false) ?: false,
            )
            val file = connection.registrationFile(applicationContext)
            val result = AndroidEnrollment(connection.server, connection.accounts, file).enroll(request)
            JSONObject().put("mode", connection.mode).put("workspaceId", result.binding.workspaceId)
                .put("sessionId", result.binding.sessionId).put("requesterId", result.binding.requesterId)
                .put("ownerId", result.binding.ownerId).put("firebaseAppId", result.binding.firebaseAppId)
                .put("authorityOrigin", result.binding.origin.toString()).put("generation", result.generation)
                .put("chainLength", result.chainLength).put("publicKeySha256", result.publicKeySha256)
                .put("registrationFile", file.name).put("registrationSchemaVersion", JSONObject(file.readText()).getInt("schemaVersion"))
        }
    }

    override fun onDestroy() {
        DebugHarness.close(scope)
        super.onDestroy()
    }
}
