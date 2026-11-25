package co.twoweeks.memoed

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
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
 * This device's Sync registrations: one `deviceId` and server-issued device secret per (owner, workspace) (D-11,
 * server `sync-routes.mjs`). Each registration has its own file in the no-backup directory and its own AES-256-GCM
 * key in Android Keystore, both named by a digest of the owner and workspace, so registering for another account or
 * workspace never replaces an existing secret. The owner, workspace and device ID are the AAD, so a sealed secret
 * cannot be moved to another account or workspace.
 *
 * [load] tells "no registration" (null) apart from "a registration exists but cannot be opened"
 * ([Unreadable]); only the first leads to a new registration.
 */
internal class SyncDeviceStore(
    private val directory: File,
    private val keys: Keys = AndroidKeystoreKeys,
) {
    constructor(context: Context) : this(context.noBackupFilesDir)

    data class Device(val ownerId: String, val workspaceId: String, val deviceId: String, val secret: String) {
        override fun toString() = "Device(ownerId=$ownerId, workspaceId=$workspaceId, deviceId=$deviceId, secret=<sealed>)"
    }

    /** A registration file exists for this owner and workspace but its secret cannot be recovered. */
    class Unreadable(val code: String) : IllegalStateException(code)

    /** AES keys that seal device secrets; [AndroidKeystoreKeys] in the app. */
    interface Keys {
        fun get(alias: String): SecretKey?
        fun create(alias: String): SecretKey
        fun delete(alias: String)
        fun aliases(): List<String>
    }

    @Synchronized
    fun save(device: Device) {
        require(listOf(device.ownerId, device.workspaceId, device.deviceId).all(ID::matches) && SECRET.matches(device.secret))
        val alias = alias(device.ownerId, device.workspaceId)
        val cipher = Cipher.getInstance(TRANSFORMATION).apply { init(Cipher.ENCRYPT_MODE, keys.get(alias) ?: keys.create(alias)) }
        cipher.updateAAD(aad(device.ownerId, device.workspaceId, device.deviceId))
        val sealed = cipher.doFinal(device.secret.encodeToByteArray())
        val json = JSONObject().put("schemaVersion", 2).put("ownerId", device.ownerId)
            .put("workspaceId", device.workspaceId).put("deviceId", device.deviceId)
            .put("iv", encode(cipher.iv)).put("sealedSecret", encode(sealed)).toString()
        val file = file(device.ownerId, device.workspaceId)
        directory.mkdirs()
        val temporary = File(directory, file.name + ".tmp")
        temporary.outputStream().use { stream ->
            stream.write(json.encodeToByteArray())
            stream.fd.sync()
        }
        check(temporary.renameTo(file)) { "SYNC_DEVICE_WRITE" }
    }

    /**
     * The registration for this owner and workspace, or null when there is none. Throws [Unreadable] when one exists
     * but cannot be opened (damaged file, missing or unusable Keystore key); the caller must not register again then.
     */
    @Synchronized
    fun load(ownerId: String, workspaceId: String): Device? {
        require(ID.matches(ownerId) && ID.matches(workspaceId))
        val file = file(ownerId, workspaceId)
        if (!file.exists()) return migrateLegacy(ownerId, workspaceId)
        return open(file, ownerId, workspaceId, alias(ownerId, workspaceId), schemaVersion = 2)
    }

    /** A stored registration's plain fields (no secret); enough to revoke the device with account credentials. */
    data class Registration(val ownerId: String, val workspaceId: String, val deviceId: String)

    /** Every registration file's plain fields, including ones whose secret can no longer be opened. */
    @Synchronized
    fun registrations(): List<Registration> = registrationFiles().mapNotNull { file ->
        runCatching { JSONObject(file.readText(Charsets.UTF_8)) }.getOrNull()?.let {
            val registration = Registration(it.optString("ownerId"), it.optString("workspaceId"), it.optString("deviceId"))
            registration.takeIf { listOf(it.ownerId, it.workspaceId, it.deviceId).all(ID::matches) &&
                file(it.ownerId, it.workspaceId) == file }
        }
    }

    /** Removes the registration for one owner and workspace (file and key). */
    @Synchronized
    fun clear(ownerId: String, workspaceId: String) {
        file(ownerId, workspaceId).delete()
        runCatching { keys.delete(alias(ownerId, workspaceId)) }
    }

    /** Removes every registration of this device (all owners and workspaces, and a legacy single-slot one). */
    @Synchronized
    fun clearAll() {
        registrationFiles().forEach { it.delete() }
        directory.listFiles()?.filter { it.name.startsWith(FILE_PREFIX) && it.name.endsWith(".tmp") }?.forEach { it.delete() }
        File(directory, LEGACY_FILE).delete()
        runCatching { keys.aliases().filter { it.startsWith(ALIAS_PREFIX) || it == LEGACY_ALIAS }.forEach(keys::delete) }
    }

    private fun registrationFiles() =
        directory.listFiles()?.filter { it.name.startsWith(FILE_PREFIX) && it.name.endsWith(".json") }.orEmpty()

    private fun open(file: File, ownerId: String, workspaceId: String, alias: String, schemaVersion: Int): Device {
        val json = try {
            check(file.isFile && file.length() in 1..4_096)
            JSONObject(file.readText(Charsets.UTF_8)).also {
                check(it.keys().asSequence().toSet() == FIELDS && it.getInt("schemaVersion") == schemaVersion)
                check(it.getString("ownerId") == ownerId && it.getString("workspaceId") == workspaceId)
            }
        } catch (error: Exception) {
            throw Unreadable("SYNC_DEVICE_FILE")
        }
        val key = runCatching { keys.get(alias) }.getOrNull() ?: throw Unreadable("SYNC_DEVICE_KEY_MISSING")
        return try {
            val deviceId = json.getString("deviceId").also { check(ID.matches(it)) }
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, decode(json.getString("iv"))))
            cipher.updateAAD(aad(ownerId, workspaceId, deviceId))
            val secret = cipher.doFinal(decode(json.getString("sealedSecret"))).decodeToString(throwOnInvalidSequence = true)
            check(SECRET.matches(secret))
            Device(ownerId, workspaceId, deviceId, secret)
        } catch (error: Exception) {
            throw Unreadable("SYNC_DEVICE_UNSEAL")
        }
    }

    /**
     * A registration kept in the earlier single file (schema version 1, one Keystore key for all) moves to its own
     * file and key the first time its owner and workspace ask for it. A legacy file for another owner or workspace is
     * left alone.
     */
    private fun migrateLegacy(ownerId: String, workspaceId: String): Device? {
        val legacy = File(directory, LEGACY_FILE)
        if (!legacy.exists()) return null
        // A legacy file that is not even JSON cannot be shown to belong to this owner: treat it as someone else's.
        val names = runCatching { JSONObject(legacy.readText(Charsets.UTF_8)) }.getOrNull() ?: return null
        if (names.optString("ownerId") != ownerId || names.optString("workspaceId") != workspaceId) return null
        val device = open(legacy, ownerId, workspaceId, LEGACY_ALIAS, schemaVersion = 1)
        save(device)
        legacy.delete()
        runCatching { keys.delete(LEGACY_ALIAS) }
        return device
    }

    private fun file(ownerId: String, workspaceId: String) = File(directory, "$FILE_PREFIX${slot(ownerId, workspaceId)}.json")

    private fun alias(ownerId: String, workspaceId: String) = ALIAS_PREFIX + slot(ownerId, workspaceId).take(32)

    private fun slot(ownerId: String, workspaceId: String) =
        MemoedServer.sha256Hex("memoed-sync-device-slot@1\u0000$ownerId\u0000$workspaceId".encodeToByteArray())

    private fun aad(ownerId: String, workspaceId: String, deviceId: String) =
        "memoed-sync-device@1\u0000$ownerId\u0000$workspaceId\u0000$deviceId".encodeToByteArray()

    /** Device-secret sealing keys in Android Keystore. */
    object AndroidKeystoreKeys : Keys {
        private fun store() = KeyStore.getInstance(KEYSTORE).apply { load(null) }

        override fun get(alias: String) = store().getKey(alias, null) as? SecretKey

        override fun create(alias: String): SecretKey =
            KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).run {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    .setRandomizedEncryptionRequired(true)
                    .build())
                generateKey()
            }

        override fun delete(alias: String) = store().deleteEntry(alias)

        override fun aliases(): List<String> = store().aliases().toList()
    }

    companion object {
        const val FILE_PREFIX = "memoed-sync-device-v2-"
        const val LEGACY_FILE = "memoed-sync-device-v1.json"
        private const val LEGACY_ALIAS = "memoed.sync.device-secret.v1"
        private const val ALIAS_PREFIX = "memoed.sync.device-secret.v2."
        private const val KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private val FIELDS = setOf("schemaVersion", "ownerId", "workspaceId", "deviceId", "iv", "sealedSecret")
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
    private val server: MemoedServerApi,
    private val accounts: ServerAccounts,
    private val devices: SyncDeviceStore,
) {
    private val registration = Mutex()

    /**
     * This device's registration for [workspaceId] under the current account, registering a new device ID only when
     * there is none. A registration that exists but cannot be opened fails with [SyncDeviceStore.Unreadable] instead
     * of registering again. Concurrent calls wait for one another, so one account and workspace never registers twice.
     */
    suspend fun device(workspaceId: String): SyncDeviceStore.Device = registration.withLock {
        val account = accounts.current()
        devices.load(account.uid, workspaceId)?.let { return@withLock it }
        val deviceId = "android-" + UUID.randomUUID()
        try {
            val result = server.post(MemoedServer.SYNC_PATH, JSONObject().put("operation", "sync_register_device")
                .put("workspaceId", workspaceId).put("deviceId", deviceId), account.credentials)
            check(result.getString("deviceId") == deviceId) { "SYNC_REGISTER_MISMATCH" }
            val device = SyncDeviceStore.Device(account.uid, workspaceId, deviceId, result.getString("deviceSecret"))
            devices.save(device)
            checkNotNull(devices.load(account.uid, workspaceId)) { "SYNC_DEVICE_UNREADABLE" }
        } catch (error: Throwable) {
            // A refusal the server answered (MemoedServer.Failure) registered nothing. Otherwise the device may exist
            // on the server (reply lost or cancelled, unusable reply, secret not stored), and its secret, returned only
            // once, is not on this device: revoke it with the account credentials and the same device ID so it does
            // not keep one of the account's device slots. This also runs when the caller was cancelled.
            if (error !is MemoedServer.Failure) {
                withContext(NonCancellable) {
                    runCatching { devices.clear(account.uid, workspaceId) }
                    runCatching { revoke(workspaceId, deviceId, account) }.exceptionOrNull()?.let(error::addSuppressed)
                }
            }
            throw error
        }
    }

    /** The current account's stored registrations (also those whose secret can no longer be opened). */
    suspend fun storedRegistrations(): List<SyncDeviceStore.Registration> {
        val account = accounts.current()
        return devices.registrations().filter { it.ownerId == account.uid }
    }

    /**
     * Revokes a registered device on the server and forgets it locally. Revocation needs only the account's
     * credentials; the server also revokes every scope the device sends or receives and frees its device slot.
     */
    suspend fun revokeDevice(registration: SyncDeviceStore.Registration): JSONObject = registration.let {
        val account = accounts.current()
        check(account.uid == it.ownerId) { "SYNC_ACCOUNT_CHANGED" }
        val result = revoke(it.workspaceId, it.deviceId, account)
        this.registration.withLock { devices.clear(it.ownerId, it.workspaceId) }
        result
    }

    private suspend fun revoke(workspaceId: String, deviceId: String, account: ServerAccount): JSONObject =
        server.post(MemoedServer.SYNC_PATH, JSONObject().put("operation", "sync_revoke_device")
            .put("workspaceId", workspaceId).put("deviceId", deviceId), account.credentials)

    /**
     * Sends [operation] for [device] with the exact extra [fields] the server expects for it.
     *
     * `sync_rotate_device_secret` stores the new secret before returning. If the reply is lost or the new secret
     * cannot be stored, the stored secret no longer matches the server; see the Android README (Sync device secret
     * recovery).
     */
    suspend fun command(device: SyncDeviceStore.Device, operation: String, fields: JSONObject = JSONObject(),
        beforeSend: () -> Unit = {}): JSONObject {
        require(operation in OPERATIONS)
        val account = accounts.current()
        check(account.uid == device.ownerId) { "SYNC_ACCOUNT_CHANGED" }
        val command = JSONObject(fields.toString()).put("operation", operation)
            .put("workspaceId", device.workspaceId).put("deviceId", device.deviceId)
        // After the account's tokens are ready, immediately before the request leaves (Sync receive measures from here).
        beforeSend()
        val result = server.post(MemoedServer.SYNC_PATH, command, account.credentials,
            mapOf(SECRET_HEADER to device.secret), maxResponseBytes = 1_048_576)
        if (operation == "sync_rotate_device_secret") {
            check(result.getString("deviceId") == device.deviceId) { "SYNC_ROTATE_MISMATCH" }
            registration.withLock { devices.save(device.copy(secret = result.getString("deviceSecret"))) }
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
            "sync_rotate_device_secret", "sync_record_source", "sync_approve", "sync_publish",
            "sync_receive", "sync_activate_original", "sync_stop_original", "sync_withdraw_excerpt", "sync_revoke",
            "sync_purge_originals",
        )
    }
}
