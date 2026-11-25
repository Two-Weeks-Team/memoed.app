package co.twoweeks.memoed

import android.app.Activity
import android.os.Bundle
import org.json.JSONArray
import org.json.JSONObject

/**
 * Debug-only Sync continuation entry point (D-13: two Android devices on one Google account).
 *
 * ```
 * adb shell am start -W -f 0x10008000 -n co.twoweeks.memoedagent.debug/co.twoweeks.memoed.SyncDebugActivity \
 *   --es action <action> ...
 * ```
 * `-f 0x10008000` (NEW_TASK | CLEAR_TASK) starts a fresh instance; without it a running instance is only resumed.
 *
 * - `signin`: Google sign-in (production mode; fails closed with OAUTH_CLIENT_MISSING until the Web client exists)
 * - `appcheck`: requests an App Check token from this build type's provider and reports only success or failure
 * - `register`: registers this device for Sync in `workspaceId` (prints its deviceId)
 * - `send`: `--es scopeId <id> --es recipientDeviceId <id> [--es note <synthetic text without spaces>]`
 * - `receive`: `--es scopeId <id> --es senderDeviceId <id>`
 * - `receipt`: signs a synthetic question receipt with the enrolled key (no network), for the server verifier
 *   (`mode=emulator` uses the local-authority registration)
 * - `signout`: deletes this device's Sync data (received projections, original copies, outbox, sealed device
 *   secrets) and signs the account out; `--ez revokeDevices true` first revokes the account's stored devices on the
 *   server (which also revokes their scopes)
 *
 * Results are shown, logged (tag MemoedM401) and kept in `files/m401-debug/sync-<action>.json`. Notes are synthetic.
 */
class SyncDebugActivity : Activity() {
    private val scope = DebugHarness.scope()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState != null) return
        val extras = intent.extras
        val action = extras?.getString("action") ?: "register"
        DebugHarness.run(this, "sync-$action", scope) {
            when (action) {
                "signin" -> JSONObject().put("uid", AccountSignIn(applicationContext).signIn(this))
                "appcheck" -> {
                    val app = com.google.firebase.FirebaseApp.getInstance()
                    val token = MemoedAppCheck.of(app).getAppCheckToken(false).awaitMemoed().token
                    JSONObject().put("tokenIssued", token.isNotEmpty()).put("projectId", app.options.projectId)
                }
                "receipt" -> receiptProbe(extras, DebugHarness.connection(applicationContext, extras))
                else -> sync(action, extras)
            }
        }
    }

    private suspend fun sync(action: String, bundle: Bundle?): JSONObject {
        val extras = bundle ?: Bundle()
        val connection = DebugHarness.connection(applicationContext, extras)
        val devices = SyncDeviceStore(applicationContext)
        val client = SyncClient(connection.server, connection.accounts, devices)
        val workspaceId = extras.getString("workspaceId") ?: "m401-sync"
        val continuation = SyncContinuation(applicationContext, client)
        return when (action) {
            "register" -> client.device(workspaceId).let {
                JSONObject().put("mode", connection.mode).put("ownerId", it.ownerId).put("workspaceId", it.workspaceId)
                    .put("deviceId", it.deviceId).put("secretSealed", true)
            }
            "send" -> {
                val device = client.device(workspaceId)
                val text = extras.getString("note") ?: "M4-01 합성 메모: 두 기기에서 이어보기"
                val sent = continuation.send(workspaceId, requireNotNull(extras.getString("scopeId")) { "scopeId" },
                    requireNotNull(extras.getString("recipientDeviceId")) { "recipientDeviceId" },
                    syntheticNote(device.ownerId, text))
                JSONObject().put("mode", connection.mode).put("scopeId", sent.scopeId).put("senderDeviceId", sent.senderDeviceId)
                    .put("recipientDeviceId", sent.recipientDeviceId).put("payloadSha256", sent.payloadSha256)
                    .put("receiptId", sent.receiptId).put("serverSequence", sent.serverSequence).put("phase", sent.phase)
                    .put("activatedOriginals", JSONArray(sent.activatedOriginals)).put("resumed", sent.resumed)
            }
            "signout" -> {
                val revoked = forgetSyncAndSignOut(continuation, client, devices,
                    revokeDevices = extras.getBoolean("revokeDevices", false), signOut = connection.signOut)
                JSONObject().put("mode", connection.mode).put("signedOut", true).put("syncDataCleared", true)
                    .put("revokedDevices", JSONArray(revoked))
            }
            "receive" -> {
                val received = continuation.receive(workspaceId, requireNotNull(extras.getString("scopeId")) { "scopeId" },
                    requireNotNull(extras.getString("senderDeviceId")) { "senderDeviceId" })
                val projection = received.projection
                JSONObject().put("mode", connection.mode).put("state", received.state).put("scopeId", received.scopeId)
                    .put("watermarkSequence", received.watermarkSequence ?: JSONObject.NULL)
                    .put("rejection", received.rejection ?: JSONObject.NULL)
                    .put("collections", projection?.getJSONArray("collections")?.let { list ->
                        JSONArray((0 until list.length()).map { list.getJSONObject(it).getString("body") }) } ?: JSONArray())
                    .put("excerpts", projection?.getJSONArray("excerpts")?.let { list ->
                        JSONArray((0 until list.length()).map { list.getJSONObject(it).getString("body") }) } ?: JSONArray())
                    .put("originals", JSONObject().apply {
                        received.originals.forEach { (source, file) ->
                            put(source, JSONObject().put("sha256", file.name).put("bytes", file.length())
                                .put("text", file.readText(Charsets.UTF_8)))
                        }
                    })
            }
            else -> throw IllegalArgumentException("DEBUG_ACTION")
        }
    }

    /**
     * Signs a synthetic question receipt with the enrolled Keystore key (no server call), so the server verifier can
     * be run against a hardware-key signature: `--es runId <id> [--es kind measure_input|invoke_sdk]`.
     */
    private fun receiptProbe(extras: Bundle?, connection: DebugHarness.Connection): JSONObject {
        val binding = checkNotNull(connection.readRegistration(applicationContext)) { "REGISTRATION_MISSING" }
        val keyStore = java.security.KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val key = keyStore.getEntry(binding.keyAlias, null) as java.security.KeyStore.PrivateKeyEntry
        val kind = extras?.getString("kind") ?: "invoke_sdk"
        val fields = AndroidQuestionReceipt.Fields(binding.ownerId, binding.workspaceId, binding.sessionId,
            generation = extras?.getLong("generation", 1L) ?: 1L, runId = extras?.getString("runId") ?: "m401-probe-run",
            scopeDigest = "a".repeat(64), effectId = "m401-probe-effect", effectSha256 = "b".repeat(64), kind = kind,
            inputSha256 = "c".repeat(64), outcome = AndroidQuestionReceipt.outcomeFor(kind),
            observedAtMs = System.currentTimeMillis())
        val receipt = AndroidQuestionReceipt.sign(fields, key.privateKey)
        return JSONObject().put("deviceReceipt", receipt).put("receiptSha256", AndroidQuestionReceipt.sha256Hex(receipt))
            .put("fields", JSONObject(AndroidQuestionReceipt.FIELDS.zip(fields.values()).toMap()))
            .put("publicKeySha256", MemoedServer.sha256Hex(key.certificate.publicKey.encoded))
    }

    /** A synthetic note source descriptor (Core `SourceDescriptor`) owned by the signed-in account. */
    private fun syntheticNote(ownerId: String, text: String): SyncContinuation.Selection {
        val bytes = text.encodeToByteArray()
        val sha = MemoedServer.sha256Hex(bytes)
        val now = System.currentTimeMillis()
        val source = JSONObject().put("schemaVersion", 1).put("id", "m401-note-" + sha.take(16)).put("ownerId", ownerId)
            .put("kind", "note").put("origin", "own_capture").put("isSample", true).put("status", "active")
            .put("uploadStatus", "pending").put("rowRevision", 1).put("contentRevision", 1).put("sourceEpoch", 1)
            .put("original", JSONObject().put("sha256", sha).put("bytes", bytes.size).put("availability", "local")
                .put("handle", "m401-original-" + sha.take(16)))
            .put("content", JSONObject().put("purpose", "reference").put("schemaVersion", 1).put("contentRevision", 1)
                .put("originalSha256", sha).put("body", text).put("method", "original_text").put("methodVersion", "utf8-v1")
                .put("anchor", JSONObject().put("kind", "text").put("startByte", 0).put("endByte", bytes.size)))
            .put("correction", JSONObject.NULL).put("sourceDeclaredAt", JSONObject.NULL)
            .put("firstObservedAtMs", now).put("recordedAtMs", now)
        return SyncContinuation.Selection(source, bytes, "m401-collection", "M4-01 이어보기 합성 컬렉션",
            excerptStartByte = 0, excerptEndByte = bytes.size)
    }

    override fun onDestroy() {
        DebugHarness.close(scope)
        super.onDestroy()
    }
}
