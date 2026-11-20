package dev.memoed.coreproof

/** Synthetic values only. The API key/token strings are shaped like credentials so the
 * redaction checks are meaningful, but they are not real and authorize nothing. */
object TestFixtures {
    const val T = 1_800_000_000_000L
    const val FAKE_KEY = "SYNTHETICxKEYxNOTxREALx0123456789abcdef"
    const val FAKE_TOKEN = "synthetic.app-check.TOKEN_not_real_0123456789"
    const val FAKE_TOKEN_2 = "synthetic.app-check.TOKEN_not_real_second_9876"
    fun spec(now: Long = T): MutableMap<String, Any?> = linkedMapOf(
        "runId" to "android-proof-run-1", "ownerId" to "synthetic-owner", "kind" to "text_goal",
        "lease" to linkedMapOf("generation" to 1L, "expiresAtMs" to now + 60_000),
        "scope" to linkedMapOf("digest" to "synthetic-scope-1", "epoch" to 1L, "sourceRevision" to 1L,
            "cloudAi" to true, "sync" to false, "share" to false, "serverSequence" to 1L,
            "sourceVersions" to emptyList<Any>(), "sources" to emptyList<Any>()),
        "nowMs" to now, "deadlineMs" to now + 45_000, "stopAtMs" to now + 90_000,
        "inputRef" to "synthetic-question", "inputText" to "Find my saved beach references.",
        "records" to emptyList<Any>())
    fun configuration(sdk: String = ProofConfigParser.STABLE_CLOUD): MutableMap<String, Any?> = linkedMapOf(
        "host" to linkedMapOf("platform" to "android", "surface" to "firebase_android", "sdkVersion" to sdk,
            "localApi" to false, "localReady" to false, "secureContext" to true, "userActivation" to false,
            "noCloudGuardVerified" to false, "cloudApi" to true, "appCheckReady" to true),
        "mode" to "only_in_cloud", "localAllowed" to false, "transportId" to "android-sdk-single",
        "modelProfile" to linkedMapOf("id" to "synthetic-text-profile", "cloudModel" to "gemini-3.5-flash-lite",
            "localModel" to null, "configDigest" to "synthetic-minimal-v1", "evidenceId" to "synthetic-sdk-contract",
            "inputTokenLimit" to 4096L, "outputTokenLimit" to 1024L, "modalities" to listOf("text"),
            "features" to emptyList<Any>(), "thinkingLevel" to "MINIMAL", "languages" to listOf("ko", "en")),
        "bounds" to listOf(linkedMapOf("mode" to "only_in_cloud", "maximum" to 1L, "cloudMaximum" to 1L,
            "evidenceId" to "synthetic-single-dispatch", "configDigest" to "synthetic-minimal-v1")))
    fun config(now: Long = T, edit: (MutableMap<String, Any?>) -> Unit = {}): MutableMap<String, Any?> {
        val c = linkedMapOf<String, Any?>(
            "apiKey" to FAKE_KEY, "appId" to "1:123456789012:android:0123456789abcdef",
            "projectId" to "synthetic-proof", "projectNumber" to "123456789012",
            "appCheckTokens" to listOf(FAKE_TOKEN, FAKE_TOKEN_2), "appCheckExpiresAtMs" to now + 600_000,
            "stopAtMs" to now + 120_000,
            "fixture" to linkedMapOf("spec" to spec(now), "configuration" to configuration()),
            "sessionId" to "session-1")
        edit(c)
        return c
    }
    fun bytes(c: Map<String, Any?>) = StrictJson.write(c).toByteArray(Charsets.UTF_8)
}
