package co.twoweeks.memoed

import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.StoreException
import dev.memoed.core.ANDROID_TYPED_PLAN_TRANSPORT
import dev.memoed.core.MemoedFirebaseSdkPort
import example.memoed.MemoedAuthorityException
import example.memoed.MemoedCore
import example.memoed.MemoedExecutionContext
import example.memoed.MemoedJournal
import example.memoed.MemoedPorts
import example.memoed.MemoedRuntime
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.supervisorScope
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

internal class Questions(
    private val store: ProtectedStore,
    private val online: () -> Boolean,
    private val localText: suspend () -> TextDevice? = { null },
    private val lookupForRestore: (String, Long, List<String>) -> List<AppServices.Evidence> = { _, _, _ -> emptyList() },
    private val wrapJournal: (MemoedJournal) -> MemoedJournal = { it },
    private val completedSnapshot: suspend (RestoreRequest) -> String? = { null },
    private val routeFor: suspend (RouteRequest) -> Route? = { null },
) {
    private val activeRuns = ConcurrentHashMap.newKeySet<String>()

    data class RouteRequest(
        val scopeDigest: String,
        val runId: String,
        val deadlineMs: Long,
        val pttAudio: String?,
        /** SHA-256 of a text question's UTF-8 input; null for voice. */
        val textInputSha256: String? = null,
        /** The on-device text model was ready when this question started. */
        val deviceTextReady: Boolean = false,
        /**
         * Canonical source versions of the local originals a text question binds into its Cloud AI scope: only
         * originals verified when the question started, in the current memory window and allowed for Cloud AI.
         * A voice question binds none.
         */
        val sourceVersions: List<String> = emptyList(),
        /** A completed, selected media manifest for a separate bounded Capture analysis (never PTT). */
        val captureMedia: String? = null,
        /** A restore reads the original run; it never opens a new scope, lease or budget. */
        val restoreSpec: String? = null,
        val deviceTextModel: String? = null,
        val requireCurrentConsent: suspend () -> Unit,
    )

    data class RestoreRequest(
        val runId: String,
        val ownerId: String,
        val scopeDigest: String,
        val registrationDigest: String,
        val requireCurrentConsent: suspend () -> Unit,
    )

    // The server binds the original run deadline. The SDK effect can expire earlier with the lease.
    data class CloudAdmission(val effect: String, val runDeadlineMs: Long)

    class Host(
        val online: () -> Boolean = { false },
        val localText: suspend () -> TextDevice? = { null },
        val wrapJournal: (MemoedJournal) -> MemoedJournal = { it },
        val completedSnapshot: suspend (RestoreRequest) -> String? = { null },
        val routeFor: suspend (RouteRequest) -> Route? = { null },
    )

    class TextDevice(
        val model: String,
        val typedPlan: Boolean = false,
        val transport: suspend (effect: String, authorize: suspend () -> Unit) -> String,
    )

    class Route(
        val scope: JSONObject,
        val configuration: JSONObject,
        val host: MemoedPorts,
        val admitCloud: (suspend (CloudAdmission) -> Unit)? = null,
        val cloudAuthority: ProtectedStore.QuestionAuthority? = null,
        val registrationDigest: String? = null,
        /** Tells the authority that a saved typed answer needs no further model step. */
        val settle: (suspend () -> Unit)? = null,
        val transport: suspend (effect: String, media: (String) -> ByteArray, authorize: suspend () -> Unit) -> String,
    ) {
        constructor(scope: JSONObject, configuration: JSONObject, host: MemoedPorts,
            sdk: ((String) -> ByteArray) -> MemoedFirebaseSdkPort,
            admitCloud: suspend (CloudAdmission) -> Unit,
            cloudAuthority: ProtectedStore.QuestionAuthority) :
            this(scope, configuration, host, admitCloud, cloudAuthority, transport = { effect, media, authorize ->
                sdk(media).let { port ->
                    if (JSONObject(effect).getString("kind") == "measure_input") port.measure(effect, authorize)
                    else port.invoke(effect, authorizeDispatch = authorize)
                }
            })
    }

    data class LocalOriginal(val runId: String, val evidence: AppServices.Evidence)

    private inner class ScopedOriginal(val local: LocalOriginal, val snapshot: ProtectedStore.QuestionTextSource) {
        val version = JSONObject(snapshot.sourceVersion)
        val ref = json("originalId" to version.getString("sourceId"), "revision" to version.getLong("rowRevision"))
        val metadata = JSONObject(snapshot.record).apply { remove("content") }
    }

    private fun verifiedOriginal(original: LocalOriginal): ProtectedStore.QuestionTextSource? =
        store.questionTextSource(original.evidence.access, original.evidence.card, ::core) { request, bytes ->
            MemoedCore.processOriginal(request.encodeToByteArray(), bytes).decodeToString()
        }

    data class Result(
        val kind: String,
        val id: String,
        val status: String,
        val artifact: String?,
        val localOriginals: List<LocalOriginal> = emptyList(),
        val inputText: String? = null,
        val createdAtMs: Long = 0L,
        val durationMs: Long? = null,
        val generation: Long = 0L,
        val sourceRevisions: Map<String, Long> = emptyMap(),
        // The run's scope allowed Cloud AI, so its displayed output depends on that consent.
        val cloudAi: Boolean = false,
        /**
         * Only a hint that a later resume may recheck this withheld Cloud AI answer again: when it was rechecked the
         * device was offline while its Cloud AI consent and originals looked unchanged. It never makes the answer
         * displayable; every recheck decides that again through the full restore checks, and a hint left on a copy
         * after a later revocation or server denial only costs that recheck.
         */
        val awaitingRecheck: Boolean = false,
    )

    fun openVoiceAudio(result: Result): ByteArray? =
        if (result.kind == "ptt_goal" && result.generation > 0L) store.openQuestionAudio(result.id, result.generation)
        else null

    suspend fun text(input: String, locale: String,
        lookup: suspend (Long) -> List<AppServices.Evidence> = { emptyList() }): Result {
        require(AppServices.validNote(input) && input.encodeToByteArray().size <= 4096) { "INVALID_QUESTION" }
        return run("text_goal", locale, input, null, lookup)
    }

    suspend fun voice(audio: ByteArray, locale: String): Result {
        require(audio.size in 46..960_044 && (audio.size - 44) % 2 == 0 &&
            audio.copyOfRange(0, 44).contentEquals(recordingWavHeader(audio.size - 44))) { "INVALID_QUESTION" }
        return run("ptt_goal", locale, null, audio)
    }

    private suspend fun run(kind: String, locale: String, text: String?, audio: ByteArray?,
        lookup: (suspend (Long) -> List<AppServices.Evidence>)? = null): Result = supervisorScope {
        val id = UUID.randomUUID().toString()
        activeRuns.add(id)
        coroutineContext.job.invokeOnCompletion { activeRuns.remove(id) }
        val generation = store.generation()
        val consent = store.purposeConsent()
        val localOriginals = available { lookup?.invoke(generation).orEmpty() }.orEmpty().map { LocalOriginal(id, it) }
        val size = audio?.size ?: text!!.encodeToByteArray().size
        val hash = audio?.let(::digest) ?: digest(text!!.encodeToByteArray())
        val scopeDigest = digest("${AppServices.OWNER}:$generation:$id:$kind:$hash:$size".encodeToByteArray())
        val durationMs = audio?.let { ((it.size - 44L) + 31L) / 32L }
        val pttAudio = durationMs?.let { duration ->
            json("contextRef" to id, "clockDomain" to "android-question-samples",
                "acquisitionStartMs" to 0, "acquisitionEndMs" to duration, "frames" to JSONArray(),
                "audioSegments" to JSONArray().put(json("id" to id, "sha256" to hash, "mimeType" to "audio/wav",
                    "startMs" to 0, "endMs" to duration, "serializedBytes" to size))).toString()
        }
        // A text question learns whether its on-device model is ready before any cloud route is requested.
        val device = if (text != null) available { localText() } else null
        val createdAt = System.currentTimeMillis()
        if (audio != null) store.stageQuestionAudio(id, generation, audio, createdAt)
        var verified: List<ScopedOriginal>? = null
        suspend fun verifiedOriginals() = verified ?: localOriginals.mapNotNull { local ->
            available { verifiedOriginal(local) }?.let { ScopedOriginal(local, it) }
        }.also { verified = it }
        // Cloud AI reads only the originals verified now. A text question without one has nothing to ground,
        // so it opens no Cloud AI scope and stays on the device route or is saved for later analysis.
        val cloud = cloudAllowed(generation, consent.revision)
        val bound = if (text != null && cloud) verifiedOriginals() else emptyList()
        val request = RouteRequest(scopeDigest, id, createdAt + 45_000, pttAudio,
            textInputSha256 = hash.takeIf { text != null }, deviceTextReady = device != null,
            deviceTextModel = device?.model,
            sourceVersions = bound.map { it.snapshot.sourceVersion }) {
            currentCoroutineContext().ensureActive()
            check(cloudAllowed(generation, consent.revision)) { "QUESTION_SCOPE_DENIED" }
        }
        val cloudRoute = if (cloud && (text == null || bound.isNotEmpty())) available { routeFor(request) }?.takeIf {
            cloudAllowed(generation, consent.revision) && routeMatches(it, request, text != null)
        } else null
        val route = cloudRoute ?: device?.let { deviceRoute(it, scopeDigest, consent.revision) }
        val scoped = when {
            cloudRoute != null && text != null -> bound
            route?.configuration?.optString("transportId") == ANDROID_TYPED_PLAN_TRANSPORT -> verifiedOriginals()
            else -> null
        }
        val now = System.currentTimeMillis()
        val scope = route?.scope ?: localScope(scopeDigest, consent.revision)
        if (scoped != null) {
            scope.put("sources", JSONArray(scoped.map { it.ref }))
            scope.put("sourceVersions", JSONArray(scoped.map { it.version }))
        }
        val cloudAuthority = cloudRoute?.cloudAuthority
        val spec = json("runId" to id, "requestKey" to id, "ownerId" to (cloudAuthority?.ownerId ?: AppServices.OWNER), "kind" to kind,
            "scope" to scope, "lease" to json("generation" to (cloudAuthority?.leaseGeneration ?: generation),
                "expiresAtMs" to (cloudAuthority?.leaseExpiresAtMs ?: now + 90_000)),
            "locale" to if (locale == "ko") "ko" else "en", "nowMs" to now,
            "deadlineMs" to (cloudAuthority?.deadlineMs ?: now + 45_000),
            "stopAtMs" to now + 90_000, "inputRef" to id, "records" to JSONArray(scoped.orEmpty().map { it.metadata }))
        if (text != null) spec.put("inputText", text)
        if (pttAudio != null) spec.put("media", JSONObject(pttAudio))
        val journal = store.questionJournal(id, generation, cloudAuthority)
        val runtime = MemoedRuntime(::core, ports(journal, id, generation, scope, consent.revision, route, audio, hash, scoped.orEmpty()),
            wrapJournal(journal.adapter(audio, consent.revision.takeIf { cloudRoute != null }, cloudRoute?.registrationDigest)), this)
        runtime.start(spec.toString(), route?.configuration?.toString() ?: configuration())
        val view = try {
            runtime.run()
        } catch (failure: StoreException) {
            if (failure.code != "STALE_QUESTION_SOURCES") throw failure
            runtime.refresh()
        }
        val result = result(kind, checkNotNull(view)).also { check(it.id == id) }
        // Core may render the explanation without its model step. Settling lets the saved answer restore later;
        // a failed settle only keeps the restore closed.
        if (result.artifact != null) cloudRoute?.settle?.let { settle -> available { settle() } }
        val sourceRevisions = scoped.orEmpty().associate {
            it.local.evidence.sourceId to it.ref.getLong("revision")
        }
        val current = if (sourceRevisions.isNotEmpty() && result.artifact != null &&
            !store.questionSourcesCurrent(generation, scope.getJSONArray("sourceVersions"))) {
            result.copy(status = "invalidated", artifact = null)
        } else result
        current.copy(
            localOriginals = when {
                scoped == null -> localOriginals
                // A Cloud AI text run without an answer, or whose answer cites none of them, still lists its
                // local matches, as it did before binding them.
                cloudRoute != null && (answerSources(current.artifact)?.length() ?: 0) == 0 ->
                    localOriginals
                else -> citedOriginals(current.artifact, scoped)
            },
            inputText = text,
            createdAtMs = createdAt,
            durationMs = durationMs,
            generation = generation,
            sourceRevisions = sourceRevisions,
            cloudAi = scope.optBoolean("cloudAi"),
        ).withdrawnUnless(consent.cloudAiRevision)
    }

    /**
     * Output from a Cloud AI scope is returned only while the Cloud AI consent it was created under is
     * still current. A result that finishes after revocation takes the same invalidated state as a
     * displayed answer withdrawn by revocation; the saved question remains for revalidation.
     */
    private fun Result.withdrawnUnless(cloudAiRevision: Long?): Result {
        if (!cloudAi || artifact == null) return this
        val current = store.purposeConsent()
        if (cloudAiRevision != null && current.cloudAi && current.cloudAiRevision == cloudAiRevision) return this
        return copy(status = "invalidated", artifact = null, localOriginals = emptyList())
    }

    private fun citedOriginals(artifact: String?, scoped: List<ScopedOriginal>): List<LocalOriginal> {
        val sources = answerSources(artifact) ?: return emptyList()
        return (0 until sources.length()).mapNotNull { index ->
            val ref = sources.getJSONObject(index)
            scoped.singleOrNull { it.ref.getString("originalId") == ref.getString("originalId") &&
                it.ref.getLong("revision") == ref.getLong("revision") }?.local
        }
    }

    private fun answerSources(artifact: String?): JSONArray? =
        questionOriginalRefs(artifact)

    private fun matchesVersion(current: JSONObject, saved: JSONObject): Boolean =
        current.getString("sourceId") == saved.getString("sourceId") &&
            current.getString("contentDigest") == saved.getString("contentDigest") &&
            listOf("rowRevision", "contentRevision", "accessEpoch", "tombstoneGeneration")
                .all { current.getLong(it) == saved.getLong(it) }

    suspend fun restore(): Result? = coroutineScope {
        val generation = store.generation()
        val id = store.latestQuestion(generation) ?: return@coroutineScope null
        store.pendingQuestionAudio(id, generation)?.let { pending ->
            return@coroutineScope Result("ptt_goal", id, "deferred", null, createdAtMs = pending.createdAtMs,
                durationMs = pending.durationMs, generation = generation)
        }
        val hasWorker = id in activeRuns
        val journal = store.questionJournal(id, generation)
        val saved = JSONObject(checkNotNull(journal.load()))
        val state = saved.getJSONObject("state")
        val spec = state.getJSONObject("spec")
        val scope = spec.getJSONObject("scope")
        val local = !scope.getBoolean("cloudAi")
        // Voice and text Cloud AI answers restore only with the consent revision and registration they were saved under.
        val cloudCache = scope.getBoolean("cloudAi") &&
            (state.optString("status") in setOf("completed", "partial") ||
                state.optString("reason") == "artifact_authority_changed")
        val binding = if (cloudCache) store.questionRestoreBinding(id, generation) else null
        val consentRevision = binding?.let { saved ->
            store.purposeConsent().takeIf { it.cloudAi && it.cloudAiRevision == saved.cloudAiRevision }?.revision
        }
        suspend fun readCompletedSnapshot(): String? {
            val revision = consentRevision ?: return null
            if (!cloudAllowed(generation, revision)) return null
            val request = RestoreRequest(id, spec.getString("ownerId"), scope.getString("digest"),
                checkNotNull(binding).registrationDigest) {
                currentCoroutineContext().ensureActive()
                check(cloudAllowed(generation, revision)) { "QUESTION_SCOPE_DENIED" }
            }
            return available {
                completedSnapshot(request).also { request.requireCurrentConsent() }
            }
        }
        suspend fun restoreView(allowCloud: Boolean): String {
            val savedView = saved.getJSONObject("view")
            // The live runtime owns all execution and journal revisions until its workers finish.
            if (local && hasWorker && (savedView.getBoolean("canCancel") || savedView.getBoolean("cleanupRequired"))) {
                return savedView.toString()
            }
            val resumeLocalCleanup = local && !hasWorker
            val readOnlyAuthority = if (allowCloud) ::readCompletedSnapshot else null
            val runtime = MemoedRuntime(::core, ports(journal, id, generation, scope, -1, null, null, "",
                restoreAuthority = readOnlyAuthority, resumeLocalCleanup = resumeLocalCleanup),
                journal.adapter(consentRevision = consentRevision.takeIf { allowCloud }),
                this)
            runtime.restore(id)
            val view = checkNotNull(runtime.view())
            if (!resumeLocalCleanup) return view
            val restored = JSONObject(view)
            if (restored.getBoolean("canCancel")) return checkNotNull(runtime.cancel())
            if (!restored.getBoolean("cleanupRequired")) return view
            val cleanup = checkNotNull(runtime.run())
            val remaining = JSONObject(cleanup)
            if (remaining.getBoolean("cleanupRequired") && remaining.getBoolean("canRetryCleanup")) {
                // Core only reissues a previously claimed cleanup after its original deadline.
                runtime.send(json("type" to "retry_cleanup").toString())
                return checkNotNull(runtime.run())
            }
            return cleanup
        }
        val view = try {
            restoreView(allowCloud = consentRevision != null)
        } catch (failure: StoreException) {
            if (failure.code != "QUESTION_SCOPE_DENIED") throw failure
            restoreView(allowCloud = false)
        }
        val inputText = spec.optString("inputText").takeIf(String::isNotBlank)
        val createdAtMs = spec.optLong("nowMs", 0L)
        val durationMs = spec.optJSONObject("media")?.optLong("acquisitionEndMs")?.takeIf { it > 0L }
        val result = result(spec.getString("kind"), view)
        val versions = scope.getJSONArray("sourceVersions")
        val pinned = (0 until versions.length()).map { versions.getJSONObject(it) }
            .associateBy { it.getString("sourceId") }
        val refs = answerSources(result.artifact)
        val cited = (0 until (refs?.length() ?: 0)).map { checkNotNull(refs).getJSONObject(it).getString("originalId") }
        val scoped = if (pinned.isNotEmpty() && cited.isNotEmpty() && inputText != null) {
            val evidence = available { lookupForRestore(inputText, generation, cited.distinct()) }.orEmpty()
            evidence.mapNotNull {
                val expected = pinned[it.sourceId] ?: return@mapNotNull null
                val candidate = LocalOriginal(id, it)
                val snapshot = available { verifiedOriginal(candidate) } ?: return@mapNotNull null
                ScopedOriginal(candidate, snapshot).takeIf { original -> matchesVersion(original.version, expected) }
            }
        } else emptyList()
        val restoredOriginals = citedOriginals(result.artifact, scoped)
        val canDisplay = result.artifact == null ||
            ((!cloudCache || consentRevision?.let { cloudAllowed(generation, it) } == true) &&
                (pinned.isEmpty() ||
                    (restoredOriginals.size == cited.size && store.questionSourcesCurrent(generation, versions))))
        val restored = if (canDisplay) result else result.copy(status = "invalidated", artifact = null)
        val awaitingRecheck = restored.artifact == null && cloudCache && consentRevision != null && !online() &&
            store.generation() == generation && store.questionSourcesCurrent(generation, versions)
        restored.copy(
            awaitingRecheck = awaitingRecheck,
            localOriginals = if (canDisplay) restoredOriginals else emptyList(),
            inputText = inputText,
            createdAtMs = createdAtMs,
            durationMs = durationMs,
            generation = generation,
            sourceRevisions = pinned.mapValues { (_, version) -> version.getLong("rowRevision") },
            cloudAi = scope.getBoolean("cloudAi"),
        ).withdrawnUnless(binding?.cloudAiRevision)
    }

    private fun cloudAllowed(generation: Long, revision: Long): Boolean =
        store.generation() == generation && online() &&
            store.purposeConsent().let { it.cloudAi && it.revision == revision }

    private fun routeMatches(route: Route, request: RouteRequest, text: Boolean): Boolean {
        val authority = route.cloudAuthority ?: return false
        if (route.admitCloud == null || authority.deadlineMs != request.deadlineMs ||
            authority.scopeDigest != request.scopeDigest || authority.leaseExpiresAtMs <= System.currentTimeMillis()) return false
        val host = route.configuration.optJSONObject("host") ?: return false
        val localAllowed = route.configuration.optBoolean("localAllowed")
        val modeAllowed = when (route.configuration.optString("mode")) {
            "only_in_cloud" -> !localAllowed
            // A ready local model keeps the guarded hybrid. An unready one leaves Core only its cloud subset.
            "prefer_on_device" -> text && localAllowed && host.optBoolean("localApi") &&
                host.optBoolean("localReady") == host.optBoolean("noCloudGuardVerified")
            else -> false
        }
        return host.optString("platform") == "android" && host.optString("surface") == "firebase_android" &&
            host.optString("sdkVersion") == SDK && host.optBoolean("cloudApi") && host.optBoolean("appCheckReady") &&
            modeAllowed &&
            route.scope.optString("digest") == request.scopeDigest && route.scope.optBoolean("cloudAi") &&
            !route.scope.optBoolean("sync") && !route.scope.optBoolean("share") &&
            namesExactly(route.scope, request.sourceVersions)
    }

    /** The scope names exactly the requested originals: their references and versions, in order. */
    private fun namesExactly(scope: JSONObject, versions: List<String>): Boolean {
        val refs = scope.optJSONArray("sources") ?: return false
        if (refs.length() != versions.size || !sameSourceVersions(scope.optJSONArray("sourceVersions"), versions)) return false
        return versions.indices.all { index ->
            val version = JSONObject(versions[index])
            val ref = refs.optJSONObject(index) ?: return@all false
            ref.length() == 2 && ref.optString("originalId") == version.getString("sourceId") &&
                ref.optLong("revision", -1) == version.getLong("rowRevision")
        }
    }

    private fun deviceRoute(device: TextDevice, digest: String, revision: Long): Route? {
        if (!device.model.matches(Regex("[A-Za-z0-9._:-]{1,128}"))) return null
        val config = JSONObject(configuration()).apply {
            put("mode", "only_on_device")
            put("localAllowed", true)
            put("transportId", if (device.typedPlan) ANDROID_TYPED_PLAN_TRANSPORT else "android-question-device-text")
            getJSONObject("host").put("localApi", true).put("localReady", true).put("noCloudGuardVerified", true)
            getJSONObject("modelProfile").apply {
                put("id", "android-question-device-text")
                put("localModel", device.model)
                put("configDigest", "android-question-device-text-v1")
                put("evidenceId", "android-sdk-only-on-device")
                put("modalities", JSONArray(listOf("text")))
                put("thinkingLevel", JSONObject.NULL)
            }
            put("bounds", JSONArray().put(json("mode" to "only_on_device", "maximum" to 1, "cloudMaximum" to 0,
                "evidenceId" to "android-sdk-only-on-device", "configDigest" to "android-question-device-text-v1")))
        }
        val localHost = object : MemoedPorts {
            override suspend fun authority() = error("LOCAL_AUTHORITY_IS_STORE_BOUND")
            override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
                val command = JSONObject(effect)
                val result = json("effectId" to command.getString("id"))
                when (command.getString("kind")) {
                    "reserve_attempts" -> result.put("type", "reservation_committed")
                        .put("receiptId", "android-local-${digest(effect.encodeToByteArray())}")
                    "release_reservation", "cancel_operation" -> result.put("type", "cleanup_finished").put("success", true)
                    else -> error("UNSUPPORTED_LOCAL_QUESTION_EFFECT")
                }
                return result.toString()
            }
        }
        return Route(localScope(digest, revision), config, localHost) { effect, _, authorize ->
            check(JSONObject(effect).getJSONObject("request").getString("mode") == "only_on_device")
            device.transport(effect, authorize)
        }
    }

    private fun ports(journal: ProtectedStore.QuestionJournal, id: String, generation: Long, scope: JSONObject,
        revision: Long, route: Route?, audio: ByteArray?, hash: String,
        scoped: List<ScopedOriginal> = emptyList(),
        restoreAuthority: (suspend () -> String?)? = null,
        resumeLocalCleanup: Boolean = false): MemoedPorts = object : MemoedPorts {
        private val versions = scope.getJSONArray("sourceVersions")
        private val boundVersions = (0 until versions.length()).map { versions.getJSONObject(it).toString() }
        private val serverSequence = AtomicLong(scope.getLong("serverSequence"))
        private fun sourcesCurrent() = store.questionSourcesCurrent(generation, versions)

        private suspend fun cloudSnapshot(): JSONObject? {
            if (route == null || !scope.getBoolean("cloudAi") || !cloudAllowed(generation, revision)) return null
            // Text keeps its established fallback. Voice registration must distinguish a lost
            // authority read from a real denial, so it can replay the digest without replaying ASR.
            val value = if (audio == null) available { JSONObject(route.host.authority()) }
                else JSONObject(route.host.authority())
            if (value == null || !cloudAllowed(generation, revision) || !authorised(value)) return null
            val sequence = value.optLong("serverSequence", -1)
            if (audio == null) return value.takeIf { sequence == serverSequence.get() }
            if (sequence < serverSequence.getAndUpdate { maxOf(it, sequence) }) {
                throw MemoedAuthorityException("stale_sequence")
            }
            return value
        }

        override suspend fun authority(): String {
            restoreAuthority?.invoke()?.let { return it }
            cloudSnapshot()?.let { return it.toString() }
            return localScope(scope.getString("digest"), scope.getLong("epoch")).apply {
                remove("digest")
                remove("sources")
                put("scopeDigest", scope.getString("digest"))
                put("ownerId", AppServices.OWNER)
                put("leaseGeneration", generation)
                val current = sourcesCurrent()
                put("deleted", !current)
                if (current) put("sourceVersions", versions)
                put("observedAtMs", System.currentTimeMillis())
            }.toString()
        }

        private fun authorised(value: JSONObject): Boolean {
            val now = System.currentTimeMillis()
            val authority = route?.cloudAuthority ?: return false
            return now < authority.leaseExpiresAtMs && value.optString("ownerId") == authority.ownerId &&
                value.optLong("leaseGeneration") == authority.leaseGeneration &&
                value.optString("scopeDigest") == scope.getString("digest") && value.optBoolean("cloudAi") &&
                !value.optBoolean("deleted", true) && !value.optBoolean("sync") && !value.optBoolean("share") &&
                value.optLong("observedAtMs") in (now - 30_000)..now &&
                value.optLong("epoch") == scope.getLong("epoch") &&
                value.optLong("sourceRevision") == scope.getLong("sourceRevision") &&
                sameSourceVersions(value.optJSONArray("sourceVersions"), boundVersions)
        }

        private suspend fun authorize() {
            currentCoroutineContext().ensureActive()
            val allowed = if (scope.getBoolean("cloudAi")) {
                cloudSnapshot() != null
            } else route != null && store.generation() == generation
            check(allowed) { "QUESTION_SCOPE_DENIED" }
            currentCoroutineContext().ensureActive()
        }

        override suspend fun registerPttQuery(change: String): String {
            currentCoroutineContext().ensureActive()
            val selected = checkNotNull(route)
            val lease = checkNotNull(selected.cloudAuthority)
            val request = JSONObject(change)
            check(audio != null && request.getString("runId") == id &&
                request.getLong("leaseGeneration") == lease.leaseGeneration && request.isNull("priorQueryDigest")) {
                "FOREIGN_PTT_QUERY_REGISTRATION"
            }
            val current = cloudSnapshot() ?: throw MemoedAuthorityException("authority_denied")
            if (request.getLong("serverSequence") != current.getLong("serverSequence")) {
                throw MemoedAuthorityException("stale_sequence")
            }
            return selected.host.registerPttQuery(change)
        }

        override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
            val command = JSONObject(effect)
            val effectId = command.getString("id")
            val kind = command.getString("kind")
            fun event(type: String) = json("type" to type, "effectId" to effectId)
            return when (kind) {
                "refresh_authority" -> event("authority_refreshed").toString()
                "measure_input", "invoke_sdk" -> {
                    authorize()
                    val selected = checkNotNull(route)
                    if (scope.getBoolean("cloudAi")) {
                        val runDeadline = checkNotNull(selected.cloudAuthority).deadlineMs
                        checkNotNull(selected.admitCloud).invoke(CloudAdmission(effect, runDeadline))
                        authorize()
                    }
                    selected.transport(effect, { raw ->
                        val handle = JSONObject(raw)
                        check(audio != null && handle.getString("id") == id && handle.getString("sha256") == hash &&
                            handle.getString("mimeType") == "audio/wav") { "FOREIGN_QUESTION_INPUT" }
                        audio
                    }, {
                        authorize()
                        if (scoped.isNotEmpty()) check(sourcesCurrent()) { "QUESTION_SCOPE_DENIED" }
                    }).also { authorize() }
                }
                "reserve_attempts" -> {
                    authorize()
                    checkNotNull(route).host.execute(effect, context)
                }
                "release_reservation", "cancel_operation" -> if (resumeLocalCleanup) {
                    check(journal.matchesPending(effect)) { "FOREIGN_QUESTION_CLEANUP" }
                    event("cleanup_finished").put("success", true).toString()
                } else checkNotNull(route).host.execute(effect, context)
                "read_tool" -> {
                    authorize()
                    check(scoped.isNotEmpty() && journal.matchesPending(effect)) { "FOREIGN_QUESTION_READ" }
                    val read = command.getJSONObject("command")
                    check(read.getString("tool") in setOf("search_sources", "get_evidence", "get_related", "read_saved_source")) {
                        "UNSUPPORTED_QUESTION_READ"
                    }
                    val refs = read.getJSONArray("sources")
                    val records = (0 until refs.length()).mapNotNull { index ->
                        val ref = refs.getJSONObject(index)
                        val source = scoped.singleOrNull {
                            it.ref.getString("originalId") == ref.getString("originalId") &&
                                it.ref.getLong("revision") == ref.getLong("revision")
                        } ?: return@mapNotNull null
                        available { verifiedOriginal(source.local) }
                            ?.takeIf { it.sourceVersion == source.snapshot.sourceVersion }
                            ?.let { JSONObject(it.record) }
                    }
                    val success = records.size == refs.length() && sourcesCurrent()
                    event("host_completed").put("success", success)
                        .put("receiptId", "android-question-read-${digest(effect.encodeToByteArray())}")
                        .put("records", JSONArray(if (success) records else emptyList<JSONObject>())).toString()
                }
                "commit_artifact" -> {
                    authorize()
                    check(journal.matchesPending(effect)) { "FOREIGN_QUESTION_ARTIFACT" }
                    event("host_completed").put("success", true).put("receiptId", "android-question-${digest(effect.encodeToByteArray())}")
                        .put("records", JSONArray()).toString()
                }
                else -> error("UNSUPPORTED_QUESTION_EFFECT")
            }
        }
    }

    private fun ProtectedStore.QuestionJournal.adapter(audio: ByteArray? = null, consentRevision: Long? = null,
        registrationDigest: String? = null) = object : MemoedJournal {
        override suspend fun commit(expectedRevision: Long, result: String) =
            this@adapter.commit(expectedRevision, result, audio.takeIf { expectedRevision == 0L }, consentRevision, registrationDigest)
        override suspend fun load(runId: String) = this@adapter.load()
        override suspend fun claim(effectId: String, expectedRevision: Long) = this@adapter.claim(effectId, expectedRevision)
        override suspend fun recordOutcome(effect: String, event: String) = this@adapter.recordOutcome(effect, event, consentRevision)
        override suspend fun loadOutcome(effectId: String, kind: String) = this@adapter.loadOutcome(effectId, kind)
    }

    private fun result(kind: String, view: String): Result = JSONObject(view).let {
        Result(kind, it.getString("runId"), it.getString("status"), it.optJSONObject("artifact")?.toString())
    }

    private suspend fun <T> available(read: suspend () -> T): T? = try {
        read()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    private fun localScope(digest: String, revision: Long) = json("digest" to digest, "epoch" to revision.coerceAtLeast(1),
        "sourceRevision" to 1, "serverSequence" to 1, "sync" to false, "cloudAi" to false, "share" to false,
        "sourceVersions" to JSONArray(), "sources" to JSONArray())

    private fun configuration() = json(
        "host" to json("platform" to "android", "surface" to "firebase_android", "sdkVersion" to SDK,
            "localApi" to false, "localReady" to false, "secureContext" to true, "userActivation" to false,
            "noCloudGuardVerified" to false, "cloudApi" to false, "appCheckReady" to false),
        "mode" to "only_in_cloud", "localAllowed" to false, "transportId" to "android-questions-unconfigured",
        "modelProfile" to json("id" to "unconfigured", "cloudModel" to "gemini-3.5-flash-lite", "localModel" to JSONObject.NULL,
            "configDigest" to "android-questions-unconfigured", "evidenceId" to "android-questions-unconfigured",
            "inputTokenLimit" to 4096, "outputTokenLimit" to 1024, "modalities" to JSONArray(listOf("text", "audio")),
            "features" to JSONArray(), "thinkingLevel" to "MINIMAL", "languages" to JSONArray(listOf("en", "ko"))),
        "bounds" to JSONArray()).toString()

    private fun json(vararg values: Pair<String, Any>) = JSONObject().apply { values.forEach { (key, value) -> put(key, value) } }
    private fun digest(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
    private fun core(request: String) = MemoedCore.process(request.encodeToByteArray()).decodeToString()

    private companion object { const val SDK = "18.2.0+ondevice16.0.0-beta08" }
}

/** Focused citations plus conflicting actually read originals, so "check originals" has usable links.
 * The caller still verifies each ref against the current scoped source/version before showing it. */
internal fun questionOriginalRefs(artifact: String?): JSONArray? {
    val document = artifact?.let(::JSONObject) ?: return null
    val answer = document.optJSONObject("answer")?.optJSONArray("sources") ?: return null
    val refs = (0 until answer.length()).map { answer.getJSONObject(it) }.toMutableList()
    val reads = document.optJSONArray("readResults") ?: return answer
    val actual = buildSet {
        for (i in 0 until reads.length()) {
            val records = reads.getJSONObject(i).getJSONArray("records")
            for (j in 0 until records.length()) {
                val record = records.getJSONObject(j)
                add(record.getJSONObject("original").getString("id") to record.getLong("revision"))
            }
        }
    }
    val cards = document.optJSONObject("explainPacket")?.optJSONArray("cards") ?: return answer
    for (i in 0 until cards.length()) {
        val card = cards.getJSONObject(i)
        if (card.optString("holdReason") != "matching_records_differ" || card.isNull("evidence")) continue
        val ref = card.getJSONObject("source")
        if (ref.getString("originalId") to ref.getLong("revision") in actual) refs.add(ref)
    }
    return JSONArray(refs.distinctBy { it.getString("originalId") to it.getLong("revision") })
}

/** Whether [actual] holds exactly the source versions [expected] (canonical JSON objects), field for field and in order. */
internal fun sameSourceVersions(actual: JSONArray?, expected: List<String>): Boolean {
    if (actual == null || actual.length() != expected.size) return false
    return expected.indices.all { index ->
        val found = actual.optJSONObject(index) ?: return@all false
        val wanted = JSONObject(expected[index])
        val keys = wanted.keys().asSequence().toSet()
        found.keys().asSequence().toSet() == keys && keys.all { found.get(it).toString() == wanted.get(it).toString() }
    }
}
