package co.twoweeks.memoed

import android.content.Context
import android.os.SystemClock
import example.memoed.MemoedCore
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * Continues a selected note on another device of the same Google account (D-13) by connecting the Core
 * selected-Sync operations (M3-03) to the server's Sync commands.
 *
 * Sender: `sync_record_source` → Core `source_transfer_preview`/`_begin` (purpose `sync`) → the Core asks for an
 * owned copy of the original (`prepare_original_copy`) → the copy is reviewed (`reviewed`) → Core emits
 * `dispatch_transfer` → `sync_approve` (explicit request) and `sync_publish` with that effect and payload → Core
 * `sync_committed` with the server receipt → the original's prepared bytes are uploaded and activated.
 *
 * Recipient: `sync_receive` → Core `source_sync_receive` with the server authority and publication → an
 * `apply_required` plan is applied (active originals downloaded and checked against the published SHA-256) and its
 * receipt stored → the next receive confirms `current`.
 *
 * Limits: only note originals (`text/plain`, which carry no metadata to remove) can be attached; the received
 * projection is kept in this component's own no-backup files, not in the protected Store or the main UI.
 */
internal class SyncContinuation(
    private val context: Context,
    private val client: SyncClient,
    private val processCore: (String) -> String = { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
    private val wallClock: () -> Long = System::currentTimeMillis,
    private val elapsed: () -> Long = SystemClock::elapsedRealtime,
) {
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
    )

    data class Received(
        val state: String,
        val scopeId: String,
        val watermarkSequence: Long?,
        val projection: JSONObject?,
        val originals: Map<String, File>,
        val rejection: String? = null,
    )

    suspend fun send(workspaceId: String, scopeId: String, recipientDeviceId: String, selection: Selection): Sent {
        val device = client.device(workspaceId)
        val source = selection.source
        check(source.getString("ownerId") == device.ownerId && source.getString("kind") == "note") { "SYNC_SOURCE_OWNER" }
        check(recipientDeviceId != device.deviceId) { "SYNC_RECIPIENT_SELF" }
        val sourceId = source.getString("id")
        val version = JSONObject().put("rowRevision", source.getLong("rowRevision"))
            .put("contentRevision", source.getLong("contentRevision")).put("sourceEpoch", source.getLong("sourceEpoch"))
        val original = source.getJSONObject("original")
        check(MemoedServer.sha256Hex(selection.original) == original.getString("sha256") &&
            selection.original.size.toLong() == original.getLong("bytes")) { "SYNC_ORIGINAL_MISMATCH" }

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

        val copies = File(context.cacheDir, "memoed-sync-copies").apply { mkdirs() }
        val prepared = mutableMapOf<String, File>()
        var effect = step("source_transfer_prepare_effect", null).optJSONObject("effect")
        while (effect?.getString("kind") == "prepare_original_copy") {
            check(effect.getString("originalSha256") == original.getString("sha256") &&
                effect.getLong("originalBytes") == original.getLong("bytes")) { "SYNC_COPY_REQUEST" }
            // A text/plain note original has no metadata; the owned copy is the same bytes.
            val handle = "sync-copy-" + UUID.randomUUID()
            val copy = File(copies, handle).apply { writeBytes(selection.original) }
            prepared[handle] = copy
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
        val effectId = dispatch.getString("id")

        val approved = client.command(device, "sync_approve", JSONObject().put("scopeId", scopeId)
            .put("recipientDeviceId", recipientDeviceId).put("consentEpoch", CONSENT_EPOCH).put("effectId", effectId)
            .put("payloadJson", payloadJson).put("explicitRequest", true))
        check(approved.getString("payloadSha256") == payloadSha256) { "SYNC_APPROVE_DIGEST" }
        val published = client.command(device, "sync_publish", JSONObject().put("scopeId", scopeId)
            .put("effectId", effectId).put("payloadJson", payloadJson))
        val receiptId = published.getString("receiptId")
        val serverSequence = published.getLong("serverSequence")
        step("source_transfer_advance", JSONObject().put("type", "sync_committed").put("effectId", effectId)
            .put("payloadSha256", payloadSha256).put("receiptId", receiptId).put("serverSequence", serverSequence),
            serverSequence)
        val phase = result.getJSONObject("view").getString("phase")

        val activated = mutableListOf<String>()
        val attachments = dispatch.getJSONArray("attachments")
        for (index in 0 until attachments.length()) {
            val attachment = attachments.getJSONObject(index)
            val attachedSource = attachment.getJSONObject("source").getString("sourceId")
            val copy = checkNotNull(prepared[attachment.getString("handle")]) { "SYNC_COPY_MISSING" }
            val bytes = copy.readBytes()
            check(MemoedServer.sha256Hex(bytes) == attachment.getString("sha256")) { "SYNC_COPY_DIGEST" }
            client.upload(device, scopeId, attachedSource, bytes)
            client.command(device, "sync_activate_original", JSONObject().put("scopeId", scopeId).put("sourceId", attachedSource))
            activated += attachedSource
        }
        prepared.values.forEach { it.delete() }
        return Sent(scopeId, device.deviceId, recipientDeviceId, payloadSha256, receiptId, serverSequence, phase, activated)
    }

    suspend fun receive(workspaceId: String, scopeId: String, senderDeviceId: String): Received {
        val device = client.device(workspaceId)
        val scope = JSONObject().put("ownerId", device.ownerId).put("workspaceId", "sync:$workspaceId")
            .put("scopeId", scopeId).put("senderDeviceId", senderDeviceId).put("recipientDeviceId", device.deviceId)
        repeat(2) {
            val stored = loadApplied(scopeId)
            val connectedAt = wallClock() - CLOCK_ALLOWANCE_MS
            val snapshot = client.command(device, "sync_receive", JSONObject().put("scopeId", scopeId))
            val decision = core("source_sync_receive", JSONObject().put("input", JSONObject()
                .put("scope", scope).put("nowMs", wallClock() + CLOCK_ALLOWANCE_MS).put("connectedAtMs", connectedAt)
                .put("authority", snapshot.getJSONObject("authority"))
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
        error("SYNC_APPLY_NOT_CONFIRMED")
    }

    private suspend fun apply(scopeId: String, device: SyncDeviceStore.Device, plan: JSONObject) {
        val originals = plan.getJSONArray("originals")
        val directory = File(context.noBackupFilesDir, ORIGINALS_DIR).apply { mkdirs() }
        for (index in 0 until originals.length()) {
            val original = originals.getJSONObject(index)
            if (original.getString("availability") != "local") continue
            val prepared = original.getJSONObject("prepared")
            val sha256 = prepared.getString("sha256")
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
        val record = JSONObject().put("schemaVersion", 1).put("scopeId", scopeId)
            .put("watermark", plan.getJSONObject("authorityWatermark")).put("applied", plan.getJSONObject("receipt"))
            .put("projection", projection)
        val file = appliedFile(scopeId)
        val temporary = File(file.parentFile, file.name + ".tmp").apply { writeText(record.toString()) }
        check(temporary.renameTo(file)) { "SYNC_APPLY_WRITE" }
    }

    private fun files(stored: JSONObject?): Map<String, File> {
        val originals = stored?.getJSONObject("projection")?.getJSONArray("originals") ?: return emptyMap()
        val directory = File(context.noBackupFilesDir, ORIGINALS_DIR)
        return (0 until originals.length()).map(originals::getJSONObject)
            .filter { it.getString("availability") == "local" }
            .associate { it.getString("sourceId") to File(directory, it.getJSONObject("prepared").getString("sha256")) }
    }

    private fun appliedFile(scopeId: String) = File(File(context.noBackupFilesDir, APPLIED_DIR).apply { mkdirs() },
        MemoedServer.sha256Hex(scopeId.encodeToByteArray()) + ".json")

    private fun loadApplied(scopeId: String): JSONObject? = appliedFile(scopeId).takeIf { it.isFile }?.let {
        JSONObject(it.readText()).takeIf { record -> record.getString("scopeId") == scopeId }
    }

    private fun core(operation: String, arguments: JSONObject): JSONObject {
        val response = JSONObject(processCore(arguments.put("schemaVersion", 1).put("operation", operation).toString()))
        check(response.getBoolean("ok")) { "CORE_" + response.getJSONObject("error").getString("code") }
        return response.getJSONObject("result")
    }

    companion object {
        private const val CLOCK_DOMAIN = "android-boot-elapsed-v1"
        private const val CONSENT_EPOCH = 1L
        private const val RUN_MS = 120_000L
        // Core accepts an authority observed after connecting and at most 5 s before now. The server observes on
        // its own clock; this allowance absorbs a small device/server clock difference on both ends of the window.
        private const val CLOCK_ALLOWANCE_MS = 1_500L
        private const val MAX_DOWNLOAD_BYTES = 16L * 1024 * 1024
        private const val ORIGINALS_DIR = "memoed-sync-originals"
        private const val APPLIED_DIR = "memoed-sync-received"
    }
}
