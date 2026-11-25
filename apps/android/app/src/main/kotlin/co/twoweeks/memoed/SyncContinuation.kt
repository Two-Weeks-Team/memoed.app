package co.twoweeks.memoed

import android.content.Context
import android.os.SystemClock
import example.memoed.MemoedCore
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Collections
import java.util.UUID

/**
 * Continues a selected note on another device of the same Google account (D-13) by connecting the Core
 * selected-Sync operations (M3-03) to the server's Sync commands.
 *
 * Sender: `sync_record_source` → Core `source_transfer_preview`/`_begin` (purpose `sync`) → the Core asks for an
 * owned copy of the original (`prepare_original_copy`) → the copy is reviewed (`reviewed`) → Core emits
 * `dispatch_transfer` → the dispatch is kept in this device's outbox → `sync_approve` (explicit request) and
 * `sync_publish` with that effect and payload → Core `sync_committed` with the server receipt → the original's bytes
 * are uploaded and activated → the outbox entry is removed.
 *
 * Resuming: the server treats `sync_approve` and `sync_publish` with the same scope, effect and payload as the same
 * request (it returns the recorded approval and receipt), accepts an upload again while the original is
 * `pending`/`uploaded`/`active`, and activation of an `active` original is a no-op. A [send] for a scope that still has
 * an outbox entry therefore skips the Core run and repeats only the unfinished steps with the stored effect ID and
 * payload; the original bytes come from the caller's selection and must match the stored SHA-256. The plain-text copies
 * the Core asks for are deleted when [send] returns or fails (and, after a crash, by the next [send] or [receive]).
 *
 * An outbox entry keeps the payload (note text) in plain text, so it does not outlive its use: a definitive server
 * refusal ([DEFINITIVE_REFUSALS]) or a resume that does not match it discards the entry and fails with
 * [OutboxDiscarded]; [discardOutbox] drops one on request; entries not saved for [OUTBOX_RETENTION_MS] and leftover
 * temporary files are removed whenever this device next sends or receives.
 *
 * Recipient: `sync_receive` → Core `source_sync_receive` with the server authority and publication → an
 * `apply_required` plan is applied (active originals downloaded and checked against the published SHA-256) and its
 * receipt stored → originals no installed projection refers to any more are deleted → the next receive confirms
 * `current`. A 403 `authority_denied` for a scope this device has installed means the scope was revoked (or the
 * device can no longer prove itself); its projection and original copies are deleted (server README, "삭제 이행과
 * 보존").
 *
 * Received projections and outbox entries are kept per account; when another account uses Sync on this device, the
 * previous account's received data and outbox are deleted. [clearAll] removes everything (sign-out,
 * [forgetSyncAndSignOut]).
 *
 * Limits: only note originals (`text/plain`, which carry no metadata to remove) can be attached; the received
 * projection is kept in this component's own no-backup files, not in the protected Store or the main UI.
 */
internal class SyncContinuation(
    private val filesDir: File,
    private val cacheDir: File,
    private val client: SyncClient,
    private val processCore: (String) -> String = { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
    private val elapsed: () -> Long = SystemClock::elapsedRealtime,
    private val wallClock: () -> Long = System::currentTimeMillis,
) {
    constructor(context: Context, client: SyncClient) : this(context.noBackupFilesDir, context.cacheDir, client)

    data class Selection(
        val source: JSONObject,
        val original: ByteArray,
        val collectionId: String,
        val collectionBody: String,
        val excerptStartByte: Int?,
        val excerptEndByte: Int?,
    )

    data class Sent(
        val scopeId: String,
        val senderDeviceId: String,
        val recipientDeviceId: String,
        val payloadSha256: String,
        val receiptId: String,
        val serverSequence: Long,
        val phase: String,
        val activatedOriginals: List<String>,
        val resumed: Boolean = false,
    )

    data class Received(
        val state: String,
        val scopeId: String,
        val watermarkSequence: Long?,
        val projection: JSONObject?,
        val originals: Map<String, File>,
        val rejection: String? = null,
    )

    /**
     * The scope's pending send was removed from the outbox: the server refused it for good ([code] is its error, for
     * example `stale_authority`), or a resume did not match it (`SYNC_OUTBOX_CONFLICT`). The same scope ID cannot be
     * sent again on the server; send with a new scope ID.
     */
    class OutboxDiscarded(val scopeId: String, val code: String, cause: Throwable? = null) :
        IllegalStateException("SYNC_OUTBOX_DISCARDED:$code", cause)

    /** Serialises every change to the received files, the original copies and the outbox. */
    private val local = Mutex()

    /** Plain-text copies an unfinished [send] of this instance still uses; crash leftovers are everything else. */
    private val activeCopies: MutableSet<String> = Collections.synchronizedSet(mutableSetOf())

    private val appliedDir get() = File(filesDir, APPLIED_DIR)
    private val originalsDir get() = File(filesDir, ORIGINALS_DIR)
    private val outboxDir get() = File(filesDir, OUTBOX_DIR)
    private val copiesDir get() = File(cacheDir, COPIES_DIR)

    suspend fun send(workspaceId: String, scopeId: String, recipientDeviceId: String, selection: Selection): Sent {
        val device = client.device(workspaceId)
        local.withLock { retainOwner(device.ownerId) }
        val source = selection.source
        check(source.getString("ownerId") == device.ownerId && source.getString("kind") == "note") { "SYNC_SOURCE_OWNER" }
        check(recipientDeviceId != device.deviceId) { "SYNC_RECIPIENT_SELF" }
        val sourceId = source.getString("id")
        val version = JSONObject().put("rowRevision", source.getLong("rowRevision"))
            .put("contentRevision", source.getLong("contentRevision")).put("sourceEpoch", source.getLong("sourceEpoch"))
        val original = source.getJSONObject("original")
        check(MemoedServer.sha256Hex(selection.original) == original.getString("sha256") &&
            selection.original.size.toLong() == original.getLong("bytes")) { "SYNC_ORIGINAL_MISMATCH" }

        local.withLock { loadOutbox(device, scopeId) }?.let { pending ->
            if (pending.getString("recipientDeviceId") != recipientDeviceId || pending.getString("sourceId") != sourceId ||
                pending.getString("originalSha256") != original.getString("sha256")) {
                local.withLock { outboxFile(device.ownerId, device.workspaceId, scopeId).delete() }
                throw OutboxDiscarded(scopeId, OUTBOX_CONFLICT)
            }
            return finish(device, pending, selection, commit = null)
        }

        // The server's view of the source version (accessEpoch is the Core sourceEpoch).
        val body = (source.optJSONObject("correction") ?: source.optJSONObject("content"))?.optString("body")
        client.command(device, "sync_record_source", JSONObject()
            .put("source", JSONObject().put("sourceId", sourceId)
                .put("rowRevision", version.getLong("rowRevision")).put("contentRevision", version.getLong("contentRevision"))
                .put("contentDigest", body?.let { MemoedServer.sha256Hex(it.encodeToByteArray()) } ?: original.getString("sha256"))
                .put("tombstoneGeneration", 0).put("accessEpoch", version.getLong("sourceEpoch")))
            .put("expectedRowRevision", version.getLong("rowRevision") - 1).put("deleted", false))

        val reference = JSONObject().put("sourceId", sourceId).put("version", version)
        val excerpt = if (selection.excerptStartByte != null && selection.excerptEndByte != null) JSONObject()
            .put("range", JSONObject().put("startByte", selection.excerptStartByte).put("endByte", selection.excerptEndByte))
            .put("redactions", JSONArray()) else JSONObject.NULL
        val intent = JSONObject().put("ownerId", device.ownerId).put("purpose", "sync")
            .put("selections", JSONArray().put(JSONObject().put("sourceId", sourceId).put("version", version)
                .put("excerpt", excerpt).put("includeOriginal", true)))
            .put("collections", JSONArray().put(JSONObject().put("id", selection.collectionId)
                .put("body", selection.collectionBody).put("sources", JSONArray().put(reference))))
        val started = elapsed()
        var result = core("source_transfer_begin", JSONObject().put("spec", JSONObject()
            .put("runId", "sync-" + UUID.randomUUID()).put("clockDomain", CLOCK_DOMAIN)
            .put("startedAtMs", started).put("stopAtMs", started + RUN_MS).put("consentEpoch", CONSENT_EPOCH)
            .put("intent", intent).put("sources", JSONArray().put(source)).put("reviewedSha256", JSONObject.NULL)))
        // The user's explicit Sync choice on this device; the server records its own approval below.
        fun authority(serverSequence: Long) = JSONObject().put("ownerId", device.ownerId)
            .put("scopeDigest", result.getJSONObject("state").getJSONObject("preview").getString("payloadSha256"))
            .put("consentEpoch", CONSENT_EPOCH)
            .put("sourceVersions", result.getJSONObject("state").getJSONObject("preview").getJSONObject("payload").getJSONArray("sources"))
            .put("sync", true).put("share", false).put("cloudAi", false).put("revoked", false)
            .put("observedAtMs", elapsed()).put("serverSequence", serverSequence)
        fun step(operation: String, event: JSONObject?, serverSequence: Long = 0): JSONObject {
            val state = result.getJSONObject("state")
            val request = JSONObject().put("state", state).put("expectedRevision", state.getLong("revision"))
                .put("nowMs", elapsed()).put("clockDomain", CLOCK_DOMAIN).put("authority", authority(serverSequence))
            if (event != null) request.put("event", event)
            result = core(operation, request)
            return result
        }

        val prepared = mutableListOf<File>()
        try {
            var effect = step("source_transfer_prepare_effect", null).optJSONObject("effect")
            while (effect?.getString("kind") == "prepare_original_copy") {
                check(effect.getString("originalSha256") == original.getString("sha256") &&
                    effect.getLong("originalBytes") == original.getLong("bytes")) { "SYNC_COPY_REQUEST" }
                // A text/plain note original has no metadata; the owned copy is the same bytes.
                val handle = "sync-copy-" + UUID.randomUUID()
                val copy = File(copiesDir.apply { mkdirs() }, handle)
                activeCopies += handle
                prepared += copy
                copy.writeBytes(selection.original)
                step("source_transfer_advance", JSONObject().put("type", "original_copy_prepared")
                    .put("effectId", effect.getString("id")).put("copy", JSONObject()
                        .put("source", effect.getJSONObject("source")).put("originalSha256", effect.getString("originalSha256"))
                        .put("sha256", effect.getString("originalSha256")).put("bytes", effect.getLong("originalBytes"))
                        .put("mime", "text/plain").put("metadataPolicy", "memoed-export@1").put("handle", handle)))
                check(result.getJSONObject("view").getString("phase") == "awaiting_review") { "SYNC_REVIEW_EXPECTED" }
                // Review of the final bytes is the caller's explicit Sync request.
                step("source_transfer_advance", JSONObject().put("type", "reviewed")
                    .put("payloadSha256", result.getJSONObject("state").getJSONObject("preview").getString("payloadSha256")))
                effect = step("source_transfer_prepare_effect", null).optJSONObject("effect")
            }
            val dispatch = checkNotNull(effect) { "SYNC_DISPATCH_MISSING" }
            check(dispatch.getString("kind") == "dispatch_transfer" && dispatch.getString("purpose") == "sync") { "SYNC_DISPATCH_KIND" }
            val payloadJson = dispatch.getString("payloadJson")
            val payloadSha256 = dispatch.getString("payloadSha256")
            check(MemoedServer.sha256Hex(payloadJson.encodeToByteArray()) == payloadSha256) { "SYNC_PAYLOAD_DIGEST" }
            val attachments = JSONArray()
            val dispatched = dispatch.getJSONArray("attachments")
            for (index in 0 until dispatched.length()) {
                val attachment = dispatched.getJSONObject(index)
                check(attachment.getJSONObject("source").getString("sourceId") == sourceId) { "SYNC_ATTACHMENT_SOURCE" }
                val copy = prepared.firstOrNull { it.name == attachment.getString("handle") }
                check(copy != null && MemoedServer.sha256Hex(copy.readBytes()) == attachment.getString("sha256")) { "SYNC_COPY_DIGEST" }
                attachments.put(JSONObject().put("sourceId", sourceId).put("sha256", attachment.getString("sha256")))
            }
            val outbox = JSONObject().put("schemaVersion", 1).put("ownerId", device.ownerId)
                .put("workspaceId", device.workspaceId).put("deviceId", device.deviceId).put("scopeId", scopeId)
                .put("recipientDeviceId", recipientDeviceId).put("sourceId", sourceId)
                .put("originalSha256", original.getString("sha256")).put("effectId", dispatch.getString("id"))
                .put("payloadJson", payloadJson).put("payloadSha256", payloadSha256).put("attachments", attachments)
                .put("published", JSONObject.NULL).put("phase", JSONObject.NULL)
                .put("uploaded", JSONArray()).put("activated", JSONArray())
            local.withLock { saveOutbox(outbox) }
            return finish(device, outbox, selection) { receiptId, serverSequence ->
                step("source_transfer_advance", JSONObject().put("type", "sync_committed")
                    .put("effectId", outbox.getString("effectId")).put("payloadSha256", payloadSha256)
                    .put("receiptId", receiptId).put("serverSequence", serverSequence), serverSequence)
                result.getJSONObject("view").getString("phase")
            }
        } finally {
            prepared.forEach {
                it.delete()
                activeCopies -= it.name
            }
        }
    }

    /**
     * The server steps after the Core dispatch, each skipped when the outbox records it as done. [commit] advances the
     * Core run of this call; a resumed send has no Core run (the earlier one ended with its process or call).
     */
    private suspend fun finish(device: SyncDeviceStore.Device, outbox: JSONObject, selection: Selection,
        commit: ((String, Long) -> String)?): Sent = try {
        steps(device, outbox, selection, commit)
    } catch (failure: MemoedServer.Failure) {
        if (failure.code !in DEFINITIVE_REFUSALS) throw failure
        val scopeId = outbox.getString("scopeId")
        withContext(NonCancellable) { local.withLock { outboxFile(device.ownerId, device.workspaceId, scopeId).delete() } }
        throw OutboxDiscarded(scopeId, failure.code, failure)
    }

    private suspend fun steps(device: SyncDeviceStore.Device, outbox: JSONObject, selection: Selection,
        commit: ((String, Long) -> String)?): Sent {
        val scopeId = outbox.getString("scopeId")
        val effectId = outbox.getString("effectId")
        val payloadJson = outbox.getString("payloadJson")
        val payloadSha256 = outbox.getString("payloadSha256")
        val recipientDeviceId = outbox.getString("recipientDeviceId")
        val approved = client.command(device, "sync_approve", JSONObject().put("scopeId", scopeId)
            .put("recipientDeviceId", recipientDeviceId).put("consentEpoch", CONSENT_EPOCH).put("effectId", effectId)
            .put("payloadJson", payloadJson).put("explicitRequest", true))
        check(approved.getString("payloadSha256") == payloadSha256) { "SYNC_APPROVE_DIGEST" }
        val published = outbox.optJSONObject("published") ?: client.command(device, "sync_publish", JSONObject()
            .put("scopeId", scopeId).put("effectId", effectId).put("payloadJson", payloadJson)).let {
            JSONObject().put("receiptId", it.getString("receiptId")).put("serverSequence", it.getLong("serverSequence"))
        }.also { local.withLock { saveOutbox(outbox.put("published", it)) } }
        val receiptId = published.getString("receiptId")
        val serverSequence = published.getLong("serverSequence")
        if (commit != null && outbox.isNull("phase")) {
            val phase = commit(receiptId, serverSequence)
            local.withLock { saveOutbox(outbox.put("phase", phase)) }
        }

        val attachments = outbox.getJSONArray("attachments")
        for (index in 0 until attachments.length()) {
            val attachment = attachments.getJSONObject(index)
            val sourceId = attachment.getString("sourceId")
            if (!outbox.getJSONArray("uploaded").contains(sourceId)) {
                check(MemoedServer.sha256Hex(selection.original) == attachment.getString("sha256")) { "SYNC_COPY_DIGEST" }
                client.upload(device, scopeId, sourceId, selection.original)
                local.withLock { saveOutbox(outbox.put("uploaded", outbox.getJSONArray("uploaded").put(sourceId))) }
            }
            if (!outbox.getJSONArray("activated").contains(sourceId)) {
                client.command(device, "sync_activate_original", JSONObject().put("scopeId", scopeId).put("sourceId", sourceId))
                local.withLock { saveOutbox(outbox.put("activated", outbox.getJSONArray("activated").put(sourceId))) }
            }
        }
        local.withLock { outboxFile(device.ownerId, device.workspaceId, scopeId).delete() }
        val activated = outbox.getJSONArray("activated").let { list -> (0 until list.length()).map(list::getString) }
        return Sent(scopeId, device.deviceId, recipientDeviceId, payloadSha256, receiptId, serverSequence,
            outbox.optString("phase").takeUnless { outbox.isNull("phase") } ?: "resumed", activated, resumed = commit == null)
    }

    suspend fun receive(workspaceId: String, scopeId: String, senderDeviceId: String): Received {
        val device = client.device(workspaceId)
        val scope = JSONObject().put("ownerId", device.ownerId).put("workspaceId", "sync:$workspaceId")
            .put("scopeId", scopeId).put("senderDeviceId", senderDeviceId).put("recipientDeviceId", device.deviceId)
        local.withLock {
            retainOwner(device.ownerId)
            repeat(2) {
                val stored = loadApplied(device, scopeId)
                var requested = elapsed()
                val snapshot = try {
                    // Measured after the account's tokens are ready, right before the request leaves.
                    client.command(device, "sync_receive", JSONObject().put("scopeId", scopeId)) { requested = elapsed() }
                } catch (failure: MemoedServer.Failure) {
                    if (failure.status == 403 && failure.code == "authority_denied" && stored != null) {
                        forget(device, scopeId)
                        return Received(REVOKED, scopeId, null, null, emptyMap(), failure.code)
                    }
                    throw failure
                }
                val answered = elapsed()
                val authority = snapshot.getJSONObject("authority")
                val window = serverWindow(authority.getLong("observedAtMs"), requested, answered, elapsed())
                val decision = core("source_sync_receive", JSONObject().put("input", JSONObject()
                    .put("scope", scope).put("nowMs", window.nowMs).put("connectedAtMs", window.connectedAtMs)
                    .put("authority", authority)
                    .put("publication", snapshot.opt("publication") ?: JSONObject.NULL)
                    .put("watermark", stored?.opt("watermark") ?: JSONObject.NULL)
                    .put("applied", stored?.opt("applied") ?: JSONObject.NULL)))
                val state = decision.getString("state")
                val watermark = decision.optJSONObject("observedWatermark")?.getLong("sequence")
                when (state) {
                    "apply_required" -> apply(scopeId, device, decision.getJSONObject("plan"))
                    "current" -> return Received(state, scopeId, watermark, stored?.getJSONObject("projection"), files(stored))
                    else -> return Received(state, scopeId, watermark, null, emptyMap(), decision.optString("rejectionCode").ifEmpty { null })
                }
            }
        }
        error("SYNC_APPLY_NOT_CONFIRMED")
    }

    /**
     * Drops the pending send of [scopeId] in [workspaceId] (any account), without contacting the server. Returns
     * whether there was one. Its plain-text payload goes with it; the scope ID stays used on the server.
     */
    suspend fun discardOutbox(workspaceId: String, scopeId: String): Boolean = local.withLock {
        outboxDir.listFiles()?.filter { file ->
            file.name.endsWith(".json") && runCatching {
                JSONObject(file.readText(Charsets.UTF_8)).let {
                    it.optString("workspaceId") == workspaceId && it.optString("scopeId") == scopeId
                }
            }.getOrDefault(false)
        }.orEmpty().map { it.delete() }.any { it }
    }

    /** Deletes every received projection, original copy, outbox entry and plain-text copy on this device. */
    suspend fun clearAll() = local.withLock {
        listOf(appliedDir, originalsDir, outboxDir, copiesDir).forEach { it.deleteRecursively() }
    }

    private suspend fun apply(scopeId: String, device: SyncDeviceStore.Device, plan: JSONObject) {
        val originals = plan.getJSONArray("originals")
        val directory = originalsDir.apply { mkdirs() }
        for (index in 0 until originals.length()) {
            val original = originals.getJSONObject(index)
            if (original.getString("availability") != "local") continue
            val prepared = original.getJSONObject("prepared")
            val sha256 = prepared.getString("sha256")
            check(SHA256.matches(sha256)) { "SYNC_ORIGINAL_DIGEST" }
            val target = File(directory, sha256)
            if (target.isFile && MemoedServer.sha256Hex(target.readBytes()) == sha256) continue
            val bytes = prepared.getLong("bytes")
            check(bytes in 1..MAX_DOWNLOAD_BYTES) { "SYNC_ORIGINAL_TOO_LARGE" }
            val download = client.download(device, scopeId, original.getString("sourceId"), sha256, bytes.toInt())
            check(download.bytes.size.toLong() == bytes && download.mime == prepared.getString("mime")) { "SYNC_ORIGINAL_MISMATCH" }
            val temporary = File(directory, "$sha256.tmp").apply { writeBytes(download.bytes) }
            check(temporary.renameTo(target)) { "SYNC_ORIGINAL_WRITE" }
        }
        val projection = JSONObject().put("collections", plan.getJSONArray("collections"))
            .put("excerpts", plan.getJSONArray("excerpts")).put("originals", originals)
        val record = JSONObject().put("schemaVersion", 2).put("ownerId", device.ownerId)
            .put("workspaceId", device.workspaceId).put("scopeId", scopeId)
            .put("watermark", plan.getJSONObject("authorityWatermark")).put("applied", plan.getJSONObject("receipt"))
            .put("projection", projection)
        writeAtomically(appliedFile(device.ownerId, device.workspaceId, scopeId), record)
        // The new projection replaces the old one: copies it no longer names (and no other scope names) go.
        collectOriginals()
    }

    /** Removes one scope's projection and the original copies no other installed projection refers to. */
    private fun forget(device: SyncDeviceStore.Device, scopeId: String) {
        appliedFile(device.ownerId, device.workspaceId, scopeId).delete()
        collectOriginals()
    }

    /**
     * Housekeeping before every send and receive: deletes received projections and outbox entries of any other
     * account (or of an unknown one), outbox entries not saved for [OUTBOX_RETENTION_MS], temporary files a crash
     * left behind, plain-text copies no running send of this instance uses, and then unreferenced original copies.
     */
    private fun retainOwner(ownerId: String) {
        val now = wallClock()
        for (directory in listOf(appliedDir, outboxDir)) {
            directory.listFiles()?.forEach { file ->
                val record = if (file.name.endsWith(".json")) runCatching { JSONObject(file.readText(Charsets.UTF_8)) }.getOrNull() else null
                val expired = directory == outboxDir && record != null &&
                    (record.optLong("savedAtMs", -1L).let { it < 0 || now - it > OUTBOX_RETENTION_MS })
                if (record?.optString("ownerId") != ownerId || expired) file.delete()
            }
        }
        copiesDir.listFiles()?.filter { it.name !in activeCopies }?.forEach { it.deleteRecursively() }
        collectOriginals()
    }

    /** Deletes every original copy (and leftover temporary file) that no installed projection names as local. */
    private fun collectOriginals() {
        val referenced = appliedDir.listFiles()?.filter { it.name.endsWith(".json") }.orEmpty().flatMap { file ->
            runCatching { localOriginals(JSONObject(file.readText(Charsets.UTF_8))) }.getOrDefault(emptyList())
        }.toSet()
        originalsDir.listFiles()?.filter { it.name !in referenced }?.forEach { it.deleteRecursively() }
    }

    private fun localOriginals(record: JSONObject): List<String> {
        val originals = record.getJSONObject("projection").getJSONArray("originals")
        return (0 until originals.length()).map(originals::getJSONObject)
            .filter { it.getString("availability") == "local" }
            .map { it.getJSONObject("prepared").getString("sha256") }
    }

    private fun files(stored: JSONObject?): Map<String, File> {
        val originals = stored?.getJSONObject("projection")?.getJSONArray("originals") ?: return emptyMap()
        return (0 until originals.length()).map(originals::getJSONObject)
            .filter { it.getString("availability") == "local" }
            .associate { it.getString("sourceId") to File(originalsDir, it.getJSONObject("prepared").getString("sha256")) }
    }

    private fun appliedFile(ownerId: String, workspaceId: String, scopeId: String) =
        File(appliedDir, slot(ownerId, workspaceId, scopeId) + ".json")

    private fun outboxFile(ownerId: String, workspaceId: String, scopeId: String) =
        File(outboxDir, slot(ownerId, workspaceId, scopeId) + ".json")

    private fun loadApplied(device: SyncDeviceStore.Device, scopeId: String): JSONObject? =
        read(appliedFile(device.ownerId, device.workspaceId, scopeId), device, scopeId)

    private fun loadOutbox(device: SyncDeviceStore.Device, scopeId: String): JSONObject? =
        read(outboxFile(device.ownerId, device.workspaceId, scopeId), device, scopeId)
            ?.takeIf { it.getString("deviceId") == device.deviceId }

    private fun saveOutbox(outbox: JSONObject) {
        outbox.put("savedAtMs", wallClock())
        writeAtomically(outboxFile(outbox.getString("ownerId"), outbox.getString("workspaceId"), outbox.getString("scopeId")), outbox)
    }

    private fun read(file: File, device: SyncDeviceStore.Device, scopeId: String): JSONObject? =
        file.takeIf { it.isFile }?.let { JSONObject(it.readText(Charsets.UTF_8)) }?.takeIf { record ->
            record.optString("ownerId") == device.ownerId && record.optString("workspaceId") == device.workspaceId &&
                record.optString("scopeId") == scopeId
        }

    private fun writeAtomically(file: File, record: JSONObject) {
        file.parentFile?.mkdirs()
        val temporary = File(file.parentFile, file.name + ".tmp").apply { writeText(record.toString()) }
        check(temporary.renameTo(file)) { "SYNC_LOCAL_WRITE" }
    }

    private fun core(operation: String, arguments: JSONObject): JSONObject {
        val response = JSONObject(processCore(arguments.put("schemaVersion", 1).put("operation", operation).toString()))
        check(response.getBoolean("ok")) { "CORE_" + response.getJSONObject("error").getString("code") }
        return response.getJSONObject("result")
    }

    /** The Core receive window, on the server's clock. */
    data class ServerWindow(val connectedAtMs: Long, val nowMs: Long)

    companion object {
        const val REVOKED = "revoked"
        const val OUTBOX_CONFLICT = "SYNC_OUTBOX_CONFLICT"

        /** Server refusals after which the same scope can never be sent (sync.mjs, sync-routes.mjs).
         * `sync_quota_exceeded` is not one: the account can free quota (revoke a device or scope, delete
         * originals) and the same send then succeeds, so the outbox keeps the entry. */
        val DEFINITIVE_REFUSALS = setOf("stale_authority", "scope_conflict", "sync_commit_conflict",
            "sync_original_mismatch")

        /** An outbox entry not saved for this long is removed with its plain-text payload. */
        const val OUTBOX_RETENTION_MS = 24L * 60 * 60 * 1000
        private const val CLOCK_DOMAIN = "android-boot-elapsed-v1"
        private const val CONSENT_EPOCH = 1L
        private const val RUN_MS = 120_000L
        private const val MAX_DOWNLOAD_BYTES = 16L * 1024 * 1024
        private const val ORIGINALS_DIR = "memoed-sync-originals"
        private const val APPLIED_DIR = "memoed-sync-received"
        private const val OUTBOX_DIR = "memoed-sync-outbox"
        private const val COPIES_DIR = "memoed-sync-copies"
        private val SHA256 = Regex("[0-9a-f]{64}")

        /**
         * Core accepts an authority observed after connecting and at most 5 s before now, all on one clock. The
         * server stamps `observedAtMs` on its own clock while handling this request, so the window is expressed on
         * that clock with the device's monotonic clock (not its wall clock): the server cannot have observed before
         * the request left ([requestedElapsed]) or after the reply arrived ([answeredElapsed]). Hence
         * `connectedAtMs = observedAtMs − round trip` and `nowMs = observedAtMs + time since the request left`, and
         * the 5 s check becomes "the reply took at most 5 s from request to decision", whatever the device's wall
         * clock says.
         */
        fun serverWindow(observedAtMs: Long, requestedElapsed: Long, answeredElapsed: Long, nowElapsed: Long): ServerWindow {
            val roundTrip = (answeredElapsed - requestedElapsed).coerceAtLeast(0L)
            val sinceRequest = (nowElapsed - requestedElapsed).coerceAtLeast(roundTrip)
            return ServerWindow((observedAtMs - roundTrip).coerceAtLeast(0L), observedAtMs + sinceRequest)
        }

        private fun slot(ownerId: String, workspaceId: String, scopeId: String) =
            MemoedServer.sha256Hex("memoed-sync-scope@1\u0000$ownerId\u0000$workspaceId\u0000$scopeId".encodeToByteArray())

        private fun JSONArray.contains(value: String) = (0 until length()).any { getString(it) == value }
    }
}

/**
 * Sign-out with Sync clean-up: deletes this device's received projections, original copies, outbox and plain-text
 * copies and its sealed device secrets, then signs the account out. With [revokeDevices], the current account's
 * stored devices are first revoked on the server (which also revokes their scopes and frees their device slots);
 * otherwise they stay registered on the server without a secret on this device (README, Sync device secret recovery).
 * Local data is removed before the sign-out, so a failed sign-out leaves nothing behind.
 */
internal suspend fun forgetSyncAndSignOut(
    sync: SyncContinuation,
    client: SyncClient,
    devices: SyncDeviceStore,
    revokeDevices: Boolean,
    signOut: suspend () -> Unit,
): List<String> {
    val revoked = mutableListOf<String>()
    if (revokeDevices) {
        for (registration in client.storedRegistrations()) {
            client.revokeDevice(registration)
            revoked += registration.deviceId
        }
    }
    sync.clearAll()
    devices.clearAll()
    signOut()
    return revoked
}
