package co.twoweeks.memoed

import dev.memoed.core.firebaseWireDigest
import org.json.JSONArray
import org.json.JSONObject

/** Bind the exact Core-selected Capture input to the existing server grant. */
internal object AndroidCaptureInputs {
    fun tasks(media: JSONObject): Set<String> = buildSet {
        if (media.getJSONArray("audioSegments").length() > 0) add("capture_asr")
        if (media.getJSONArray("frames").length() > 0) add("vision")
        check(isNotEmpty()) { "CAPTURE_EMPTY_INPUT" }
    }

    fun claim(runId: String, selected: String, input: JSONObject): JSONObject? {
        val task = input.getString("task")
        if (task == "memo") {
            check(input.isNull("mediaSha256") && input.isNull("media")) { "CAPTURE_FOREIGN_MEDIA" }
            return null
        }
        val media = JSONObject(selected)
        check(media.getString("contextRef") == runId && input.getString("runId") == runId) { "CAPTURE_FOREIGN_RUN" }
        val members = JSONArray()
        when (task) {
            "capture_asr" -> {
                val segment = media.getJSONArray("audioSegments").getJSONObject(input.getInt("stepIndex"))
                media.put("audioSegments", JSONArray().put(segment)).put("frames", JSONArray())
                members.put(JSONObject().put("memberId", segment.getString("id")).put("kind", "audio_chunk")
                    .put("sha256", segment.getString("sha256"))
                    .put("durationMs", segment.getLong("endMs") - segment.getLong("startMs")))
            }
            "vision" -> {
                media.put("audioSegments", JSONArray())
                val frames = media.getJSONArray("frames")
                for (index in 0 until frames.length()) {
                    val frame = frames.getJSONObject(index)
                    members.put(JSONObject().put("memberId", frame.getString("id")).put("kind", "image")
                        .put("sha256", frame.getString("sha256")))
                }
            }
            else -> error("CAPTURE_FOREIGN_TASK")
        }
        check(members.length() > 0) { "CAPTURE_EMPTY_INPUT" }
        val digest = firebaseWireDigest(media)
        // Invocation/measurement carries the actual request manifest; reservation carries its digest.
        val requested = input.optJSONObject("media")
        check(if (requested != null) firebaseWireDigest(requested) == digest
            else input.optString("mediaSha256") == digest) { "CAPTURE_FOREIGN_MEDIA" }
        return JSONObject().put("grantId", runId).put("mediaSha256", digest).put("members", members).put("manifest", media)
    }
}
