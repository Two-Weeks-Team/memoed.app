package co.twoweeks.memoed

import android.os.SystemClock
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.StoreException
import example.memoed.MemoedCore
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

internal class ExcerptShare(private val store: ProtectedStore) {
    class Preview internal constructor(
        val text: String,
        internal val evidence: AppServices.Evidence,
        internal val payloadDigest: String,
        internal val consentRevision: Long,
    )

    fun preview(evidence: AppServices.Evidence): Preview = withCurrentSource(evidence) { source, consent ->
        val selection = selection(evidence, source)
        Preview(evidence.excerpt, evidence, selection.digest, consent)
    }

    fun approve(preview: Preview): String = withCurrentSource(preview.evidence, preview.consentRevision) { source, consent ->
        val selection = selection(preview.evidence, source)
        if (preview.payloadDigest != selection.digest || preview.text != preview.evidence.excerpt) {
            throw StoreException("STALE_SHARE")
        }
        val started = SystemClock.elapsedRealtime()
        val run = core("source_transfer_begin", json("spec" to json(
            "runId" to UUID.randomUUID().toString(),
            "clockDomain" to CLOCK_DOMAIN,
            "startedAtMs" to started,
            "stopAtMs" to started + 30_000,
            "consentEpoch" to consent,
            "intent" to selection.intent,
            "sources" to JSONArray().put(source),
            "reviewedSha256" to selection.digest,
        )))
        val state = run.getJSONObject("state")
        val now = SystemClock.elapsedRealtime()
        val result = core("source_transfer_prepare_effect", json(
            "state" to state,
            "expectedRevision" to state.getLong("revision"),
            "nowMs" to now,
            "clockDomain" to CLOCK_DOMAIN,
            "authority" to json(
                "ownerId" to AppServices.OWNER,
                "scopeDigest" to selection.digest,
                "consentEpoch" to consent,
                "sourceVersions" to selection.versions,
                "sync" to false,
                "cloudAi" to false,
                "share" to true,
                "revoked" to false,
                "observedAtMs" to now,
                "serverSequence" to 0,
            ),
        ))
        val effect = result.getJSONObject("effect")
        check(effect.getString("kind") == "dispatch_transfer" &&
            effect.getString("purpose") == "share" &&
            effect.getString("payloadSha256") == selection.digest &&
            effect.getString("payloadJson") == selection.payload &&
            effect.getJSONArray("attachments").length() == 0)
        preview.text
    }

    private data class Selection(
        val intent: JSONObject,
        val digest: String,
        val payload: String,
        val versions: JSONArray,
    )

    private fun selection(evidence: AppServices.Evidence, source: JSONObject): Selection {
        val body = (source.optJSONObject("correction") ?: source.optJSONObject("content"))?.optString("body")
        if (body == null || evidence.excerpt.isEmpty()) throw StoreException("STALE_SHARE")
        val start = body.indexOf(evidence.excerpt)
        if (start < 0) throw StoreException("STALE_SHARE")
        val startByte = body.substring(0, start).encodeToByteArray().size
        val endByte = startByte + evidence.excerpt.encodeToByteArray().size
        val intent = json(
            "ownerId" to AppServices.OWNER,
            "purpose" to "share",
            "collections" to JSONArray(),
            "selections" to JSONArray().put(json(
                "sourceId" to evidence.sourceId,
                "version" to evidence.version,
                "includeOriginal" to false,
                "excerpt" to json("range" to json("startByte" to startByte, "endByte" to endByte), "redactions" to JSONArray()),
            )),
        )
        val result = core("source_transfer_preview", json("intent" to intent, "sources" to JSONArray().put(source)))
        check(result.getBoolean("ready") && result.getBoolean("requiresReview"))
        val payload = result.getString("payloadJson")
        val payloadObject = JSONObject(payload)
        val excerpts = payloadObject.getJSONArray("excerpts")
        val versions = payloadObject.getJSONArray("sources")
        check(payloadObject.getString("purpose") == "share" &&
            payloadObject.getJSONArray("originals").length() == 0 &&
            payloadObject.getJSONArray("collections").length() == 0 &&
            versions.length() == 1 && excerpts.length() == 1 &&
            excerpts.getJSONObject(0).getString("body") == evidence.excerpt)
        return Selection(intent, result.getString("payloadSha256"), payload, versions)
    }

    private fun <T> withCurrentSource(
        evidence: AppServices.Evidence,
        consentRevision: Long? = null,
        evaluate: (JSONObject, Long) -> T,
    ): T = store.withLocalShareSource(
        evidence.sourceId, JSONObject(evidence.access).getLong("generation"), evidence.version, consentRevision, evaluate,
    )

    private fun core(operation: String, arguments: JSONObject): JSONObject {
        val request = arguments.put("schemaVersion", 1).put("operation", operation)
        val response = JSONObject(MemoedCore.process(request.toString().encodeToByteArray()).decodeToString())
        check(response.getBoolean("ok")) { response.getJSONObject("error").getString("code") }
        return response.getJSONObject("result")
    }

    private fun json(vararg values: Pair<String, Any>) = JSONObject().apply {
        for ((key, value) in values) put(key, value)
    }

    private companion object {
        const val CLOCK_DOMAIN = "android-boot-elapsed-v1"
    }
}
