package co.twoweeks.memoed

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.util.Base64
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * This device's Sync registration: its `deviceId` and the server-issued device secret (D-11, server
 * `sync-routes.mjs`). The secret is sealed with an AES-256-GCM key held in Android Keystore and kept in the
 * no-backup directory; the file alone does not reveal it. The owner, workspace and device ID are the AAD, so a
 * sealed secret cannot be moved to another account or workspace.
 */
internal class SyncDeviceStore(
    private val context: Context,
    private val keyStore: () -> KeyStore = { KeyStore.getInstance(KEYSTORE).apply { load(null) } },
) {
    data class Device(val ownerId: String, val workspaceId: String, val deviceId: String, val secret: String) {
        override fun toString() = "Device(ownerId=$ownerId, workspaceId=$workspaceId, deviceId=$deviceId, secret=<sealed>)"
    }

    private val file get() = File(context.noBackupFilesDir, FILE)

    @Synchronized
    fun save(device: Device) {
        require(listOf(device.ownerId, device.workspaceId, device.deviceId).all(ID::matches) && SECRET.matches(device.secret))
        val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, key(create = true)) }
        cipher.updateAAD(aad(device.ownerId, device.workspaceId, device.deviceId))
        val sealed = cipher.doFinal(device.secret.encodeToByteArray())
        val json = JSONObject().put("schemaVersion", 1).put("ownerId", device.ownerId)
            .put("workspaceId", device.workspaceId).put("deviceId", device.deviceId)
            .put("iv", encode(cipher.iv)).put("sealedSecret", encode(sealed)).toString()
        val temporary = File(file.parentFile, "$FILE.tmp")
        temporary.outputStream().use { stream ->
            stream.write(json.encodeToByteArray())
            stream.fd.sync()
        }
        check(temporary.renameTo(file)) { "SYNC_DEVICE_WRITE" }
    }

    /** The registration for this owner and workspace, or null when there is none (or it cannot be opened). */
    @Synchronized
    fun load(ownerId: String, workspaceId: String): Device? = runCatching {
        if (!file.isFile || file.length() !in 1..4_096) return null
        val json = JSONObject(file.readText(Charsets.UTF_8))
        check(json.keys().asSequence().toSet() == setOf("schemaVersion", "ownerId", "workspaceId", "deviceId", "iv", "sealedSecret") &&
            json.getInt("schemaVersion") == 1)
        if (json.getString("ownerId") != ownerId || json.getString("workspaceId") != workspaceId) return null
        val deviceId = json.getString("deviceId").also { check(ID.matches(it)) }
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(create = false), GCMParameterSpec(128, decode(json.getString("iv"))))
        cipher.updateAAD(aad(ownerId, workspaceId, deviceId))
        val secret = cipher.doFinal(decode(json.getString("sealedSecret"))).decodeToString(throwOnInvalidSequence = true)
        check(SECRET.matches(secret))
        Device(ownerId, workspaceId, deviceId, secret)
    }.getOrNull()

    @Synchronized
    fun clear() {
        file.delete()
        runCatching { keyStore().deleteEntry(KEY_ALIAS) }
    }

    private fun key(create: Boolean): SecretKey {
        val store = keyStore()
        (store.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        check(create) { "SYNC_DEVICE_KEY_MISSING" }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build())
            generateKey()
        }
    }

    private fun aad(ownerId: String, workspaceId: String, deviceId: String) =
        "memoed-sync-device@1\u0000$ownerId\u0000$workspaceId\u0000$deviceId".encodeToByteArray()

    companion object {
        const val FILE = "memoed-sync-device-v1.json"
        private const val KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "memoed.sync.device-secret.v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private val ID = Regex("[A-Za-z0-9._:-]{1,128}")
        private val SECRET = Regex("[A-Za-z0-9_-]{43}")
        private fun encode(bytes: ByteArray) = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        private fun decode(text: String) = Base64.getUrlDecoder().decode(text)
    }
}

/**
 * Account-based Sync requests (`POST /v0/sync`, `/v0/sync-original`). Every request carries the Google account's
 * ID token and App Check token; every request after registration also carries the device secret
 * (`x-memoed-device-secret`). Command fields match the server's exact shapes.
 */
internal class SyncClient(
    private val server: MemoedServer,
    private val accounts: ServerAccounts,
    private val devices: SyncDeviceStore,
) {
    /** This device's registration for [workspaceId], registering a new device ID when there is none. */
    suspend fun device(workspaceId: String): SyncDeviceStore.Device {
        val account = accounts.current()
        devices.load(account.uid, workspaceId)?.let { return it }
        val deviceId = "android-" + UUID.randomUUID()
        val result = server.post(MemoedServer.SYNC_PATH, JSONObject().put("operation", "sync_register_device")
            .put("workspaceId", workspaceId).put("deviceId", deviceId), account.credentials)
        check(result.getString("deviceId") == deviceId) { "SYNC_REGISTER_MISMATCH" }
        val device = SyncDeviceStore.Device(account.uid, workspaceId, deviceId, result.getString("deviceSecret"))
        devices.save(device)
        return checkNotNull(devices.load(account.uid, workspaceId)) { "SYNC_DEVICE_UNREADABLE" }
    }

    /** Sends [operation] for [device] with the exact extra [fields] the server expects for it. */
    suspend fun command(device: SyncDeviceStore.Device, operation: String, fields: JSONObject = JSONObject()): JSONObject {
        require(operation in OPERATIONS)
        val account = accounts.current()
        check(account.uid == device.ownerId) { "SYNC_ACCOUNT_CHANGED" }
        val command = JSONObject(fields.toString()).put("operation", operation)
            .put("workspaceId", device.workspaceId).put("deviceId", device.deviceId)
        val result = server.post(MemoedServer.SYNC_PATH, command, account.credentials,
            mapOf(SECRET_HEADER to device.secret), maxResponseBytes = 1_048_576)
        if (operation == "sync_rotate_device_secret") {
            check(result.getString("deviceId") == device.deviceId) { "SYNC_ROTATE_MISMATCH" }
            devices.save(device.copy(secret = result.getString("deviceSecret")))
        }
        return result
    }

    suspend fun upload(device: SyncDeviceStore.Device, scopeId: String, sourceId: String, bytes: ByteArray): JSONObject {
        val account = accounts.current()
        check(account.uid == device.ownerId) { "SYNC_ACCOUNT_CHANGED" }
        return server.upload(originalHeaders(device, scopeId, sourceId, MemoedServer.sha256Hex(bytes)), bytes, account.credentials)
    }

    suspend fun download(device: SyncDeviceStore.Device, scopeId: String, sourceId: String, sha256: String,
        maxBytes: Int): MemoedServer.Download {
        val account = accounts.current()
        check(account.uid == device.ownerId) { "SYNC_ACCOUNT_CHANGED" }
        return server.download(originalHeaders(device, scopeId, sourceId, sha256), sha256, maxBytes, account.credentials)
    }

    private fun originalHeaders(device: SyncDeviceStore.Device, scopeId: String, sourceId: String, sha256: String) = mapOf(
        SECRET_HEADER to device.secret, "x-memoed-workspace" to device.workspaceId, "x-memoed-device" to device.deviceId,
        "x-memoed-scope" to scopeId, "x-memoed-source" to sourceId, "x-memoed-sha256" to sha256,
    )

    companion object {
        const val SECRET_HEADER = "x-memoed-device-secret"
        private val OPERATIONS = setOf(
            "sync_rotate_device_secret", "sync_revoke_device", "sync_record_source", "sync_approve", "sync_publish",
            "sync_receive", "sync_activate_original", "sync_stop_original", "sync_withdraw_excerpt", "sync_revoke",
            "sync_purge_originals",
        )
    }
}
