package co.twoweeks.memoed

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

/** Software AES keys standing in for Android Keystore in JVM tests. */
internal class SoftwareDeviceKeys : SyncDeviceStore.Keys {
    val entries = linkedMapOf<String, SecretKey>()
    var failGet = false
    var failCreate = false

    override fun get(alias: String): SecretKey? {
        check(!failGet) { "KEYSTORE_UNAVAILABLE" }
        return entries[alias]
    }

    override fun create(alias: String): SecretKey =
        if (failCreate) error("KEYSTORE_FULL") else KeyGenerator.getInstance("AES").apply { init(256) }.generateKey().also { entries[alias] = it }

    override fun delete(alias: String) {
        entries.remove(alias)
    }

    override fun aliases() = entries.keys.toList()
}

/** A mutable signed-in account. */
internal class TestAccounts(var uid: String = "owner-a") : ServerAccounts {
    var calls = 0
    override suspend fun current(): ServerAccount {
        calls++
        return ServerAccount(uid, MemoedServer.Credentials("id-token-$uid", "app-check"))
    }
}

/** A scripted Memoed server: records every command and answers with the Sync and enrollment result shapes. */
internal class FakeServer(override val origin: URI = URI("https://api.memoed.test")) : MemoedServerApi {
    val commands = mutableListOf<JSONObject>()
    val uploads = mutableListOf<Pair<Map<String, String>, ByteArray>>()
    val originals = mutableMapOf<String, ByteArray>()
    var registrations = 0
    var receive: (JSONObject) -> JSONObject = { error("no receive scripted") }
    var failUploads = 0
    var failActivations = 0
    var activationFailure = "unavailable"
    /** Runs after the server has registered the device, before the reply is returned (a lost or cancelled reply). */
    var afterRegister: suspend () -> Unit = {}
    var authority: (JSONObject) -> JSONObject = { error("no authority scripted") }

    fun operations() = commands.map { it.getString("operation") }

    override suspend fun post(path: String, command: JSONObject, credentials: MemoedServer.Credentials,
        headers: Map<String, String>, maxResponseBytes: Int): JSONObject {
        commands += JSONObject(command.toString())
        if (path == MemoedServer.AUTHORITY_PATH) return authority(command)
        return when (command.getString("operation")) {
            "sync_register_device" -> {
                registrations++
                afterRegister()
                JSONObject().put("deviceId", command.getString("deviceId")).put("deviceSecret", secret(registrations))
            }
            "sync_record_source" -> JSONObject().put("recorded", true)
            "sync_approve" -> JSONObject().put("payloadSha256", MemoedServer.sha256Hex(command.getString("payloadJson").encodeToByteArray()))
            "sync_publish" -> JSONObject().put("receiptId", "receipt-1").put("serverSequence", 7)
            "sync_activate_original" -> {
                if (failActivations > 0) {
                    failActivations--
                    throw MemoedServer.Failure(if (activationFailure == "unavailable") 503 else 409, activationFailure)
                }
                JSONObject().put("phase", "active")
            }
            "sync_receive" -> receive(command)
            "sync_revoke_device" -> JSONObject().put("revoked", true).put("scopes", JSONArray())
            else -> error("unexpected ${command.getString("operation")}")
        }
    }

    override suspend fun upload(headers: Map<String, String>, bytes: ByteArray, credentials: MemoedServer.Credentials): JSONObject {
        if (failUploads > 0) {
            failUploads--
            throw MemoedServer.Failure(408, "upload_too_slow")
        }
        uploads += headers to bytes
        return JSONObject().put("phase", "uploaded")
    }

    override suspend fun download(headers: Map<String, String>, expectedSha256: String, maxBytes: Int,
        credentials: MemoedServer.Credentials): MemoedServer.Download {
        val bytes = checkNotNull(originals[expectedSha256]) { "no original" }
        return MemoedServer.Download(bytes, expectedSha256, "text/plain")
    }

    companion object {
        fun secret(index: Int) = ("s$index" + "x".repeat(43)).take(43)
    }
}
