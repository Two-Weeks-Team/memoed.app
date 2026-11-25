package co.twoweeks.memoed

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class SyncContinuationTest {
    @get:Rule val folder = TemporaryFolder()

    private lateinit var files: File
    private lateinit var cache: File
    private lateinit var server: FakeServer
    private lateinit var accounts: TestAccounts
    private lateinit var core: FakeCore
    private lateinit var sync: SyncContinuation
    private var clock = 1_000L
    private var wall = 1_795_000_000_000L

    @Before
    fun setUp() {
        files = folder.newFolder("no-backup")
        cache = folder.newFolder("cache")
        server = FakeServer()
        accounts = TestAccounts("owner-a")
        core = FakeCore()
        sync = SyncContinuation(files, cache, SyncClient(server, accounts, SyncDeviceStore(files, SoftwareDeviceKeys())),
            processCore = core::process, elapsed = { clock += 10; clock }, wallClock = { wall })
    }

    /** Runs the housekeeping (it precedes every receive) without any other effect: an unknown scope's 403. */
    private fun housekeeping() {
        server.receive = { throw MemoedServer.Failure(403, "authority_denied") }
        assertThrows(MemoedServer.Failure::class.java) { runBlocking { sync.receive("ws-1", "scope-housekeeping", "sender") } }
    }

    private fun failedSend(note: ByteArray = "pending note".encodeToByteArray(), scope: String = "scope-1") {
        server.failUploads = 1
        assertThrows(MemoedServer.Failure::class.java) { runBlocking { sync.send("ws-1", scope, "recipient", selection(note)) } }
        assertTrue(outbox.any { JSONObject(it.readText()).getString("scopeId") == scope })
    }

    private val originals get() = File(files, "memoed-sync-originals").listFiles().orEmpty().map { it.name }.toSet()
    private val received get() = File(files, "memoed-sync-received").listFiles().orEmpty().toList()
    private val outbox get() = File(files, "memoed-sync-outbox").listFiles().orEmpty().toList()
    private val copies get() = File(cache, "memoed-sync-copies").listFiles().orEmpty().toList()

    // --- Recipient -------------------------------------------------------------------------------------------

    @Test
    fun originalsTheNewProjectionNoLongerNamesAreDeleted() = runBlocking {
        val first = "first note".encodeToByteArray()
        val second = "second note".encodeToByteArray()
        server.originals[sha(first)] = first
        server.originals[sha(second)] = second
        server.receive = { snapshot(1) }

        core.plans += plan(1, original("source-1", first), original("source-2", second))
        val installed = sync.receive("ws-1", "scope-1", "sender")
        assertEquals("current", installed.state)
        assertEquals(setOf(sha(first), sha(second)), originals)
        assertEquals(setOf("source-1", "source-2"), installed.originals.keys)

        // The sender stopped the second original: the next projection no longer has it.
        core.plans += plan(2, original("source-1", first), JSONObject().put("sourceId", "source-2").put("availability", "origin_missing"))
        assertEquals("current", sync.receive("ws-1", "scope-1", "sender").state)
        assertEquals(setOf(sha(first)), originals)

        // Scope withdrawn (sync:false): an empty projection is installed and no copy is left.
        core.plans += plan(3)
        assertEquals("unavailable", sync.receive("ws-1", "scope-1", "sender").state)
        assertTrue(originals.isEmpty())
    }

    @Test
    fun anOriginalAnotherScopeStillNamesIsKept() = runBlocking {
        val shared = "shared note".encodeToByteArray()
        server.originals[sha(shared)] = shared
        server.receive = { snapshot(1) }
        core.plans += plan(1, original("source-1", shared))
        sync.receive("ws-1", "scope-1", "sender")
        core.plans += plan(1, original("source-1", shared))
        sync.receive("ws-1", "scope-2", "sender")
        core.plans += plan(2)
        sync.receive("ws-1", "scope-1", "sender")
        assertEquals(setOf(sha(shared)), originals)
    }

    @Test
    fun aRefusedInstalledScopeIsForgottenAndAnUnknownOneIsAnError() = runBlocking {
        val note = "revoked note".encodeToByteArray()
        server.originals[sha(note)] = note
        server.receive = { snapshot(1) }
        core.plans += plan(1, original("source-1", note))
        sync.receive("ws-1", "scope-1", "sender")
        assertEquals(1, received.size)

        server.receive = { throw MemoedServer.Failure(403, "authority_denied") }
        val revoked = sync.receive("ws-1", "scope-1", "sender")
        assertEquals(SyncContinuation.REVOKED, revoked.state)
        assertEquals("authority_denied", revoked.rejection)
        assertTrue(received.isEmpty())
        assertTrue(originals.isEmpty())

        // Never installed here: the same 403 is an authority error, not a revocation.
        val error = assertThrows(MemoedServer.Failure::class.java) { runBlocking { sync.receive("ws-1", "scope-9", "sender") } }
        assertEquals(403, error.status)
    }

    @Test
    fun anotherAccountRemovesThePreviousAccountsReceivedData() = runBlocking {
        val note = "account a note".encodeToByteArray()
        server.originals[sha(note)] = note
        server.receive = { snapshot(1) }
        core.plans += plan(1, original("source-1", note))
        sync.receive("ws-1", "scope-1", "sender")
        assertEquals(setOf(sha(note)), originals)

        accounts.uid = "owner-b"
        server.receive = { snapshot(1, owner = "owner-b") }
        core.plans += plan(1)
        sync.receive("ws-1", "scope-b", "sender")
        assertTrue(originals.isEmpty())
        assertEquals(listOf("owner-b"), received.map { JSONObject(it.readText()).getString("ownerId") })
    }

    @Test
    fun clearAllRemovesEveryLocalSyncFile() = runBlocking {
        val note = "note".encodeToByteArray()
        server.originals[sha(note)] = note
        server.receive = { snapshot(1) }
        core.plans += plan(1, original("source-1", note))
        sync.receive("ws-1", "scope-1", "sender")
        File(cache, "memoed-sync-copies").mkdirs()
        File(cache, "memoed-sync-copies/leftover").writeText("plain")
        sync.clearAll()
        assertTrue(received.isEmpty() && originals.isEmpty() && copies.isEmpty() && outbox.isEmpty())
    }

    @Test
    fun forgetAndSignOutClearsDataAndSecretsBeforeSigningOut() = runBlocking {
        val keys = SoftwareDeviceKeys()
        val devices = SyncDeviceStore(files, keys)
        val client = SyncClient(server, accounts, devices)
        val local = SyncContinuation(files, cache, client, processCore = core::process, elapsed = { clock += 10; clock })
        val device = client.device("ws-1")
        File(files, "memoed-sync-received").mkdirs()
        File(files, "memoed-sync-received/x.json").writeText(JSONObject().put("ownerId", "owner-a").toString())
        var signedOutWithData = true
        val revoked = forgetSyncAndSignOut(local, client, devices, revokeDevices = true) {
            signedOutWithData = received.isNotEmpty() || devices.registrations().isNotEmpty()
        }
        assertEquals(listOf(device.deviceId), revoked)
        assertFalse(signedOutWithData)
        assertTrue(keys.entries.isEmpty())
        assertEquals("sync_revoke_device", server.operations().last())
    }

    @Test
    fun receiveWindowFollowsTheServerClockNotTheDeviceClock() {
        // The server stamps its own time; the device's wall clock plays no part.
        val window = SyncContinuation.serverWindow(observedAtMs = 5_000_000, requestedElapsed = 100, answeredElapsed = 400, nowElapsed = 450)
        assertEquals(5_000_000L - 300, window.connectedAtMs)
        assertEquals(5_000_000L + 350, window.nowMs)
        assertTrue(window.connectedAtMs <= 5_000_000 && 5_000_000 <= window.nowMs && window.nowMs - 5_000_000 <= 5_000)
        // A reply that took longer than Core's 5 s freshness window still fails Core's check.
        val slow = SyncContinuation.serverWindow(observedAtMs = 5_000_000, requestedElapsed = 0, answeredElapsed = 6_000, nowElapsed = 6_000)
        assertTrue(slow.nowMs - 5_000_000 > 5_000)
    }

    // --- Sender ----------------------------------------------------------------------------------------------

    @Test
    fun plainCopiesAreDeletedWhenTheSendFails() = runBlocking {
        server.failUploads = 1
        val note = "copy me".encodeToByteArray()
        assertThrows(MemoedServer.Failure::class.java) { runBlocking { sync.send("ws-1", "scope-1", "recipient", selection(note)) } }
        assertTrue(core.handles.isNotEmpty())
        assertTrue(copies.isEmpty())
        // The dispatch is kept for a resume.
        assertEquals(1, outbox.size)
    }

    @Test
    fun aFailedUploadOrActivationResumesWithTheSameEffect() = runBlocking {
        val note = "resume me".encodeToByteArray()
        server.failUploads = 1
        assertThrows(MemoedServer.Failure::class.java) { runBlocking { sync.send("ws-1", "scope-1", "recipient", selection(note)) } }
        val coreCalls = core.calls
        server.failActivations = 1
        assertThrows(MemoedServer.Failure::class.java) { runBlocking { sync.send("ws-1", "scope-1", "recipient", selection(note)) } }
        val sent = sync.send("ws-1", "scope-1", "recipient", selection(note))

        assertEquals(coreCalls, core.calls)
        assertTrue(sent.resumed)
        assertEquals("committed", sent.phase)
        assertEquals("receipt-1", sent.receiptId)
        assertEquals(listOf("note-1"), sent.activatedOriginals)
        val approvals = server.commands.filter { it.getString("operation") == "sync_approve" }
        assertEquals(3, approvals.size)
        assertEquals(1, approvals.map { it.getString("effectId") to it.getString("payloadJson") }.toSet().size)
        assertEquals(1, server.operations().count { it == "sync_publish" })
        assertEquals(1, server.operations().count { it == "sync_record_source" })
        // Uploaded once successfully; the activation retry did not upload again.
        assertEquals(1, server.uploads.size)
        assertEquals(sha(note), server.uploads.single().first["x-memoed-sha256"])
        assertTrue(outbox.isEmpty())
        assertTrue(copies.isEmpty())
    }

    @Test
    fun aResumeWithADifferentRecipientDiscardsTheOutbox() = runBlocking {
        val note = "first bytes".encodeToByteArray()
        failedSend(note)
        val discarded = assertThrows(SyncContinuation.OutboxDiscarded::class.java) {
            runBlocking { sync.send("ws-1", "scope-1", "someone-else", selection(note)) }
        }
        assertEquals(SyncContinuation.OUTBOX_CONFLICT, discarded.code)
        assertTrue(outbox.isEmpty())
    }

    @Test
    fun aResumeWithDifferentBytesDiscardsTheOutbox() = runBlocking {
        failedSend("first bytes".encodeToByteArray())
        assertEquals(SyncContinuation.OUTBOX_CONFLICT, assertThrows(SyncContinuation.OutboxDiscarded::class.java) {
            runBlocking { sync.send("ws-1", "scope-1", "recipient", selection("other bytes".encodeToByteArray())) }
        }.code)
        assertTrue(outbox.isEmpty())
    }

    @Test
    fun aDefinitiveRefusalDiscardsTheOutboxAndTellsTheCaller() = runBlocking {
        val note = "refused".encodeToByteArray()
        failedSend(note)
        server.failActivations = 1
        server.activationFailure = "stale_authority"
        val discarded = assertThrows(SyncContinuation.OutboxDiscarded::class.java) {
            runBlocking { sync.send("ws-1", "scope-1", "recipient", selection(note)) }
        }
        assertEquals("stale_authority", discarded.code)
        assertEquals("scope-1", discarded.scopeId)
        assertTrue(outbox.isEmpty())
        assertEquals(SyncContinuation.DEFINITIVE_REFUSALS, setOf("stale_authority", "scope_conflict", "sync_commit_conflict",
            "sync_original_mismatch"))
    }

    @Test
    fun aQuotaRefusalKeepsTheOutboxSoTheSendCanResume() = runBlocking {
        val note = "quota".encodeToByteArray()
        failedSend(note)
        server.failActivations = 1
        server.activationFailure = "sync_quota_exceeded"
        assertEquals("sync_quota_exceeded", assertThrows(MemoedServer.Failure::class.java) {
            runBlocking { sync.send("ws-1", "scope-1", "recipient", selection(note)) }
        }.code)
        assertEquals(1, outbox.size)
    }

    @Test
    fun aRetryableFailureKeepsTheOutbox() = runBlocking {
        val note = "retry".encodeToByteArray()
        failedSend(note)
        server.failActivations = 1
        assertEquals("unavailable", assertThrows(MemoedServer.Failure::class.java) {
            runBlocking { sync.send("ws-1", "scope-1", "recipient", selection(note)) }
        }.code)
        assertEquals(1, outbox.size)
    }

    @Test
    fun discardOutboxDropsOnlyThatScope() = runBlocking {
        failedSend(scope = "scope-1")
        failedSend("second".encodeToByteArray(), scope = "scope-2")
        assertEquals(2, outbox.size)
        assertTrue(sync.discardOutbox("ws-1", "scope-1"))
        assertFalse(sync.discardOutbox("ws-1", "scope-1"))
        assertEquals(listOf("scope-2"), outbox.map { JSONObject(it.readText()).getString("scopeId") })
    }

    @Test
    fun outboxEntriesExpireAfterADay() = runBlocking {
        failedSend()
        assertEquals(wall, JSONObject(outbox.single().readText()).getLong("savedAtMs"))
        wall += SyncContinuation.OUTBOX_RETENTION_MS
        housekeeping()
        assertEquals(1, outbox.size)
        wall += 1
        housekeeping()
        assertTrue(outbox.isEmpty())
    }

    @Test
    fun crashLeftoversAreRemoved() = runBlocking {
        val record = JSONObject().put("ownerId", "owner-a").put("workspaceId", "ws-1").put("scopeId", "s").put("savedAtMs", wall).toString()
        File(files, "memoed-sync-outbox").mkdirs()
        File(files, "memoed-sync-received").mkdirs()
        File(files, "memoed-sync-outbox/a.json.tmp").writeText(record)
        File(files, "memoed-sync-received/b.json.tmp").writeText(record)
        File(cache, "memoed-sync-copies").mkdirs()
        File(cache, "memoed-sync-copies/sync-copy-leftover").writeText("plain note text")
        housekeeping()
        assertTrue(outbox.isEmpty() && received.isEmpty() && copies.isEmpty())
    }

    @Test
    fun aCompleteSendLeavesNoCopyOrOutbox() = runBlocking {
        val sent = sync.send("ws-1", "scope-1", "recipient", selection("whole".encodeToByteArray()))
        assertFalse(sent.resumed)
        assertEquals("committed", sent.phase)
        assertTrue(copies.isEmpty() && outbox.isEmpty())
        assertEquals(listOf("sync_register_device", "sync_record_source", "sync_approve", "sync_publish", "sync_activate_original"),
            server.operations())
    }

    // --- Fixtures --------------------------------------------------------------------------------------------

    private fun sha(bytes: ByteArray) = MemoedServer.sha256Hex(bytes)

    private fun snapshot(sequence: Long, owner: String = "owner-a") = JSONObject()
        .put("authority", JSONObject().put("observedAtMs", 1_795_000_000_000).put("sequence", sequence).put("ownerId", owner))
        .put("publication", JSONObject.NULL)

    private fun original(sourceId: String, bytes: ByteArray) = JSONObject().put("sourceId", sourceId).put("availability", "local")
        .put("prepared", JSONObject().put("sha256", sha(bytes)).put("bytes", bytes.size).put("mime", "text/plain"))

    private fun plan(sequence: Long, vararg originals: JSONObject) = JSONObject()
        .put("authorityWatermark", JSONObject().put("sequence", sequence))
        .put("receipt", JSONObject().put("sequence", sequence).put("projectionSha256", sequence.toString()))
        .put("collections", JSONArray()).put("excerpts", JSONArray()).put("originals", JSONArray(originals.toList()))

    private fun selection(bytes: ByteArray) = SyncContinuation.Selection(
        source = JSONObject().put("id", "note-1").put("ownerId", "owner-a").put("kind", "note")
            .put("rowRevision", 1).put("contentRevision", 1).put("sourceEpoch", 1)
            .put("original", JSONObject().put("sha256", sha(bytes)).put("bytes", bytes.size))
            .put("content", JSONObject().put("body", bytes.decodeToString())).put("correction", JSONObject.NULL),
        original = bytes, collectionId = "collection-1", collectionBody = "synthetic", excerptStartByte = null, excerptEndByte = null,
    )

    /**
     * A scripted Core: `source_sync_receive` answers `apply_required` with the next queued plan and then `current`
     * (or `unavailable` for an empty projection) once the stored receipt matches; the sender operations walk one
     * original copy, review and dispatch.
     */
    private class FakeCore {
        val plans = ArrayDeque<JSONObject>()
        val handles = mutableListOf<String>()
        var calls = 0
        private var dispatched = false
        private lateinit var original: JSONObject

        fun process(request: String): String {
            calls++
            val input = JSONObject(request)
            val result = when (input.getString("operation")) {
                "source_sync_receive" -> receive(input.getJSONObject("input"))
                "source_transfer_begin" -> {
                    val source = input.getJSONObject("spec").getJSONArray("sources").getJSONObject(0)
                    original = source.getJSONObject("original").put("sourceId", source.getString("id"))
                    dispatched = false
                    state("previewing")
                }
                "source_transfer_prepare_effect" -> state("ready").put("effect", effect())
                "source_transfer_advance" -> {
                    val event = input.getJSONObject("event")
                    when (event.getString("type")) {
                        "original_copy_prepared" -> {
                            handles += event.getJSONObject("copy").getString("handle")
                            state("awaiting_review")
                        }
                        "reviewed" -> state("reviewed").also { dispatched = true }
                        "sync_committed" -> state("committed")
                        else -> error("event")
                    }
                }
                else -> error("operation")
            }
            return JSONObject().put("ok", true).put("result", result).toString()
        }

        private fun state(phase: String) = JSONObject()
            .put("state", JSONObject().put("revision", calls).put("preview", JSONObject().put("payloadSha256", "p".repeat(64))
                .put("payload", JSONObject().put("sources", JSONArray()))))
            .put("view", JSONObject().put("phase", phase))

        private fun effect(): JSONObject {
            val sha = original.getString("sha256")
            if (!dispatched) return JSONObject().put("kind", "prepare_original_copy").put("id", "copy-effect")
                .put("originalSha256", sha).put("originalBytes", original.getLong("bytes"))
                .put("source", JSONObject().put("sourceId", original.getString("sourceId")))
            val payload = JSONObject().put("payload", "synthetic").put("original", sha).toString()
            return JSONObject().put("kind", "dispatch_transfer").put("purpose", "sync").put("id", "dispatch-effect-1")
                .put("payloadJson", payload).put("payloadSha256", MemoedServer.sha256Hex(payload.encodeToByteArray()))
                .put("attachments", JSONArray().put(JSONObject().put("source", JSONObject().put("sourceId", original.getString("sourceId")))
                    .put("handle", handles.last()).put("sha256", sha)))
        }

        private fun receive(input: JSONObject): JSONObject {
            val applied = input.opt("applied")
            val next = plans.firstOrNull()
            if (next != null && (applied !is JSONObject || applied.toString() != next.getJSONObject("receipt").toString())) {
                return JSONObject().put("state", "apply_required").put("plan", next)
                    .put("observedWatermark", next.getJSONObject("authorityWatermark"))
            }
            val plan = checkNotNull(plans.removeFirstOrNull()) { "no plan" }
            val empty = plan.getJSONArray("originals").length() == 0
            return JSONObject().put("state", if (empty) "unavailable" else "current")
                .put("observedWatermark", plan.getJSONObject("authorityWatermark"))
        }
    }
}
