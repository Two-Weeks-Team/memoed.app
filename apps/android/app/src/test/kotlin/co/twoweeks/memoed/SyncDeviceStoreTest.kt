package co.twoweeks.memoed

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class SyncDeviceStoreTest {
    @get:Rule val folder = TemporaryFolder()

    private fun device(owner: String, workspace: String, index: Int) =
        SyncDeviceStore.Device(owner, workspace, "android-$owner-$workspace", FakeServer.secret(index))

    @Test
    fun eachOwnerAndWorkspaceKeepsItsOwnFileKeyAndSecret() {
        val keys = SoftwareDeviceKeys()
        val store = SyncDeviceStore(folder.root, keys)
        val a = device("owner-a", "ws-1", 1)
        val b = device("owner-b", "ws-1", 2)
        val c = device("owner-a", "ws-2", 3)
        listOf(a, b, c).forEach(store::save)

        assertEquals(a, store.load("owner-a", "ws-1"))
        assertEquals(b, store.load("owner-b", "ws-1"))
        assertEquals(c, store.load("owner-a", "ws-2"))
        assertEquals(3, folder.root.listFiles()!!.count { it.name.startsWith(SyncDeviceStore.FILE_PREFIX) })
        assertEquals(3, keys.entries.size)
        assertNull(store.load("owner-b", "ws-2"))

        store.clear("owner-a", "ws-1")
        assertNull(store.load("owner-a", "ws-1"))
        assertEquals(b, store.load("owner-b", "ws-1"))
        assertEquals(setOf("owner-b" to "ws-1", "owner-a" to "ws-2"),
            store.registrations().map { it.ownerId to it.workspaceId }.toSet())

        store.clearAll()
        assertTrue(store.registrations().isEmpty())
        assertTrue(keys.entries.isEmpty())
    }

    @Test
    fun aDamagedFileOrMissingKeyIsUnreadableNotAbsent() {
        val keys = SoftwareDeviceKeys()
        val store = SyncDeviceStore(folder.root, keys)
        store.save(device("owner-a", "ws-1", 1))

        keys.failGet = true
        assertEquals("SYNC_DEVICE_KEY_MISSING", assertThrows(SyncDeviceStore.Unreadable::class.java) { store.load("owner-a", "ws-1") }.code)
        keys.failGet = false

        val alias = keys.entries.keys.single()
        val key = keys.entries.remove(alias)!!
        assertEquals("SYNC_DEVICE_KEY_MISSING", assertThrows(SyncDeviceStore.Unreadable::class.java) { store.load("owner-a", "ws-1") }.code)
        keys.entries[alias] = key

        val file = folder.root.listFiles()!!.single { it.name.startsWith(SyncDeviceStore.FILE_PREFIX) }
        val json = JSONObject(file.readText())
        file.writeText(json.put("sealedSecret", json.getString("sealedSecret").reversed()).toString())
        assertEquals("SYNC_DEVICE_UNSEAL", assertThrows(SyncDeviceStore.Unreadable::class.java) { store.load("owner-a", "ws-1") }.code)
        file.writeText("{")
        assertEquals("SYNC_DEVICE_FILE", assertThrows(SyncDeviceStore.Unreadable::class.java) { store.load("owner-a", "ws-1") }.code)
    }

    @Test
    fun clientDoesNotRegisterAgainWhenTheRegistrationCannotBeOpened() = runBlocking {
        val keys = SoftwareDeviceKeys()
        val store = SyncDeviceStore(folder.root, keys)
        val server = FakeServer()
        val accounts = TestAccounts("owner-a")
        val client = SyncClient(server, accounts, store)
        val first = client.device("ws-1")
        assertEquals(1, server.registrations)
        assertEquals(first, client.device("ws-1"))
        assertEquals(1, server.registrations)

        keys.failGet = true
        assertThrows(SyncDeviceStore.Unreadable::class.java) { runBlocking { client.device("ws-1") } }
        assertEquals(1, server.registrations)
        keys.failGet = false

        // Another workspace and another account each get their own device; the first one is untouched.
        val second = client.device("ws-2")
        accounts.uid = "owner-b"
        val third = client.device("ws-1")
        assertEquals(3, server.registrations)
        assertEquals(setOf(first.deviceId, second.deviceId, third.deviceId).size, 3)
        assertEquals(first, store.load("owner-a", "ws-1"))
    }

    @Test
    fun concurrentFirstUseRegistersOnce() = runBlocking {
        val server = FakeServer()
        val client = SyncClient(server, TestAccounts("owner-a"), SyncDeviceStore(folder.root, SoftwareDeviceKeys()))
        val devices = (1..6).map { async { client.device("ws-1") } }.awaitAll()
        assertEquals(1, server.registrations)
        assertEquals(1, devices.toSet().size)
    }

    @Test
    fun aSecretThatCannotBeStoredIsRevokedInsteadOfLeakingASlot() = runBlocking {
        val server = FakeServer()
        val keys = SoftwareDeviceKeys().apply { failCreate = true }
        val client = SyncClient(server, TestAccounts("owner-a"), SyncDeviceStore(folder.root, keys))
        assertThrows(IllegalStateException::class.java) { runBlocking { client.device("ws-1") } }
        assertEquals(listOf("sync_register_device", "sync_revoke_device"), server.operations())
        assertEquals(server.commands[0].getString("deviceId"), server.commands[1].getString("deviceId"))
        assertTrue(SyncDeviceStore(folder.root, keys).registrations().isEmpty())
    }

    @Test
    fun rotationStoresTheNewSecretInTheSameSlot() = runBlocking {
        val store = SyncDeviceStore(folder.root, SoftwareDeviceKeys())
        val server = object : MemoedServerApi by FakeServer() {
            override suspend fun post(path: String, command: JSONObject, credentials: MemoedServer.Credentials,
                headers: Map<String, String>, maxResponseBytes: Int): JSONObject = when (command.getString("operation")) {
                "sync_register_device" -> JSONObject().put("deviceId", command.getString("deviceId")).put("deviceSecret", FakeServer.secret(1))
                "sync_rotate_device_secret" -> JSONObject().put("deviceId", command.getString("deviceId")).put("deviceSecret", FakeServer.secret(2))
                else -> error("unexpected")
            }
        }
        val client = SyncClient(server, TestAccounts("owner-a"), store)
        val device = client.device("ws-1")
        client.command(device, "sync_rotate_device_secret")
        val rotated = store.load("owner-a", "ws-1")!!
        assertEquals(device.deviceId, rotated.deviceId)
        assertNotEquals(device.secret, rotated.secret)
        assertEquals(FakeServer.secret(2), rotated.secret)
    }

    @Test
    fun aRegistrationReplyThatIsLostOrCancelledIsRevokedWithTheSameDeviceId() = runBlocking {
        val lost = FakeServer().apply { afterRegister = { throw java.io.IOException("connection reset") } }
        val client = SyncClient(lost, TestAccounts("owner-a"), SyncDeviceStore(folder.newFolder(), SoftwareDeviceKeys()))
        assertThrows(java.io.IOException::class.java) { runBlocking { client.device("ws-1") } }
        assertEquals(listOf("sync_register_device", "sync_revoke_device"), lost.operations())
        assertEquals(lost.commands[0].getString("deviceId"), lost.commands[1].getString("deviceId"))

        val started = kotlinx.coroutines.CompletableDeferred<Unit>()
        val hanging = FakeServer().apply { afterRegister = { started.complete(Unit); kotlinx.coroutines.awaitCancellation() } }
        val waiting = SyncClient(hanging, TestAccounts("owner-a"), SyncDeviceStore(folder.newFolder(), SoftwareDeviceKeys()))
        val job = launch { waiting.device("ws-1") }
        started.await()
        job.cancelAndJoin()
        assertEquals(listOf("sync_register_device", "sync_revoke_device"), hanging.operations())

        // A refusal the server answered registered nothing: no revocation.
        val refused = object : MemoedServerApi by FakeServer() {
            val operations = mutableListOf<String>()
            override suspend fun post(path: String, command: JSONObject, credentials: MemoedServer.Credentials,
                headers: Map<String, String>, maxResponseBytes: Int): JSONObject {
                operations += command.getString("operation")
                throw MemoedServer.Failure(429, "sync_quota_exceeded")
            }
        }
        assertThrows(MemoedServer.Failure::class.java) {
            runBlocking { SyncClient(refused, TestAccounts("owner-a"), SyncDeviceStore(folder.newFolder(), SoftwareDeviceKeys())).device("ws-1") }
        }
        assertEquals(listOf("sync_register_device"), refused.operations)
    }

    @Test
    fun theRequestTimeIsTakenAfterTheTokensAndBeforeTheRequest() = runBlocking {
        val events = mutableListOf<String>()
        val accounts = object : ServerAccounts {
            override suspend fun current(): ServerAccount {
                events += "tokens"
                return ServerAccount("owner-a", MemoedServer.Credentials("t", "a"))
            }
        }
        val server = object : MemoedServerApi by FakeServer() {
            override suspend fun post(path: String, command: JSONObject, credentials: MemoedServer.Credentials,
                headers: Map<String, String>, maxResponseBytes: Int): JSONObject {
                events += "request"
                return JSONObject()
            }
        }
        val client = SyncClient(server, accounts, SyncDeviceStore(folder.root, SoftwareDeviceKeys()))
        client.command(device("owner-a", "ws-1", 1), "sync_receive", JSONObject().put("scopeId", "s")) { events += "measured" }
        assertEquals(listOf("tokens", "measured", "request"), events)
    }

    @Test
    fun aLegacyFileThatIsNotJsonIsSomeoneElses() {
        val store = SyncDeviceStore(folder.root, SoftwareDeviceKeys())
        File(folder.root, SyncDeviceStore.LEGACY_FILE).writeText("not json")
        assertNull(store.load("owner-a", "ws-1"))
        assertTrue(File(folder.root, SyncDeviceStore.LEGACY_FILE).exists())
    }

    @Test
    fun legacySingleSlotRegistrationMovesToItsOwnSlot() {
        val keys = SoftwareDeviceKeys()
        val store = SyncDeviceStore(folder.root, keys)
        // Build a schema version 1 file the way the earlier store sealed it (one key for every registration).
        val legacy = device("owner-a", "ws-1", 4)
        val key = keys.create("memoed.sync.device-secret.v1")
        val cipher = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding").apply { init(javax.crypto.Cipher.ENCRYPT_MODE, key) }
        cipher.updateAAD("memoed-sync-device@1\u0000owner-a\u0000ws-1\u0000${legacy.deviceId}".encodeToByteArray())
        val sealed = cipher.doFinal(legacy.secret.encodeToByteArray())
        val b64 = java.util.Base64.getUrlEncoder().withoutPadding()
        File(folder.root, SyncDeviceStore.LEGACY_FILE).writeText(JSONObject().put("schemaVersion", 1).put("ownerId", "owner-a")
            .put("workspaceId", "ws-1").put("deviceId", legacy.deviceId).put("iv", b64.encodeToString(cipher.iv))
            .put("sealedSecret", b64.encodeToString(sealed)).toString())

        assertNull(store.load("owner-b", "ws-1"))
        assertTrue(File(folder.root, SyncDeviceStore.LEGACY_FILE).exists())
        assertEquals(legacy, store.load("owner-a", "ws-1"))
        assertFalse(File(folder.root, SyncDeviceStore.LEGACY_FILE).exists())
        assertFalse("memoed.sync.device-secret.v1" in keys.entries)
        assertEquals(legacy, store.load("owner-a", "ws-1"))
    }
}
