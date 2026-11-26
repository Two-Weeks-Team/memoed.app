package co.twoweeks.memoed

import dev.memoed.core.firebaseWireDigest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AndroidCaptureInputsTest {
    private fun media() = JSONObject("""{
      "contextRef":"capture-a","clockDomain":"original-pcm-samples","acquisitionStartMs":0,"acquisitionEndMs":20000,
      "audioSegments":[
        {"id":"audio-a","sha256":"${"a".repeat(64)}","mimeType":"audio/wav","startMs":0,"endMs":10000,"serializedBytes":320044},
        {"id":"audio-b","sha256":"${"b".repeat(64)}","mimeType":"audio/wav","startMs":10000,"endMs":20000,"serializedBytes":320044}],
      "frames":[{"id":"photo-a","sha256":"${"c".repeat(64)}","mimeType":"image/png",
        "acquiredStartMs":15000,"acquiredEndMs":15000,"serializedBytes":500}]}
    """)

    @Test fun onlyTheSelectedSecondChunkCanBeMeasuredOrReserved() {
        val selected = media()
        val child = media().put("frames", JSONArray()).put("audioSegments", JSONArray().put(
            JSONObject(selected.getJSONArray("audioSegments").getJSONObject(1).toString())))
        val request = JSONObject().put("runId", "capture-a").put("task", "capture_asr").put("stepIndex", 1).put("media", child)
        val claim = checkNotNull(AndroidCaptureInputs.claim("capture-a", selected.toString(), request))
        assertEquals("audio-b", claim.getJSONArray("members").getJSONObject(0).getString("memberId"))
        assertEquals(10000, claim.getJSONArray("members").getJSONObject(0).getInt("durationMs"))
        assertEquals(0, claim.getJSONObject("manifest").getJSONArray("frames").length())
        val reservation = JSONObject(request.toString()).apply { remove("media"); put("mediaSha256", firebaseWireDigest(child)) }
        assertEquals(firebaseWireDigest(claim), firebaseWireDigest(checkNotNull(
            AndroidCaptureInputs.claim("capture-a", selected.toString(), reservation))))
        child.getJSONArray("audioSegments").getJSONObject(0).put("sha256", "f".repeat(64))
        assertThrows(IllegalStateException::class.java) { AndroidCaptureInputs.claim("capture-a", selected.toString(), request) }
        reservation.put("mediaSha256", "f".repeat(64))
        assertThrows(IllegalStateException::class.java) { AndroidCaptureInputs.claim("capture-a", selected.toString(), reservation) }
    }

    @Test fun visionNeverBorrowsAudioAndMemoNeverSendsMedia() {
        val selected = media()
        val request = JSONObject().put("runId", "capture-a").put("task", "vision").put("stepIndex", 2)
            .put("media", media().put("audioSegments", JSONArray()))
        val claim = checkNotNull(AndroidCaptureInputs.claim("capture-a", selected.toString(), request))
        assertEquals(1, claim.getJSONArray("members").length())
        assertEquals("image", claim.getJSONArray("members").getJSONObject(0).getString("kind"))
        assertEquals(0, claim.getJSONObject("manifest").getJSONArray("audioSegments").length())
        request.put("media", selected)
        assertThrows(IllegalStateException::class.java) { AndroidCaptureInputs.claim("capture-a", selected.toString(), request) }
        val memo = JSONObject().put("task", "memo")
        assertNull(AndroidCaptureInputs.claim("capture-a", selected.toString(), memo))
        memo.put("media", selected)
        assertThrows(IllegalStateException::class.java) { AndroidCaptureInputs.claim("capture-a", selected.toString(), memo) }
        assertEquals(setOf("capture_asr", "vision"), AndroidCaptureInputs.tasks(selected))
    }
}
