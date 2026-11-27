package co.twoweeks.memoed.store

import android.test.InstrumentationTestCase
import android.content.Context
import android.content.ContextWrapper
import android.database.sqlite.SQLiteDatabase
import example.memoed.MemoedCore
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.json.JSONObject
import org.json.JSONArray
import java.util.UUID
import javax.crypto.SecretKey
import kotlin.coroutines.Continuation
import kotlin.coroutines.EmptyCoroutineContext
import kotlin.coroutines.startCoroutine
import java.security.KeyStore as JavaKeyStore

@Suppress("DEPRECATION")
abstract class StoreFixtureTest : InstrumentationTestCase() {
    protected class CaseContext(base: Context) : ContextWrapper(base) {
        private val caseId="m101-"+UUID.randomUUID()
        val stores=mutableListOf<ProtectedStore>()
        val providers=mutableListOf<TrackingKeys>()
        private val baseline=aliases()
        private var dataset: String?=null
        fun dataset(name: String) { opaque(name);dataset=name }
        override fun getFilesDir() = File(baseContext.filesDir,caseId).let { root -> dataset?.let { File(root,it) } ?: root }.apply { mkdirs() }
        override fun getNoBackupFilesDir() = File(baseContext.noBackupFilesDir,caseId).let { root -> dataset?.let { File(root,it) } ?: root }.apply { mkdirs() }
        fun cleanup() {
            val failures=mutableListOf<String>()
            stores.forEach { try { it.close() } catch(_:Exception) { failures.add("store_close_failed") } }
            if(failures.isEmpty()) providers.forEach { provider -> provider.attempted.toList().forEach { version ->
                try { provider.deleteVersion(version);provider.cleaned.add(version) } catch(_:Exception) { failures.add("exact_key_delete_failed") }
            } }
            val unchanged=aliases()==baseline
            if(!unchanged) failures.add("owned_alias_inventory_did_not_return_to_baseline")
            var filesRemoved=false
            if(failures.isEmpty()) {
                val files=File(baseContext.filesDir,caseId);val privateFiles=File(baseContext.noBackupFilesDir,caseId)
                filesRemoved=(!files.exists()||files.deleteRecursively())&&(!privateFiles.exists()||privateFiles.deleteRecursively())&&!files.exists()&&!privateFiles.exists()
                if(!filesRemoved) failures.add("owned_fixture_files_delete_failed")
            }
            val audit=obj("caseId" to caseId,"baselineAliasCount" to baseline.size,"finalAliasCount" to aliases().size,"baselinePreserved" to unchanged,"ownedFilesRemoved" to filesRemoved,"stores" to stores.size,"providers" to JSONArray(providers.map { p -> obj("namespace" to p.namespace,"attemptedVersions" to JSONArray(p.attempted.toList()),"returnedVersions" to JSONArray(p.returned.toList()),"cleanedVersions" to JSONArray(p.cleaned.toList())) }),"failures" to JSONArray(failures))
            val auditFile=File(baseContext.noBackupFilesDir,"m101-fixture-cleanup.jsonl")
            auditFile.appendText(audit.toString()+"\n")
            check(failures.isEmpty()) { failures.joinToString(",") }
        }
        companion object {
            private fun aliases(): Set<String> = JavaKeyStore.getInstance("AndroidKeyStore").apply { load(null) }.aliases().toList().toSet()
        }
    }
    protected class TrackingKeys(val namespace: String) : StoreKeyProvider {
        private val delegate=KeyStore(namespace)
        val attempted=mutableSetOf<Int>();val returned=mutableSetOf<Int>();val cleaned=mutableSetOf<Int>()
        @Synchronized override fun key(version: Int,create: Boolean): SecretKey {
            if(create) attempted.add(version)
            val result=delegate.key(version,create);if(create) returned.add(version);return result
        }
        @Synchronized override fun deleteVersion(version: Int) { delegate.deleteVersion(version) }
    }
    protected fun fixtureStore(context: Context,ownerId: String="owner-synthetic"): ProtectedStore {
        val c=context as CaseContext
        val store=ProtectedStore(c,ownerId) { namespace -> TrackingKeys(namespace).also { c.providers.add(it) } }
        c.stores.add(store);return store
    }
    protected fun withCase(block: (Context) -> Unit) {
        val context=CaseContext(instrumentation.targetContext);var original: Throwable?=null
        try { block(context) } catch(error:Throwable) { original=error;throw error }
        finally { try { context.cleanup() } catch(cleanup:Throwable) { if(original!=null) original.addSuppressed(cleanup) else throw cleanup } }
    }
    protected fun expect(code: String,block: () -> Unit) { try { block();fail("expected $code") } catch(e: StoreException) { assertEquals(code,e.code) } }
    protected fun authority(sequence: Long=0,count: Int=0) = obj("schemaVersion" to 1,"policyVersion" to 1,"ownerId" to "owner-synthetic","confirmed" to true,"sequence" to sequence,"tombstones" to JSONArray().apply { for(i in 0 until count) put(obj("sourceId" to "deleted-$i","sourceEpoch" to 2,"rowRevision" to 2)) }).toString()
    protected fun core(request: String) = MemoedCore.process(request.toByteArray()).decodeToString()
    protected fun vectors() = JSONObject(instrumentation.context.assets.open("store-vectors.json")
        .bufferedReader().use { it.readText() })

    protected fun coreResult(operation: String, vararg fields: Pair<String, Any?>): JSONObject {
        val request = obj("schemaVersion" to 1, "operation" to operation, *fields)
        val response = JSONObject(core(request.toString()))
        assertTrue(response.toString(), response.getBoolean("ok"))
        return response.getJSONObject("result")
    }

    protected fun runSourceFixture(store: ProtectedStore, runId: String, mutation: JSONObject, original: ByteArray? = null): JSONObject {
        val source = mutation.getJSONObject("source")
        val id = source.getString("id")
        val epoch = source.getLong("sourceEpoch")
        var result = coreResult("source_begin", "spec" to obj(
            "runId" to runId, "clockDomain" to "search-fixture",
            "startedAtMs" to 10, "stopAtMs" to 1000,
            "mutation" to mutation
        ))
        fun fields(result: JSONObject): Array<Pair<String, Any?>> {
            val state = result.getJSONObject("state")
            return arrayOf("state" to state, "expectedRevision" to state.getLong("revision"),
                "nowMs" to 20, "clockDomain" to "search-fixture",
                "authority" to JSONObject(store.authority(id, epoch, 20)))
        }
        while (!result.getJSONObject("state").isNull("pending")) {
            val prepared = coreResult("source_prepare_effect", *fields(result))
            val effect = prepared.getJSONObject("effect")
            val event = JSONObject(store.execute(effect.toString(), id, store.generation(), original))
            result = coreResult("source_advance", *fields(prepared), "event" to event)
        }
        return result
    }
}

@Suppress("DEPRECATION")
class RecoveryTests : StoreFixtureTest() {
    fun testHybridTypedOutcomeChecksConsentBeforeDurableWrite() {
        for (revoked in listOf(false, true)) withCase { context ->
            val store = fixtureStore(context)
            val consent = store.setPurposeConsent("cloudAi", true)
            val run = "synthetic-hybrid-consent"
            val deadline = System.currentTimeMillis() + 45_000
            val authority = ProtectedStore.QuestionAuthority("owner-synthetic", 1, deadline, deadline, "a".repeat(64))
            val journal = store.questionJournal(run, store.generation(), authority)
            val effect = obj("kind" to "invoke_sdk", "id" to "$run:invoke")
            val spec = obj("kind" to "text_goal", "runId" to run, "ownerId" to "owner-synthetic",
                "deadlineMs" to deadline, "lease" to obj("generation" to 1, "expiresAtMs" to deadline),
                "scope" to obj("cloudAi" to true, "digest" to "a".repeat(64)))
            assertTrue(journal.commit(0, obj("state" to obj("revision" to 1, "spec" to spec,
                "pending" to effect)).toString(), consentRevision = consent.revision))
            assertTrue(journal.claim("$run:invoke", 1))
            val outcome = obj("type" to "sdk_typed_plan_returned_v2", "effectId" to "$run:invoke",
                "typedObject" to obj("type" to "plan", "steps" to JSONArray())).toString()
            if (revoked) {
                store.setPurposeConsent("cloudAi", false)
                expect("QUESTION_SCOPE_DENIED") { journal.recordOutcome(effect.toString(), outcome, consent.revision) }
                assertNull(journal.loadOutcome("$run:invoke", "invoke_sdk"))
            } else {
                journal.recordOutcome(effect.toString(), outcome, consent.revision)
                assertNotNull(journal.loadOutcome("$run:invoke", "invoke_sdk"))
            }
        }
    }

    private fun assertJson(expected: Any?,actual: Any?) {
        if(expected is JSONObject) {
            assertTrue(actual is JSONObject);actual as JSONObject
            val keys=expected.keys().asSequence().toSet();assertEquals(keys,actual.keys().asSequence().toSet())
            for(key in keys) assertJson(expected.get(key),actual.get(key))
        }else if(expected is JSONArray) {
            assertTrue(actual is JSONArray);actual as JSONArray;assertEquals(expected.length(),actual.length())
            for(i in 0 until expected.length()) assertJson(expected.get(i),actual.get(i))
        }else if(expected is Number&&actual is Number) assertEquals(expected.toLong(),actual.toLong())
        else assertEquals(expected,actual)
    }
    private fun originalCore(request: String, raw: ByteArray) = MemoedCore.processOriginal(request.toByteArray(), raw).decodeToString()
    private fun searchSpec(query: String, vararg ids: String) = obj(
        "ownerId" to "owner-synthetic", "query" to query, "sourceIds" to JSONArray(ids.toList()),
        "limit" to 8, "includeSamples" to true
    ).toString()

    private fun searchResult(store: ProtectedStore, query: String, vararg ids: String): JSONObject {
        val response = JSONObject(store.projectionIndex().search(searchSpec(query, *ids), ::core))
        assertTrue(response.toString(), response.getBoolean("ok"))
        return response.getJSONObject("result")
    }

    private fun prepareCollectionStore(store: ProtectedStore, id: String, domain: String, target: String,
        wav: ByteArray? = null, wavHandle: String = "protected-wav", images: List<JSONObject> = emptyList(),
        memberBytesLimit: Int? = AndroidContextMemberBytesLimit, persist: Boolean = true): Pair<Long, JSONObject> {
        val spec = obj("runId" to id, "ownerId" to "owner-synthetic", "clockDomain" to domain,
            "pressedAtMs" to 1000, "stopAtMs" to 10000, "scopeDigest" to "fixture-input-only",
            "permissionEpoch" to 9, "targets" to JSONArray(listOf(target)), "audioAllowed" to (wav != null),
            "imagesAllowed" to images.isNotEmpty(), "eventsAllowed" to true)
        if (memberBytesLimit != null) spec.put("memberBytesLimit", memberBytesLimit)
        fun execute(operation: String, request: JSONObject): JSONObject {
            val response = JSONObject(core(request.put("schemaVersion", 1).put("operation", "collection_$operation").put("clockDomain", domain).toString()))
            assertTrue(response.toString(), response.getBoolean("ok"))
            return response.getJSONObject("result")
        }
        val journal = store.collectionJournal(id, store.generation())
        var state = execute("begin", obj("spec" to spec))
        // Without persistence only Core runs, as for a host that bypassed the protected journal.
        if (persist) assertTrue(journal.commit(0, state.toString()))
        fun revision() = state.getJSONObject("state").getLong("revision")
        var now = 2000
        fun change(operation: String, event: JSONObject? = null) {
            val expected = revision()
            val authority = obj("ownerId" to store.ownerId, "scopeDigest" to "fixture-input-only", "permissionEpoch" to 9,
                "targets" to JSONArray(listOf(target)), "audioAllowed" to (wav != null), "imagesAllowed" to images.isNotEmpty(), "eventsAllowed" to true,
                "observedAtMs" to now, "revoked" to false)
            val request = obj("state" to state.getJSONObject("state"), "expectedRevision" to expected, "nowMs" to now, "authority" to authority)
            if (event != null) request.put("event", event)
            state = execute(operation, request)
            if (persist && revision() != expected) assertTrue(journal.commit(expected, state.toString()))
        }
        fun command(kind: String, result: (String) -> JSONObject = { effectId ->
            obj("type" to "command_completed", "effectId" to effectId, "success" to true, "receiptId" to "synthetic-$kind") }): String {
            change("prepare_effect")
            val effect = state.getJSONObject("effect")
            val effectId = effect.getString("id")
            assertEquals(kind, effect.getString("kind"))
            val receipt = result(effectId)
            if (persist) {
                assertTrue(journal.claim(effectId, revision()))
                journal.recordOutcome(effect.toString(), receipt.toString())
            }
            change("advance", receipt)
            return effectId
        }
        fun input(action: String, gesture: String, routing: String, x: Int, y: Int, at: Int) =
            change("advance", obj("type" to "input_observed", "input" to obj("eventId" to "fixture-$gesture-$action",
                "gestureId" to gesture, "action" to action, "routing" to routing, "targetId" to target,
                "x" to x, "y" to y, "coordinateSpace" to "fixture-screen-px", "timing" to obj(
                    "rawClockDomain" to domain, "rawTicks" to at.toString(), "rawUnit" to "ms", "mappingId" to "fixture-screen-map",
                    "mappedClockDomain" to domain, "verified" to true, "lowerMs" to at, "upperMs" to at))))
        change("advance", obj("type" to "tick"))
        val start = command("start_acquisition")
        for ((action, at) in listOf("down" to 2150, "up" to 2200)) {
            now = at
            change("advance", obj("type" to "input_observed", "input" to obj("eventId" to "fixture-$action",
                "gestureId" to "fixture-gesture", "action" to action, "routing" to "pass_through", "targetId" to target,
                "x" to -12, "y" to 34, "coordinateSpace" to "fixture-window-px", "timing" to obj(
                    "rawClockDomain" to domain, "rawTicks" to (at - 1).toString(), "rawUnit" to "ms", "mappingId" to "fixture-map",
                    "mappedClockDomain" to domain, "verified" to true, "lowerMs" to at - 1, "upperMs" to at - 1))))
        }
        if (wav != null) {
            now = 2330
            val timing = obj("rawClockDomain" to domain, "rawTicks" to "2075", "rawUnit" to "ms",
                "mappingId" to "fixture-wav-map", "mappedClockDomain" to domain, "verified" to true,
                "lowerMs" to 2075, "upperMs" to 2325)
            val asset = obj("assetId" to "fixture-wav", "handle" to wavHandle, "sha256" to hash(wav).uppercase(),
                "bytes" to wav.size, "mimeType" to "audio/wav", "timing" to timing)
            change("advance", obj("type" to "audio_received", "startEffectId" to start, "asset" to asset))
        }
        // Each image is a 4x3 screen region selected at base+2..base+5 and acquired over [base+10, base+12].
        // Core omits an image past memberBytesLimit and closes the gate, so later images are not requested.
        for ((index, image) in images.withIndex()) {
            if (state.getJSONObject("view").getString("phase") != "active") break
            val base = 2340 + 30 * index
            now = base
            change("advance", obj("type" to "set_region_mode", "enabled" to true))
            now = base + 2
            input("down", "region-$index", "region_selection", 21, 33, now)
            now = base + 5
            input("up", "region-$index", "region_selection", 25, 36, now)
            now = base + 15
            command("capture_frame") { effectId ->
                val timing = obj("rawClockDomain" to domain, "rawTicks" to (base + 10).toString(), "rawUnit" to "ms",
                    "mappingId" to "fixture-frame-map", "mappedClockDomain" to domain, "verified" to true,
                    "lowerMs" to base + 10, "upperMs" to base + 12)
                obj("type" to "frame_received", "effectId" to effectId, "asset" to JSONObject(image.toString()).put("timing", timing))
            }
        }
        now = 3000
        if (state.getJSONObject("view").getString("phase") == "active") change("advance", obj("type" to "release"))
        command("stop_acquisition")
        change("prepare_effect")
        val effect = state.getJSONObject("effect")
        assertEquals("store_context", effect.getString("kind"))
        return revision() to effect
    }

    fun testProtectedCollectionManifestNeedsAnExactClaim() = withCase { context ->
        val id = "protected-event-context"
        val domain = "fixture-context-clock"
        val target = "fixture-window"
        val (effect, outcome) = fixtureStore(context).use { store ->
            store.recover(authority())
            val journal = store.collectionJournal(id, store.generation())
            val (revision, effect) = prepareCollectionStore(store, id, domain, target)
            val effectId = effect.getString("id")
            val raw = effect.getString("manifestJson").encodeToByteArray()
            val handle = "context-${hash(raw)}"
            store.putOriginal(id, handle, raw)
            assertNull(store.contextOriginal(id))
            expect("UNCLAIMED_CONTEXT") { store.storeContext(effect.toString(), id, store.generation(), ::core) }
            assertTrue(journal.claim(effectId, revision))
            val fake = obj("type" to "command_completed", "effectId" to effectId, "success" to true, "receiptId" to handle)
            expect("CONTEXT_SUCCESS_NOT_ATOMIC") { journal.recordOutcome(effect.toString(), fake.toString()) }
            assertNull(journal.loadOutcome(effectId, "store_context"))
            val outcome = store.storeContext(effect.toString(), id, store.generation(), ::core)
            assertEquals(outcome, store.storeContext(effect.toString(), id, store.generation(), ::core))
            journal.recordOutcome(effect.toString(), outcome)
            assertEquals(outcome, journal.loadOutcome(effectId, "store_context"))
            assertEquals(hash(raw), JSONObject(store.contextOriginal(id)!!).getString("sha256"))
            assertTrue(store.stagedOriginal(handle)!!.contentEquals(raw))
            effect to outcome
        }
        fixtureStore(context).use { store ->
            store.recover(authority())
            val journal = store.collectionJournal(id, store.generation())
            assertEquals(outcome, journal.loadOutcome(effect.getString("id"), "store_context"))
            val original = JSONObject(store.contextOriginal(id)!!)
            val handle = original.getString("handle")
            val raw = store.stagedOriginal(handle)!!
            assertTrue(raw.contentEquals(effect.getString("manifestJson").encodeToByteArray()))
            val selection = obj("eventId" to "fixture-down", "targetId" to target, "coordinateSpace" to "fixture-window-px",
                "rawClockDomain" to domain, "clockDomain" to domain, "startMs" to 149, "endMs" to 149)
            val source = mediaSource(id, raw, "capture", "입력 이벤트", obj("kind" to "context_event", "selection" to selection))
            source.put("original", original).getJSONObject("content").put("method", "observed_input")
            runMediaSource(store, source, "ingest", raw)
            val search = JSONObject(store.searchSources(searchSpec("이벤트", id), ::core))
            val access = search.getJSONObject("originalAccess").toString()
            val card = search.getJSONObject("result").getJSONArray("cards").getJSONObject(0).toString()
            val opened = JSONObject(store.openContextEventOriginal(access, card, ::core)).getJSONObject("result")
            assertEquals("local", opened.getString("status"))
            assertFalse(opened.has("bytes"))
            val observed = opened.getJSONObject("target")
            assertEquals("context_event", observed.getString("kind"))
            assertEquals(4, observed.getInt("admissionRevision"))
            assertEquals("fixture-down", observed.getJSONObject("event").getString("eventId"))
            assertEquals(149, observed.getInt("startMs"))
            val removalEpoch = JSONObject(store.source(id)!!).getLong("sourceEpoch") + 1
            val snapshot = JSONObject(authority(1)).put("tombstones", JSONArray().put(obj("sourceId" to id, "sourceEpoch" to removalEpoch)))
            store.recover(snapshot.toString())
            assertNull(store.contextOriginal(id))
            assertNull(store.stagedOriginal(handle))
            assertEquals("denied", JSONObject(store.openContextEventOriginal(access, card, ::core)).getJSONObject("result").getString("status"))
            expect("SOURCE_REMOVED") { journal.loadOutcome(effect.getString("id"), "store_context") }
        }
    }

    private fun syntheticCollectionWav(): ByteArray = ByteBuffer.allocate(8_044).order(ByteOrder.LITTLE_ENDIAN).apply {
        put("RIFF".encodeToByteArray())
        putInt(8_036)
        put("WAVEfmt ".encodeToByteArray())
        putInt(16)
        putShort(1)
        putShort(1)
        putInt(16_000)
        putInt(32_000)
        putShort(2)
        putShort(16)
        put("data".encodeToByteArray())
        putInt(8_000)
        repeat(4_000) { putShort(if (it % 32 < 16) 10_000 else -10_000) }
    }.array()

    fun testProtectedCollectionWavNeedsExactClaimAndMember() = withCase { context ->
        val id = "protected-wav-context"
        val wav = syntheticCollectionWav()
        val (effect, outcome) = fixtureStore(context).use { store ->
            store.recover(authority())
            val generation = store.generation()
            val journal = store.collectionJournal(id, generation)
            val (revision, effect) = prepareCollectionStore(store, id, "fixture-context-clock", "fixture-window", wav)
            val effectId = effect.getString("id")
            var loads = 0
            fun publish(supplied: ByteArray?): String {
                val action: suspend () -> String = {
                    store.storeContext(effect.toString(), id, generation, ::core, {}) { handle ->
                        assertEquals("protected-wav", handle)
                        loads++
                        supplied
                    }
                }
                var result: Result<String>? = null
                action.startCoroutine(Continuation(EmptyCoroutineContext) { result = it })
                return checkNotNull(result).getOrThrow()
            }
            expect("UNCLAIMED_CONTEXT") { publish(wav) }
            assertEquals(0, loads)
            assertTrue(journal.claim(effectId, revision))
            expect("CONTEXT_MEMBER_MISSING") { publish(null) }
            expect("CONTEXT_MEMBER_MISMATCH") { publish(wav.copyOf(8_043)) }
            expect("CONTEXT_MEMBER_MISMATCH") { publish(wav.copyOf().apply { this[44] = 0 }) }
            assertNull(store.stagedOriginal("protected-wav"))
            assertNull(store.contextOriginal(id))
            assertNull(journal.loadOutcome(effectId, "store_context"))
            val member = effect.getJSONObject("manifest").getJSONArray("audio").getJSONObject(0)
            assertEquals(hash(wav).uppercase(), member.getString("sha256"))
            store.putOriginal(id, "protected-wav", wav)
            val stagedFile = File(store.root, "Media/${hash("protected-wav".encodeToByteArray())}.blob")
            val stagedBytes = stagedFile.readBytes()
            val stagedMedia = store.stored("media", "protected-wav")!!
            val corrupt = JSONObject(stagedMedia.toString())
            val flags = android.util.Base64.NO_WRAP
            val ciphertext = android.util.Base64.decode(corrupt.getString("ciphertext"), flags)
            ciphertext[0] = (ciphertext[0].toInt() xor 1).toByte()
            restoreLayer(store, corrupt.put("ciphertext", android.util.Base64.encodeToString(ciphertext, flags)))
            expect("PAYLOAD_AUTHENTICATION_FAILED") { publish(wav) }
            assertNull(store.contextOriginal(id))
            assertNull(journal.loadOutcome(effectId, "store_context"))
            restoreLayer(store, stagedMedia)
            val outcome = publish(wav)
            assertTrue(stagedFile.readBytes().contentEquals(stagedBytes))
            assertEquals(outcome, publish(null))
            assertEquals(5, loads)
            assertEquals(outcome, journal.loadOutcome(effectId, "store_context"))
            assertTrue(store.stagedOriginal("protected-wav")!!.contentEquals(wav))
            effect to outcome
        }
        fixtureStore(context).use { store ->
            store.recover(authority())
            val journal = store.collectionJournal(id, store.generation())
            val effectId = effect.getString("id")
            assertEquals(outcome, journal.loadOutcome(effectId, "store_context"))
            val descriptor = JSONObject(store.contextOriginal(id)!!)
            assertTrue(store.stagedOriginal(descriptor.getString("handle"))!!
                .contentEquals(effect.getString("manifestJson").encodeToByteArray()))
            assertTrue(store.stagedOriginal("protected-wav")!!.contentEquals(wav))
            assertTrue(File(store.root, "Media/${hash("protected-wav".encodeToByteArray())}.blob").delete())
            expect("CONTEXT_MEMBER_MISSING") { journal.loadOutcome(effectId, "store_context") }
        }
    }

    private fun screenPng(): ByteArray = android.util.Base64.decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAYAAAC09K7GAAAAHUlEQVR4nGPkEpH7L88izgDDLBz2nAwcLAiMIQAAbaoDEZjssB8AAAAASUVORK5CYII=",
        android.util.Base64.DEFAULT)

    private fun imageAsset(assetId: String, handle: String, bytes: Int, sha256: String, mimeType: String = "image/png") =
        obj("assetId" to assetId, "handle" to handle, "sha256" to sha256, "bytes" to bytes, "mimeType" to mimeType)

    private fun storeContextWith(store: ProtectedStore, effect: JSONObject, id: String, generation: Long,
        load: (String) -> ByteArray?): String {
        val action: suspend () -> String = { store.storeContext(effect.toString(), id, generation, ::core, {}) { load(it) } }
        var result: Result<String>? = null
        action.startCoroutine(Continuation(EmptyCoroutineContext) { result = it })
        return checkNotNull(result).getOrThrow()
    }

    fun testProtectedCollectionImagesNeedExactMembersWithinTheHeapBudget() = withCase { context ->
        val id = "protected-image-context"
        val wav = syntheticCollectionWav()
        val png = screenPng()
        val jpeg = photoFixture()
        val members = linkedMapOf("protected-wav" to wav, "$id-png" to png, "$id-jpeg" to jpeg)
        val (effect, outcome) = fixtureStore(context).use { store ->
            store.recover(authority())
            val generation = store.generation()
            val journal = store.collectionJournal(id, generation)
            val (revision, effect) = prepareCollectionStore(store, id, "fixture-context-clock", "fixture-window", wav, images = listOf(
                imageAsset("fixture-png", "$id-png", png.size, hash(png).uppercase()),
                imageAsset("fixture-jpeg", "$id-jpeg", jpeg.size, hash(jpeg), "image/jpeg")))
            assertEquals(2, effect.getJSONObject("manifest").getJSONArray("images").length())
            assertTrue(journal.claim(effect.getString("id"), revision))
            val loads = mutableListOf<String>()
            val tampered = png.copyOf().apply { this[40] = (this[40] + 1).toByte() }
            expect("CONTEXT_MEMBER_MISMATCH") {
                storeContextWith(store, effect, id, generation) { handle -> loads.add(handle); if (handle == "$id-png") tampered else members[handle] }
            }
            assertNull(store.contextOriginal(id))
            assertNull(store.stagedOriginal("$id-png"))
            loads.clear()
            val outcome = storeContextWith(store, effect, id, generation) { handle -> loads.add(handle); members[handle] }
            assertEquals(members.keys.toList(), loads)
            journal.recordOutcome(effect.toString(), outcome)
            assertEquals(outcome, journal.loadOutcome(effect.getString("id"), "store_context"))
            for ((handle, bytes) in members) assertTrue(handle, store.stagedOriginal(handle)!!.contentEquals(bytes))

            // A journal without memberBytesLimit is rejected at its commit. If a host bypassed the journal, a manifest
            // with one image above 8 MiB or members above 8 MiB together still fails before any claim check or load.
            val mib = 1024 * 1024
            for ((other, sizes) in listOf("image-over-limit" to listOf(8 * mib + 1), "images-over-budget" to listOf(6 * mib, 2 * mib))) {
                val (_, otherEffect) = prepareCollectionStore(store, other, "fixture-context-clock", "fixture-window", wav,
                    "$other-wav", sizes.mapIndexed { index, size -> imageAsset("fixture-large-$index", "$other-large-$index", size, "a".repeat(64)) },
                    memberBytesLimit = null, persist = false)
                assertNull(store.collectionJournal(other, generation).load(other))
                var oversized = 0
                expect("CONTEXT_MEMBER_SIZE_UNSUPPORTED") { storeContextWith(store, otherEffect, other, generation) { oversized++; null } }
                assertEquals(0, oversized)
                assertNull(store.contextOriginal(other))
            }
            effect to outcome
        }
        fixtureStore(context).use { store ->
            store.recover(authority())
            val journal = store.collectionJournal(id, store.generation())
            assertEquals(outcome, journal.loadOutcome(effect.getString("id"), "store_context"))
            assertTrue(store.stagedOriginal("$id-jpeg")!!.contentEquals(jpeg))
            // Recovery authenticates every image member before it reuses the durable success.
            assertTrue(File(store.root, "Media/${hash("$id-png".encodeToByteArray())}.blob").delete())
            expect("CONTEXT_MEMBER_MISSING") { journal.loadOutcome(effect.getString("id"), "store_context") }
        }
        println("ANDROID_CONTEXT_IMAGES api=${android.os.Build.VERSION.SDK_INT} WAV+PNG+JPEG stored exactly; image mismatch, 8 MiB per image, 8 MiB per ContextSet and missing image on recovery PASS")
    }

    fun testCoreOmitsAContextMemberPastTheAndroidLimitAndTheStoreKeepsTheRest() = withCase { context ->
        val id = "member-limit-context"
        val wav = syntheticCollectionWav()
        val png = screenPng()
        val jpeg = photoFixture()
        val members = linkedMapOf("protected-wav" to wav, "$id-png" to png, "$id-jpeg" to jpeg)
        fixtureStore(context).use { store ->
            store.recover(authority())
            val generation = store.generation()
            val journal = store.collectionJournal(id, generation)
            val (revision, effect) = prepareCollectionStore(store, id, "fixture-context-clock", "fixture-window", wav, images = listOf(
                imageAsset("fixture-png", "$id-png", png.size, hash(png)),
                imageAsset("fixture-jpeg", "$id-jpeg", jpeg.size, hash(jpeg), "image/jpeg"),
                imageAsset("fixture-large", "$id-large", 9 * 1024 * 1024, "a".repeat(64))))
            val manifest = effect.getJSONObject("manifest")
            val images = manifest.getJSONArray("images")
            assertEquals(listOf("fixture-png", "fixture-jpeg"), (0 until images.length()).map { images.getJSONObject(it).getJSONObject("asset").getString("assetId") })
            assertEquals(1, manifest.getJSONArray("audio").length())
            assertTrue(manifest.getJSONArray("events").length() >= 2)
            assertEquals("member_bytes_cap", manifest.getString("endReason"))
            val omissions = manifest.getJSONArray("omissions")
            assertTrue(omissions.toString(), (0 until omissions.length()).any {
                omissions.getJSONObject(it).getString("inputId") == "fixture-large" &&
                    omissions.getJSONObject(it).getString("reason") == "member_storage_exceeded" })

            assertTrue(journal.claim(effect.getString("id"), revision))
            val loads = mutableListOf<String>()
            val outcome = storeContextWith(store, effect, id, generation) { handle -> loads.add(handle); members[handle] }
            assertEquals(members.keys.toList(), loads)
            journal.recordOutcome(effect.toString(), outcome)
            assertEquals(outcome, journal.loadOutcome(effect.getString("id"), "store_context"))
            for ((handle, bytes) in members) assertTrue(handle, store.stagedOriginal(handle)!!.contentEquals(bytes))
            assertNull(store.stagedOriginal("$id-large"))
            assertTrue(store.stagedOriginal(JSONObject(store.contextOriginal(id)!!).getString("handle"))!!
                .contentEquals(effect.getString("manifestJson").encodeToByteArray()))
        }
        println("ANDROID_CONTEXT_MEMBER_LIMIT api=${android.os.Build.VERSION.SDK_INT} Core omitted a 9 MiB image past memberBytesLimit; events, WAV, PNG and JPEG stored PASS")
    }

    fun testCollectionJournalCommitNeedsTheAndroidMemberLimit() = withCase { context ->
        fixtureStore(context).use { store ->
            store.recover(authority())
            val spec = obj("ownerId" to "owner-synthetic", "clockDomain" to "fixture-context-clock", "pressedAtMs" to 1000,
                "stopAtMs" to 10000, "scopeDigest" to "fixture-input-only", "permissionEpoch" to 9,
                "targets" to JSONArray(listOf("fixture-window")), "audioAllowed" to true, "imagesAllowed" to true, "eventsAllowed" to true)
            fun begin(id: String, limit: Long?): String {
                val request = obj("schemaVersion" to 1, "operation" to "collection_begin", "clockDomain" to "fixture-context-clock",
                    "spec" to JSONObject(spec.toString()).put("runId", id).apply { if (limit != null) put("memberBytesLimit", limit) })
                val response = JSONObject(core(request.toString()))
                assertTrue(response.toString(), response.getBoolean("ok"))
                return response.getJSONObject("result").toString()
            }
            // Core accepts each spec; the Store commits a Collection only with the Android limit or a smaller one.
            for ((id, limit) in listOf("limit-missing" to null, "limit-larger" to AndroidContextMemberBytesLimit + 1L)) {
                val journal = store.collectionJournal(id, store.generation())
                expect("CONTEXT_MEMBER_LIMIT_REQUIRED") { journal.commit(0, begin(id, limit)) }
                assertNull(journal.load(id))
            }
            for ((id, limit) in listOf("limit-exact" to AndroidContextMemberBytesLimit.toLong(), "limit-smaller" to 1024L)) {
                val journal = store.collectionJournal(id, store.generation())
                assertTrue(journal.commit(0, begin(id, limit)))
                assertNotNull(journal.load(id))
            }
        }
    }

    private fun publishWavContext(store: ProtectedStore, id: String, wav: ByteArray): Pair<JSONObject, ByteArray> {
        val generation = store.generation()
        val journal = store.collectionJournal(id, generation)
        val (revision, effect) = prepareCollectionStore(store, id, "fixture-context-clock", "fixture-window", wav, "$id-wav")
        assertTrue(journal.claim(effect.getString("id"), revision))
        val action: suspend () -> String = { store.storeContext(effect.toString(), id, generation, ::core, {}) { wav } }
        var result: Result<String>? = null
        action.startCoroutine(Continuation(EmptyCoroutineContext) { result = it })
        journal.recordOutcome(effect.toString(), checkNotNull(result).getOrThrow())
        val manifest = effect.getJSONObject("manifest")
        val timing = manifest.getJSONArray("audio").getJSONObject(0).getJSONObject("timing")
        val active = manifest.getLong("activeAtMs")
        val interval = obj("startMs" to timing.getLong("lowerMs") - active, "endMs" to timing.getLong("upperMs") - active)
        return interval to effect.getString("manifestJson").encodeToByteArray()
    }

    private fun wavSource(store: ProtectedStore, id: String, raw: ByteArray, start: Long, end: Long): JSONObject {
        val source = mediaSource(id, raw, "capture", "숙소 주차에 관한 합성 발언", obj("kind" to "audio", "startMs" to start, "endMs" to end))
        source.put("original", JSONObject(store.contextOriginal(id)!!)).getJSONObject("content").put("method", "asr")
        return source
    }


    private fun findWav(store: ProtectedStore, id: String): Pair<String, String> {
        val search = JSONObject(store.searchSources(searchSpec("주차", id), ::core))
        return search.getJSONObject("originalAccess").toString() to search.getJSONObject("result").getJSONArray("cards").getJSONObject(0).toString()
    }

    private fun assertWavUnavailable(opened: ContextWavResolution, status: String) {
        val result = JSONObject(opened.response).getJSONObject("result")
        assertEquals(opened.response, status, result.getString("status"))
        assertFalse(result.has("target")); assertNull(opened.original)
    }

    fun testProtectedContextWavOpensOnlyTheExactAcquiredInterval() = withCase { context ->
        val wav = syntheticCollectionWav()
        fixtureStore(context).use { store ->
            store.recover(authority())
            val (interval, raw) = publishWavContext(store, "context-wav-exact", wav)
            val start = interval.getLong("startMs"); val end = interval.getLong("endMs")
            assertEquals(250L, end - start)
            runMediaSource(store, wavSource(store, "context-wav-exact", raw, start, end), "ingest", raw)
            val (access, card) = findWav(store, "context-wav-exact")
            val opened = store.openContextWavOriginal(access, card, ::core, ::originalCore)
            assertTrue(opened.response, JSONObject(opened.response).optBoolean("ok"))
            val target = JSONObject(opened.response).getJSONObject("result").getJSONObject("target")
            assertEquals("context_audio", target.getString("kind"))
            assertEquals("fixture-context-clock", target.getString("clockDomain"))
            assertEquals(start, target.getLong("startMs")); assertEquals(end, target.getLong("endMs"))
            assertTrue(opened.original!!.contentEquals(wav))

            for ((suffix, range) in listOf("gap" to (end to end + 250), "partial" to (start + 1 to end), "short" to (start to end - 1))) {
                val other = "context-wav-$suffix"
                val (_, otherRaw) = publishWavContext(store, other, wav)
                runMediaSource(store, wavSource(store, other, otherRaw, range.first, range.second), "ingest", otherRaw)
                val selection = findWav(store, other)
                assertWavUnavailable(store.openContextWavOriginal(selection.first, selection.second, ::core, ::originalCore), "unverified_anchor")
            }

            // Ordinary staging of the same manifest and WAV does not acquire ContextSet provenance.
            val ordinary = "ordinary-context-import"
            val imported = JSONObject(raw.decodeToString()).put("contextId", ordinary)
            imported.getJSONArray("audio").getJSONObject(0).put("handle", "ordinary-import-wav")
            val importedRaw = imported.toString().encodeToByteArray()
            store.putOriginal(ordinary, "ordinary-import-wav", wav)
            val plain = mediaSource(ordinary, importedRaw, "capture", "숙소 주차에 관한 합성 발언", obj("kind" to "audio", "startMs" to start, "endMs" to end))
            plain.getJSONObject("content").put("method", "asr")
            runMediaSource(store, plain, "ingest", importedRaw)
            assertNull(store.contextOriginal(ordinary))
            val plainSelection = findWav(store, ordinary)
            assertWavUnavailable(store.openContextWavOriginal(plainSelection.first, plainSelection.second, ::core, ::originalCore), "unverified_anchor")

            // The Store accepts the WAV only when audio_gate counts exactly 16 samples per millisecond of the interval.
            for (gate in listOf("""{"schemaVersion":1,"ok":true,"result":{"sampleCount":3999}}""",
                    """{"schemaVersion":1,"ok":false,"error":{"code":"invalid_audio"}}""")) {
                var inspected: ByteArray? = null
                val rejected = store.openContextWavOriginal(access, card, ::core) { request, bytes ->
                    if (JSONObject(request).getString("operation") == "audio_gate") { inspected = bytes; gate } else originalCore(request, bytes)
                }
                assertWavUnavailable(rejected, "unverified_anchor")
                assertTrue(inspected!!.all { it == 0.toByte() })
            }
            assertWavUnavailable(store.openContextWavOriginal(JSONObject(access).put("generation", store.generation() + 1).toString(), card, ::core, ::originalCore), "stale")
            assertWavUnavailable(store.openContextWavOriginal(JSONObject(access).put("ownerId", "foreign-owner").toString(), card, ::core, ::originalCore), "denied")

            var released: ByteArray? = null
            val raced = fixtureStore(context).use { writer ->
                writer.recover(authority())
                store.openContextWavOriginal(access, card, ::core) { request, bytes ->
                    val response = originalCore(request, bytes)
                    if (JSONObject(request).getString("operation") == "audio_gate") {
                        released = bytes
                        runMediaSource(writer, JSONObject(writer.source("context-wav-exact")!!), "correct_text", body = "정정한 합성 주차 발언")
                    }
                    response
                }
            }
            assertWavUnavailable(raced, "stale")
            assertTrue(released!!.all { it == 0.toByte() })
            val corrected = findWav(store, "context-wav-exact")
            assertEquals("user_correction", JSONObject(corrected.second).getString("matchOrigin"))
            assertTrue(store.openContextWavOriginal(corrected.first, corrected.second, ::core, ::originalCore).original!!.contentEquals(wav))
            runMediaSource(store, JSONObject(store.source("context-wav-exact")!!), "delete")
            assertWavUnavailable(store.openContextWavOriginal(corrected.first, corrected.second, ::core, ::originalCore), "denied")
            println("ANDROID_CONTEXT_WAV_OPEN api=${android.os.Build.VERSION.SDK_INT} exact [$start,$end) 4000 samples; Core-rejected gap/partial/short intervals, ordinary staging, sample-count mismatch, stale, denied, peer correction and delete PASS")
        }
    }

    private fun publishPngContext(store: ProtectedStore, id: String, png: ByteArray): Pair<JSONObject, ByteArray> {
        val generation = store.generation()
        val (revision, effect) = prepareCollectionStore(store, id, "fixture-context-clock", "fixture-window",
            images = listOf(imageAsset("fixture-frame", "$id-png", png.size, hash(png).uppercase())))
        val journal = store.collectionJournal(id, generation)
        assertTrue(journal.claim(effect.getString("id"), revision))
        journal.recordOutcome(effect.toString(), storeContextWith(store, effect, id, generation) { png })
        val manifest = effect.getJSONObject("manifest")
        val timing = manifest.getJSONArray("images").getJSONObject(0).getJSONObject("asset").getJSONObject("timing")
        val active = manifest.getLong("activeAtMs")
        val interval = obj("startMs" to timing.getLong("lowerMs") - active, "endMs" to timing.getLong("upperMs") - active)
        return interval to effect.getString("manifestJson").encodeToByteArray()
    }

    private fun pngSource(store: ProtectedStore, id: String, raw: ByteArray, atMs: Long, frameSha256: String): JSONObject =
        mediaSource(id, raw, "capture", "합성 화면 영역에 있는 기록", obj("kind" to "frame", "atMs" to atMs, "frameSha256" to frameSha256))
            .put("original", JSONObject(store.contextOriginal(id)!!))

    private fun findPng(store: ProtectedStore, id: String): Pair<String, String> {
        val search = JSONObject(store.searchSources(searchSpec("화면", id), ::core))
        assertEquals(search.toString(), "matches", search.getJSONObject("result").getString("status"))
        return search.getJSONObject("originalAccess").toString() to search.getJSONObject("result").getJSONArray("cards").getJSONObject(0).toString()
    }

    private fun assertPngUnavailable(opened: ContextPngResolution, status: String, label: String = "") {
        val result = JSONObject(opened.response).getJSONObject("result")
        assertEquals(label + opened.response, status, result.getString("status"))
        assertFalse(result.has("target")); assertNull(opened.original)
    }

    /** The 4x3 fixture with another IHDR width and a recomputed IHDR CRC. */
    private fun ihdrWidthPng(png: ByteArray, width: Int): ByteArray = png.copyOf().also { bytes ->
        ByteBuffer.wrap(bytes).putInt(16, width)
        val crc = java.util.zip.CRC32().apply { update(bytes, 12, 17) }
        ByteBuffer.wrap(bytes).putInt(29, crc.value.toInt())
    }

    /** Width 8193 exceeds only the edge bound. */
    private fun oversizedEdgePng(png: ByteArray): ByteArray = ihdrWidthPng(png, 8193)

    private fun pngChunk(type: String, data: ByteArray): ByteArray {
        val chunk = ByteBuffer.allocate(12 + data.size).putInt(data.size).put(type.encodeToByteArray()).put(data)
        val crc = java.util.zip.CRC32().apply { update(chunk.array(), 4, 4 + data.size) }
        return chunk.putInt(crc.value.toInt()).array()
    }

    fun testContextPngNeedsTheWholeIhdrRasterInOneIdatRun() = withCase { _ ->
        val png = screenPng()
        val signature = png.copyOf(8)
        val ihdr = png.copyOfRange(8, 33)
        assertEquals("IDAT", png.copyOfRange(37, 41).decodeToString())
        val data = png.copyOfRange(41, 41 + ByteBuffer.wrap(png).getInt(33))
        val iend = png.copyOfRange(png.size - 12, png.size)
        assertTrue(iend.copyOfRange(4, 8).decodeToString() == "IEND" && png.size == 41 + data.size + 4 + 12)
        val selection = obj("kind" to "context_screen")
        val first = pngChunk("IDAT", data.copyOf(10))
        val rest = pngChunk("IDAT", data.copyOfRange(10, data.size))
        // The fixture and the same zlib stream split across consecutive IDAT chunks hold the whole 4x3 raster.
        for (accepted in listOf(png, signature + ihdr + first + rest + iend))
            assertEquals("4x3", contextPngTarget(accepted, selection)?.getJSONObject("pixelRange")?.let { "${it.getInt("width")}x${it.getInt("height")}" })
        val rejected = linkedMapOf(
            // BitmapFactory fills the rows the IDAT stream does not contain.
            "ihdr-8x3" to ihdrWidthPng(png, 8),
            "data-after-iend" to png + pngChunk("meMo", ByteArray(4)),
            "missing-idat" to signature + ihdr + iend,
            "non-consecutive-idat" to signature + ihdr + first + pngChunk("meMo", ByteArray(4)) + rest + iend)
        assertEquals(emptyList<String>(), rejected.filter { (_, bytes) -> contextPngTarget(bytes, selection) != null }.keys.toList())
    }

    fun testProtectedContextPngOpensOnlyTheExactAcquiredScreen() = withCase { context ->
        val png = screenPng()
        fixtureStore(context).use { store ->
            store.recover(authority())
            val id = "context-png-exact"
            val (interval, raw) = publishPngContext(store, id, png)
            val start = interval.getLong("startMs")
            assertEquals(2L, interval.getLong("endMs") - start)
            runMediaSource(store, pngSource(store, id, raw, start, hash(png)), "ingest", raw)
            val (access, card) = findPng(store, id)
            val opened = store.openContextPngOriginal(access, card, ::core, ::originalCore)
            assertTrue(opened.response, JSONObject(opened.response).optBoolean("ok"))
            assertJson(obj("kind" to "context_screen", "assetId" to "fixture-frame", "targetId" to "fixture-window",
                "clockDomain" to "fixture-context-clock", "acquiredStartMs" to start, "acquiredEndMs" to start + 2,
                "selection" to obj("x" to 21, "y" to 33, "width" to 4, "height" to 3, "coordinateSpace" to "fixture-screen-px"),
                "pixelRange" to obj("x" to 0, "y" to 0, "width" to 4, "height" to 3)),
                JSONObject(opened.response).getJSONObject("result").getJSONObject("target"))
            assertTrue(opened.original!!.contentEquals(png))

            // Core rejects an interior time or another frame digest; the Store rejects incomplete or oversized PNGs.
            val cases = listOf(Triple("interior", png, 1L), Triple("hash", png, 0L), Triple("truncated", png.copyOf(45), 0L),
                Triple("missing-end", png.copyOf(png.size - 12), 0L), Triple("oversized-edge", oversizedEdgePng(png), 0L))
            for ((suffix, bytes, shift) in cases) {
                val other = "context-png-$suffix"
                val (otherInterval, otherRaw) = publishPngContext(store, other, bytes)
                val frame = if (suffix == "hash") "f".repeat(64) else hash(bytes)
                runMediaSource(store, pngSource(store, other, otherRaw, otherInterval.getLong("startMs") + shift, frame), "ingest", otherRaw)
                val selection = findPng(store, other)
                var inspected: ByteArray? = null
                val rejected = store.openContextPngOriginal(selection.first, selection.second, ::core, ::originalCore) { member, target ->
                    inspected = member
                    contextPngTarget(member, target)
                }
                assertPngUnavailable(rejected, "unverified_anchor", "$suffix: ")
                // Core selects no member for an interior time or another digest; the Store zeroes each rejected PNG.
                if (suffix == "interior" || suffix == "hash") assertNull(suffix, inspected)
                else assertTrue(suffix, inspected!!.all { it == 0.toByte() })
            }
            assertPngUnavailable(store.openContextPngOriginal(JSONObject(access).put("generation", store.generation() + 1).toString(), card, ::core, ::originalCore), "stale")
            assertPngUnavailable(store.openContextPngOriginal(JSONObject(access).put("ownerId", "foreign-owner").toString(), card, ::core, ::originalCore), "denied")

            // Ordinary staging of the same manifest and PNG does not acquire ContextSet provenance.
            val ordinary = "ordinary-screen-import"
            val imported = JSONObject(raw.decodeToString()).put("contextId", ordinary)
            imported.getJSONArray("images").getJSONObject(0).getJSONObject("asset").put("handle", "ordinary-import-png")
            val importedRaw = imported.toString().encodeToByteArray()
            store.putOriginal(ordinary, "ordinary-import-png", png)
            runMediaSource(store, mediaSource(ordinary, importedRaw, "capture", "합성 화면 영역에 있는 기록",
                obj("kind" to "frame", "atMs" to start, "frameSha256" to hash(png))), "ingest", importedRaw)
            assertNull(store.contextOriginal(ordinary))
            val plain = findPng(store, ordinary)
            assertPngUnavailable(store.openContextPngOriginal(plain.first, plain.second, ::core, ::originalCore) { _, _ ->
                fail("ordinary PNG reached original validation"); null }, "unverified_anchor")

            // A member re-staged while the PNG is validated keeps the Source current but changes its Media identity.
            var restaged: ByteArray? = null
            val replaced = fixtureStore(context).use { writer ->
                writer.recover(authority())
                store.openContextPngOriginal(access, card, ::core, ::originalCore) { member, target ->
                    restaged = member
                    SQLiteDatabase.openDatabase(File(store.root, "main.sqlite").path, null, SQLiteDatabase.OPEN_READWRITE).use {
                        it.delete("records", "kind='media' AND id=?", arrayOf("$id-png"))
                    }
                    writer.putOriginal(id, "$id-png", png)
                    contextPngTarget(member, target)
                }
            }
            assertPngUnavailable(replaced, "stale")
            assertTrue(restaged!!.all { it == 0.toByte() })
            assertTrue(store.openContextPngOriginal(access, card, ::core, ::originalCore).original!!.contentEquals(png))

            var released: ByteArray? = null
            val raced = fixtureStore(context).use { writer ->
                writer.recover(authority())
                store.openContextPngOriginal(access, card, ::core, ::originalCore) { member, target ->
                    val decoded = contextPngTarget(member, target)
                    assertNotNull(decoded)
                    released = member
                    runMediaSource(writer, JSONObject(writer.source(id)!!), "correct_text", body = "정정한 합성 화면 기록")
                    decoded
                }
            }
            assertPngUnavailable(raced, "stale")
            assertTrue(released!!.all { it == 0.toByte() })
            val corrected = findPng(store, id)
            assertEquals("user_correction", JSONObject(corrected.second).getString("matchOrigin"))
            assertTrue(store.openContextPngOriginal(corrected.first, corrected.second, ::core, ::originalCore).original!!.contentEquals(png))
            runMediaSource(store, JSONObject(store.source(id)!!), "delete")
            assertPngUnavailable(store.openContextPngOriginal(corrected.first, corrected.second, ::core, ::originalCore), "denied")
            println("ANDROID_CONTEXT_PNG_OPEN api=${android.os.Build.VERSION.SDK_INT} exact 4x3 screen at $start; interior time, frame digest, truncated, missing IEND, oversized edge, stale, denied, ordinary staging, re-staged member, peer correction and delete PASS")
        }
    }

    private fun photoFixture(): ByteArray = android.util.Base64.decode("""
        /9j/4AAQSkZJRgABAQAAAQABAAD/4QAiRXhpZgAATU0AKgAAAAgAAQESAAMAAAABAAYAAAAAAAD/2wBDAAIBAQEBAQIBAQECAgIC
        AgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoK
        CgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAIABADASIAAhEBAxEB/8QAHwAAAQUBAQEB
        AQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAk
        M2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKj
        pKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAA
        AAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl
        8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmq
        srO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD80f8Ahqr/AKkP/wAqn/2q
        j/hqr/qQ/wDyqf8A2qiiv9Uv+JJfoxf9CD/y6xv/AM0n6B/xN99In/od/wDlthP/AJnP/9k=
    """.trimIndent(), android.util.Base64.DEFAULT)

    private fun photoSource(id: String, raw: ByteArray, rect: JSONObject): JSONObject =
        mediaSource(id, raw, "photo", "합성 사진 영역", obj("kind" to "photo_region", "rect" to rect))

    private fun mediaSource(id: String, raw: ByteArray, kind: String, body: String, anchor: JSONObject): JSONObject {
        val original = obj("sha256" to hash(raw), "bytes" to raw.size, "availability" to "local", "handle" to "$id-original")
        val source = JSONObject(vectors().getJSONObject("source").toString())
        val content = source.getJSONObject("content").put("purpose", "own_record").put("method", "ocr")
            .put("methodVersion", "fixture-$kind-v1").put("body", body).put("originalSha256", hash(raw))
            .put("anchor", anchor)
        return source.put("id", id).put("kind", kind).put("origin", "own_capture").put("original", original).put("content", content)
    }

    private fun runMediaSource(store: ProtectedStore, source: JSONObject, operation: String, raw: ByteArray? = null, body: String? = null) {
        fun command(name: String, request: JSONObject): JSONObject {
            val response = JSONObject(core(request.put("schemaVersion", 1).put("operation", name).toString()))
            assertTrue(response.toString(), response.getBoolean("ok"))
            return response.getJSONObject("result")
        }
        val id = source.getString("id")
        val clock = "store-fixture-clock"
        val mutation = obj("type" to operation, "source" to source)
        if (operation != "ingest") mutation.put("recordedAtMs", 1794691005000L)
        if (body != null) mutation.put("body", body)
        var result = command("source_begin", obj("spec" to obj("runId" to "$operation-$id", "clockDomain" to clock,
            "startedAtMs" to 10, "stopAtMs" to 1000, "mutation" to mutation)))
        fun fields(state: JSONObject) = obj("state" to state, "expectedRevision" to state.getLong("revision"),
            "nowMs" to 20, "clockDomain" to clock, "authority" to JSONObject(store.authority(id, source.getLong("sourceEpoch"), 20)))
        while (!result.getJSONObject("state").isNull("pending")) {
            val prepared = command("source_prepare_effect", fields(result.getJSONObject("state")))
            val effect = prepared.getJSONObject("effect")
            val event = JSONObject(store.execute(effect.toString(), id, store.generation(), raw))
            result = command("source_advance", fields(prepared.getJSONObject("state")).put("event", event))
        }
        assertTrue(result.toString(), result.getJSONObject("view").getBoolean(if (operation in listOf("delete", "revoke")) "purged" else "indexed"))
    }

    fun testProtectedVideoOriginalAfterReopen() = withCase { context ->
        fun fixture(name: String) = instrumentation.context.assets.open(name).use { it.readBytes() }
        val raw = fixture("apple-video-pts.mp4")
        val cfr = fixture("android-video-h264-2997.mp4")
        val id = "android-video-exact"
        val deletedId = "android-video-delete"
        assertEquals("bf86815a536d8e3a29b7ce4db53f71e3f9b6acb578d8c0939338d8205b208a9c", hash(raw))
        assertEquals("ec286ac01ddc9e4a29a8418966def91507b422d76e02f0b4a662ae0ff318b779", hash(cfr))
        fixtureStore(context).use { store ->
            store.recover(authority())
            fun video(sourceId: String, bytes: ByteArray, atMs: Int) {
                val source = mediaSource(sourceId, bytes, "video", "합성 영상 표시", obj("kind" to "video_presentation", "atMs" to atMs))
                runMediaSource(store, source, "ingest", bytes)
            }
            video(id, raw, 1001)
            video(deletedId, raw, 1001)
            for (pts in listOf(0, 1000, 1002, 2002, 3003, 3004)) video("android-video-$pts", raw, pts)
            for (pts in listOf(1000, 1001, 1002, 1102)) video("android-video-cfr-$pts", cfr, pts)
            video("android-video-truncated", raw.copyOf(40), 1001)
            val reference = raw.toString(Charsets.ISO_8859_1).indexOf("url ")
            assertTrue(reference >= 0 && raw[reference + 7] == 1.toByte())
            video("android-video-external", raw.copyOf().apply { this[reference + 7] = 0 }, 1001)
        }
        val removed = fixtureStore(context).use { store ->
            store.recover(authority())
            fun find(sourceId: String, query: String = "영상"): Pair<JSONObject, JSONObject> {
                val spec = searchSpec(query, sourceId)
                val search = JSONObject(store.searchSources(spec, ::core))
                assertTrue(search.toString(), search.getBoolean("ok"))
                val cards = search.getJSONObject("result").getJSONArray("cards")
                assertEquals(1, cards.length())
                return search.getJSONObject("originalAccess") to cards.getJSONObject(0)
            }
            fun open(access: JSONObject, card: JSONObject) = store.openVideoOriginal(access.toString(), card.toString(), ::core)
            fun open(hit: Pair<JSONObject, JSONObject>) = open(hit.first, hit.second)
            val (access, card) = find(id)
            assertEquals(id, card.getString("sourceId"))
            assertEquals(hash(raw), card.getString("originalSha256"))
            assertEquals(1001, card.getJSONObject("originalAnchor").getInt("atMs"))
            assertTrue(store.original(id).contentEquals(raw))
            val request = obj("schemaVersion" to 1, "operation" to "source_original_resolve", "ownerId" to store.ownerId,
                "expectedGeneration" to access.getLong("generation"), "currentGeneration" to store.generation(),
                "source" to JSONObject(store.source(id)!!), "card" to card)
            val preflight = JSONObject(core(request.toString())).getJSONObject("result")
            assertEquals("video_original_required", preflight.getString("status"))
            assertEquals(1001, preflight.getInt("atMs"))
            assertVideoTarget(open(access, card), raw, 1001, 3003.0)
            for (pts in listOf(0, 2002)) assertVideoTarget(open(find("android-video-$pts")), raw, pts, 3003.0)
            assertVideoTarget(open(find("android-video-cfr-1001")), cfr, 1001, 1101.1)
            for (name in listOf("1000", "1002", "3003", "3004", "cfr-1000", "cfr-1002", "cfr-1102", "truncated", "external"))
                assertVideoUnavailable(open(find("android-video-$name")), "unverified_anchor")

            assertVideoUnavailable(open(JSONObject(access.toString()).put("ownerId", "foreign-owner"), card), "denied")
            assertVideoUnavailable(open(JSONObject(access.toString()).put("generation", store.generation() + 1), card), "stale")
            val mismatched = JSONObject(card.toString()).apply { getJSONObject("originalAnchor").put("atMs", 2002) }
            val wrong = open(access, mismatched)
            assertNull(wrong.original)
            assertEquals("original_mismatch", JSONObject(wrong.response).getJSONObject("error").getString("code"))

            fixtureStore(context).use { writer ->
                writer.recover(authority())
                val peer = Executors.newSingleThreadExecutor()
                try {
                    fun race(hit: Pair<JSONObject, JSONObject>, operation: String, status: String) {
                        val sourceId = hit.second.getString("sourceId")
                        var discarded: ByteArray? = null
                        val result = store.openVideoOriginal(hit.first.toString(), hit.second.toString(), ::core) { bytes, anchor ->
                            val target = requireNotNull(videoTarget(bytes, anchor))
                            discarded = bytes
                            peer.submit {
                                runMediaSource(writer, JSONObject(writer.source(sourceId)!!), operation,
                                    body = if (operation == "correct_text") "정정한 합성 영상" else null)
                            }.get(12, TimeUnit.SECONDS)
                            target
                        }
                        assertVideoUnavailable(result, status)
                        assertTrue(discarded!!.all { it == 0.toByte() })
                    }
                    race(access to card, "correct_text", "stale")
                    val current = find(id, "정정한")
                    assertEquals("user_correction", current.second.getString("matchOrigin"))
                    assertVideoTarget(open(current), raw, 1001, 3003.0)
                    val toDelete = find(deletedId)
                    race(toDelete, "delete", "denied")
                    race(current, "revoke", "denied")
                    assertVideoUnavailable(open(toDelete), "denied")
                    assertVideoUnavailable(open(current), "denied")
                    listOf(current, toDelete)
                } finally { peer.shutdownNow() }
            }
        }
        fixtureStore(context).use { store ->
            store.recover(authority())
            for ((ticket, card) in removed)
                assertVideoUnavailable(store.openVideoOriginal(ticket.toString(), card.toString(), ::core), "denied")
            assertNull(store.stagedOriginal("$id-original"))
            assertNull(store.stagedOriginal("$deletedId-original"))
        }
        val canary = raw.toString(Charsets.ISO_8859_1)
        listOf(context.filesDir, context.noBackupFilesDir).flatMap { it.walkTopDown().filter { f -> f.isFile }.toList() }.forEach {
            assertFalse("plaintext MP4 in owned file", it.readBytes().toString(Charsets.ISO_8859_1).contains(canary))
        }
        val codec = android.media.MediaCodec.createDecoderByType(android.media.MediaFormat.MIMETYPE_VIDEO_AVC)
        try {
            println("ANDROID_VIDEO_GREEN api=${android.os.Build.VERSION.SDK_INT} decoder=${codec.name} exact PTS 0/1001/2002ms and 29.97fps 1001ms; non-frame and end rejected; correction, deletion, revocation and reopen PASS")
        } finally { codec.release() }
    }

    private fun assertVideoTarget(opened: VideoOriginalResolution, raw: ByteArray, atMs: Int, durationMs: Double) {
        assertTrue(opened.response, opened.original?.contentEquals(raw) == true)
        val result = JSONObject(opened.response).getJSONObject("result")
        assertEquals("local", result.getString("status"))
        val target = result.getJSONObject("target")
        assertEquals("video", target.getString("kind"))
        assertEquals("video/mp4", target.getString("mimeType"))
        assertEquals(atMs, target.getInt("atMs"))
        assertEquals(durationMs, target.getDouble("durationMs"), 0.000001)
    }

    private fun assertVideoUnavailable(opened: VideoOriginalResolution, status: String) {
        val result = JSONObject(opened.response).getJSONObject("result")
        assertEquals(opened.response, status, result.getString("status"))
        assertFalse(result.has("target"))
        assertNull(opened.original)
    }

    fun testProtectedPhotoOriginalAfterReopen() = withCase { context ->
        val raw = photoFixture()
        assertEquals("6030dcf7568e309bd925cfd3033c311c444182b549c32e4c69a1678f99d6bec9", hash(raw))
        val id = "android-photo-exif6"
        val rect = obj("x" to 2, "y" to 3, "width" to 4, "height" to 8)
        val tooWide = "android-photo-outside"
        val truncated = "android-photo-truncated"
        val revoked = "android-photo-revoked"
        fixtureStore(context).use { store ->
            store.recover(authority())
            runMediaSource(store, photoSource(id, raw, rect), "ingest", raw)
            runMediaSource(store, photoSource(tooWide, raw, obj("x" to 7, "y" to 0, "width" to 2, "height" to 1)), "ingest", raw)
            val short = raw.copyOf(raw.size - 2)
            runMediaSource(store, photoSource(truncated, short, rect), "ingest", short)
            runMediaSource(store, photoSource(revoked, raw, rect), "ingest", raw)
        }
        val removedHits = fixtureStore(context).use { store ->
            store.recover(authority())
            fun hit(sourceId: String, query: String = "사진"): Pair<String, String> {
                val response = JSONObject(store.searchSources(searchSpec(query, sourceId), ::core))
                assertTrue(response.toString(), response.getBoolean("ok"))
                return response.getJSONObject("originalAccess").toString() to
                    response.getJSONObject("result").getJSONArray("cards").getJSONObject(0).toString()
            }
            val (access, card) = hit(id)
            assertEquals(store.generation(), JSONObject(access).getLong("generation"))
            assertEquals(store.ownerId, JSONObject(access).getString("ownerId"))
            assertFalse(JSONObject(store.projectionIndex().search(searchSpec("사진", id), ::core)).has("originalAccess"))
            assertTrue(store.original(id).contentEquals(raw))
            val request = obj("schemaVersion" to 1, "operation" to "source_original_resolve", "ownerId" to store.ownerId,
                "expectedGeneration" to store.generation(), "currentGeneration" to store.generation(),
                "source" to JSONObject(store.source(id)!!), "card" to JSONObject(card))
            val preflight = JSONObject(core(request.toString())).getJSONObject("result")
            assertEquals("photo_original_required", preflight.getString("status"))
            assertJson(rect, preflight.getJSONObject("pixelRange"))
            assertPhotoTarget(store.openPhotoOriginal(access, card, ::core), raw, rect)
            assertPhotoOrientation(raw)
            assertPhotoExifVariants(raw, rect)

            for (invalid in listOf(tooWide, truncated)) {
                val selection = hit(invalid)
                assertPhotoUnavailable(store.openPhotoOriginal(selection.first, selection.second, ::core), "unverified_anchor")
            }
            val wrongOwner = JSONObject(access).put("ownerId", "foreign-owner").toString()
            assertPhotoUnavailable(store.openPhotoOriginal(wrongOwner, card, ::core), "denied")
            val wrongGeneration = JSONObject(access).put("generation", store.generation() + 1).toString()
            assertPhotoUnavailable(store.openPhotoOriginal(wrongGeneration, card, ::core), "stale")

            val file = File(store.root, "Media/${hash("$id-original".toByteArray())}.blob")
            val sealed = file.readBytes()
            val changed = JSONObject(sealed.decodeToString()).put("generation", store.generation() + 1)
            file.writeText(changed.toString())
            try { expect("FOREIGN_ORIGINAL") { store.openPhotoOriginal(access, card, ::core) } }
            finally { file.writeBytes(sealed) }

            fixtureStore(context).use { writer ->
                writer.recover(authority())
                val worker = Executors.newSingleThreadExecutor()
                var discarded: ByteArray? = null
                try {
                    val raced = store.openPhotoOriginal(access, card, ::core) { bytes, range ->
                        val target = photoTarget(bytes, range)
                        assertNotNull(target)
                        discarded = bytes
                        worker.submit {
                            runMediaSource(writer, JSONObject(writer.source(id)!!), "correct_text", body = "정정한 합성 사진")
                        }.get(12, TimeUnit.SECONDS)
                        target
                    }
                    assertPhotoUnavailable(raced, "stale")
                    assertTrue(discarded!!.all { it == 0.toByte() })
                } finally { worker.shutdownNow() }
            }
            val current = hit(id, "정정한 합성 사진")
            assertEquals("user_correction", JSONObject(current.second).getString("matchOrigin"))
            assertPhotoTarget(store.openPhotoOriginal(current.first, current.second, ::core), raw, rect)
            val revocation = hit(revoked)
            assertPhotoTarget(store.openPhotoOriginal(revocation.first, revocation.second, ::core), raw, rect)
            runMediaSource(store, JSONObject(store.source(id)!!), "delete")
            runMediaSource(store, JSONObject(store.source(revoked)!!), "revoke")
            assertPhotoUnavailable(store.openPhotoOriginal(current.first, current.second, ::core), "denied")
            assertPhotoUnavailable(store.openPhotoOriginal(revocation.first, revocation.second, ::core), "denied")
            listOf(current, revocation)
        }
        fixtureStore(context).use { store ->
            store.recover(authority())
            for (removed in removedHits)
                assertPhotoUnavailable(store.openPhotoOriginal(removed.first, removed.second, ::core), "denied")
        }
        println("ANDROID_PHOTO_GREEN api=${android.os.Build.VERSION.SDK_INT} EXIF6 native pixels and 8x16 raster, exact 728 bytes, " +
            "range, encoded integrity, owner/generation, correction after decode before final snapshot, deletion/revocation/reopen PASS")
    }

    private fun assertPhotoTarget(opened: PhotoOriginalResolution, raw: ByteArray, rect: JSONObject) {
        assertTrue(opened.response, opened.original?.contentEquals(raw) == true)
        val result = JSONObject(opened.response).getJSONObject("result")
        assertEquals("local", result.getString("status"))
        val target = result.getJSONObject("target")
        assertEquals("photo", target.getString("kind"))
        assertEquals("image/jpeg", target.getString("mimeType"))
        assertEquals("from-image", target.getString("orientation"))
        assertEquals("oriented_image_pixels", target.getString("coordinateSpace"))
        assertEquals(8, target.getInt("rasterWidth"))
        assertEquals(16, target.getInt("rasterHeight"))
        assertJson(rect, target.getJSONObject("pixelRange"))
    }

    private fun assertPhotoUnavailable(opened: PhotoOriginalResolution, status: String) {
        val result = JSONObject(opened.response).getJSONObject("result")
        assertEquals(opened.response, status, result.getString("status"))
        assertFalse(result.has("target"))
        assertNull(opened.original)
    }

    private fun assertPhotoOrientation(raw: ByteArray) {
        val raster = requireNotNull(android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.size))
        try {
            val oriented = orientPhotoSample(raster, 6)
            try {
                assertEquals(8, oriented.width)
                assertEquals(16, oriented.height)
                // The independent JPEG oracle puts blue on the left and red on the right after EXIF6.
                val left = oriented.getPixel(0, 0)
                val right = oriented.getPixel(7, 0)
                assertTrue(android.graphics.Color.blue(left) > 240 && android.graphics.Color.red(left) < 16)
                assertTrue(android.graphics.Color.red(right) > 240 && android.graphics.Color.blue(right) < 16)
            } finally { if (oriented !== raster) oriented.recycle() }
        } finally { raster.recycle() }
    }

    private fun assertPhotoExifVariants(raw: ByteArray, rect: JSONObject) {
        // This synthetic fixture has a 36-byte APP1 segment at offset 20.
        val withoutExif = raw.copyOfRange(0, 20) + raw.copyOfRange(56, raw.size)
        val originalRaster = requireNotNull(photoTarget(withoutExif, null))
        assertEquals(16, originalRaster.getInt("rasterWidth"))
        assertEquals(8, originalRaster.getInt("rasterHeight"))
        assertJson(obj("x" to 0, "y" to 0, "width" to 16, "height" to 8), originalRaster.getJSONObject("pixelRange"))
        val littleEndian = byteArrayOf(0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0)
        val converted = raw.copyOf().apply { littleEndian.copyInto(this, destinationOffset = 30) }
        assertJson(requireNotNull(photoTarget(raw, rect)), requireNotNull(photoTarget(converted, rect)))
        val invalid = raw.copyOf().apply { this[49] = 0 }
        assertNull(photoTarget(invalid, rect))
    }

    private fun indexSteps(vectors: JSONObject, scenario: Int) =
        vectors.getJSONArray("scenarios").getJSONObject(scenario).getJSONArray("steps")

    private fun applyIndexStep(store: ProtectedStore, step: JSONObject, vectors: JSONObject) {
        val effect = step.getJSONObject("prepared").getJSONObject("effect")
        val sourceId = step.getJSONObject("prepared").getJSONObject("state").getJSONObject("source").getString("id")
        assertJson(step.getJSONObject("event"), JSONObject(store.execute(
            effect.toString(), sourceId, store.generation(), vectors.getString("originalText").toByteArray()
        )))
    }

    private fun indexScenario(store: ProtectedStore, scenario: Int, vectors: JSONObject) {
        val steps = indexSteps(vectors, scenario)
        repeat(steps.length()) { applyIndexStep(store, steps.getJSONObject(it), vectors) }
    }

    private data class TextSelection(val access: JSONObject, val card: JSONObject)

    private fun textSelection(store: ProtectedStore, query: String, id: String): TextSelection {
        val found = JSONObject(store.projectionIndex().search(searchSpec(query, id), includeOriginalAccess = true, ::core))
        val cards = found.getJSONObject("result").getJSONArray("cards")
        assertEquals(1, cards.length())
        return TextSelection(found.getJSONObject("originalAccess"), cards.getJSONObject(0))
    }

    private fun openText(store: ProtectedStore, selection: TextSelection,
                         verify: (String, ByteArray) -> String = ::originalCore): JSONObject =
        JSONObject(store.resolveTextOriginal(selection.access.toString(), selection.card.toString(), ::core, verify))

    private fun textTarget(opened: JSONObject): JSONObject {
        val result = opened.getJSONObject("result")
        assertEquals("local", result.getString("status"))
        return result.getJSONObject("target")
    }

    private fun withheldText(store: ProtectedStore, selection: TextSelection, status: String) {
        val result = openText(store, selection) { _, _ -> error("Unavailable text must not invoke the raw original bridge") }
            .getJSONObject("result")
        assertEquals(status, result.getString("status"))
        assertFalse(result.has("target"))
    }

    fun testLocalScopeUsesKindOrMaterializedPurpose() = withCase { context ->
        val fixture = vectors()
        val raw = fixture.getString("originalText").toByteArray()
        fixtureStore(context).use { store ->
            store.recover(authority())
            fun ingest(id: String, kind: String, purpose: String) {
                val source = JSONObject(fixture.getJSONObject("source").toString())
                    .put("id", id).put("kind", kind).put("isSample", false)
                source.getJSONObject("original").put("handle", id)
                source.getJSONObject("content").put("purpose", purpose)
                runSourceFixture(store, "ingest-$id", obj("type" to "ingest", "source" to source), raw)
            }
            ingest("note-own", "note", "own_record")
            ingest("note-reference", "note", "reference")
            ingest("web-own", "web", "own_record")
            val mine = ProtectedStore.LocalSourceScope.MINE
            val saved = ProtectedStore.LocalSourceScope.SAVED
            assertEquals(listOf("note-own"), store.localSourceWindow(mine).ids)
            assertEquals(listOf("note-reference", "web-own"), store.localSourceWindow(saved).ids)
            assertEquals(setOf("note-reference", "web-own"),
                store.localSourcePage(after = null, scope = saved).sources.map { it.getString("id") }.toSet())
        }
    }

    fun testProtectedTextSearchPermitsExactOriginalOpen() = withCase { context ->
        val fixture = vectors()
        val id = "source-synthetic"
        val writer = fixtureStore(context)
        writer.recover(authority())
        indexScenario(writer, 0, fixture)
        writer.close()
        val reader = fixtureStore(context)
        reader.recover(authority())
        val selected = textSelection(reader, "합성", id)
        assertEquals(id, selected.card.getString("sourceId"))
        assertEquals(reader.ownerId, selected.access.getString("ownerId"))
        assertEquals(reader.generation(), selected.access.getLong("generation"))
        val legacy = JSONObject(reader.projectionIndex().search(searchSpec("합성", id), ::core))
        assertFalse(legacy.has("originalAccess"))
        assertJson(legacy.getJSONObject("result").getJSONArray("cards").getJSONObject(0), selected.card)
        assertJson(obj("kind" to "text", "quote" to "합성", "startByte" to 0, "endByte" to 6,
            "startUtf16" to 0, "endUtf16" to 2), textTarget(openText(reader, selected)))
        SQLiteDatabase.create(null).use { db ->
            val sqlite = db.rawQuery("SELECT sqlite_version()", null).use { rows -> rows.moveToFirst(); rows.getString(0) }
            instrumentation.sendStatus(2, android.os.Bundle().apply { putString("systemSQLite", sqlite) })
        }
    }

    fun testProtectedTextOriginalPreservesRawUnicodeAndIndependentByteBounds() = withCase { context ->
        val writer = fixtureStore(context)
        writer.recover(authority())
        val template = vectors().getJSONObject("source").toString()
        val excerpt = "Cafe\u0301 주차 안내"
        val unicode = "\uFEFF앞😀 ".toByteArray()
        val maximum = MaxTextOriginalBytes
        val escapeCount = maximum - excerpt.toByteArray().size
        val escapes = ByteArray(escapeCount) { if (it % 2 == 0) '"'.code.toByte() else '\\'.code.toByte() }
        fun ingest(id: String, kind: String, prefix: ByteArray, availability: String = "local") {
            val raw = prefix + excerpt.toByteArray()
            val source = JSONObject(template).put("id", id).put("kind", kind)
            source.put("original", obj("sha256" to hash(raw), "bytes" to raw.size, "availability" to availability,
                "handle" to id.takeIf { availability == "local" }))
            source.getJSONObject("content").put("method", "original_text_excerpt").put("body", excerpt)
                .put("originalSha256", hash(raw)).put("anchor", obj("kind" to "text", "startByte" to prefix.size, "endByte" to raw.size))
            val result = runSourceFixture(writer, "ingest-$id", obj("type" to "ingest", "source" to source), raw.takeIf { availability == "local" })
            assertTrue(result.getJSONObject("view").getBoolean("indexed"))
        }
        ingest("text-local", "web", unicode)
        ingest("text-note", "note", unicode)
        ingest("text-limit", "web", escapes)
        ingest("text-oversize", "web", escapes + byteArrayOf(34))
        ingest("text-invalid", "web", byteArrayOf(-1))
        ingest("text-remote", "web", unicode, "other_device")
        writer.close()

        val reader = fixtureStore(context)
        reader.recover(authority())
        fun check(id: String, query: String, quote: String, start: Int, end: Int, utf16Start: Int, utf16End: Int) {
            val target = textTarget(openText(reader, textSelection(reader, query, id)))
            assertTrue(quote.toByteArray().contentEquals(target.getString("quote").toByteArray()))
            assertEquals(start, target.getInt("startByte")); assertEquals(end, target.getInt("endByte"))
            assertEquals(utf16Start, target.getInt("startUtf16")); assertEquals(utf16End, target.getInt("endUtf16"))
        }
        check("text-local", "café", "Cafe\u0301", 11, 17, 5, 10)
        check("text-note", "주차", "주차", 18, 24, 11, 13)
        check("text-limit", "café", "Cafe\u0301", escapeCount, escapeCount + 6, escapeCount, escapeCount + 5)
        for ((id, error) in listOf("text-oversize" to "input_too_large", "text-invalid" to "invalid_utf8")) {
            val response = openText(reader, textSelection(reader, "café", id))
            assertEquals(error, response.getJSONObject("error").getString("code"))
        }
        withheldText(reader, textSelection(reader, "café", "text-remote"), "other_device")
    }

    fun testProtectedTextOriginalFencesPeerMutationAndActiveKey() = withCase { context ->
        val fixture = vectors()
        val reader = fixtureStore(context)
        reader.recover(authority())
        for (scenario in listOf(0, 5, 7)) indexScenario(reader, scenario, fixture)
        val writer = fixtureStore(context)
        writer.recover(authority())
        val id = "source-synthetic"
        val hit = textSelection(reader, "합성", id)
        withheldText(reader, hit.copy(access = JSONObject(hit.access.toString()).put("ownerId", "other-owner")), "denied")
        withheldText(reader, hit.copy(access = JSONObject(hit.access.toString()).put("generation", 2)), "stale")
        withheldText(reader, hit.copy(card = JSONObject(hit.card.toString()).put("sourceId", "unavailable")), "denied")
        for ((key, value) in listOf("originalSha256" to "a".repeat(64),
            "originalAnchor" to obj("kind" to "text", "startByte" to 1, "endByte" to 7))) {
            val edited = hit.copy(card = JSONObject(hit.card.toString()).put(key, value))
            val response = openText(reader, edited) { _, _ -> error("Inconsistent card must not invoke the raw original bridge") }
            assertEquals("original_mismatch", response.getJSONObject("error").getString("code"))
        }

        val reached = CountDownLatch(1)
        val release = CountDownLatch(1)
        val writing = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(2)
        try {
            val open = pool.submit<JSONObject> {
                openText(reader, hit) { request, raw ->
                    reached.countDown()
                    check(release.await(10, TimeUnit.SECONDS))
                    originalCore(request, raw)
                }
            }
            assertTrue(reached.await(10, TimeUnit.SECONDS))
            val correction = pool.submit { writing.countDown(); indexScenario(writer, 1, fixture) }
            assertTrue(writing.await(10, TimeUnit.SECONDS))
            try { correction.get(200, TimeUnit.MILLISECONDS); fail("peer committed during original verification") }
            catch (_: TimeoutException) { }
            release.countDown()
            assertEquals("합성", textTarget(open.get(10, TimeUnit.SECONDS)).getString("quote"))
            correction.get(10, TimeUnit.SECONDS)
        } finally {
            release.countDown()
            pool.shutdownNow()
            assertTrue(pool.awaitTermination(10, TimeUnit.SECONDS))
        }
        withheldText(reader, hit, "stale")
        val corrected = textSelection(reader, "수정된", id)
        assertEquals(fixture.getString("originalText"), textTarget(openText(reader, corrected)).getString("quote"))
        val deleted = textSelection(reader, "참고", "source-delete")
        val revoked = textSelection(reader, "참고", "source-revoke")
        indexScenario(writer, 6, fixture)
        indexScenario(writer, 8, fixture)
        withheldText(reader, deleted, "denied")
        withheldText(reader, revoked, "denied")
        reader.close()
        val reopened = fixtureStore(context)
        expect("SEARCH_NOT_READY") { openText(reopened, corrected) }
        reopened.recover(authority())
        withheldText(reopened, deleted, "denied")
        withheldText(reopened, revoked, "denied")
        writer.keyStore.deleteVersion(writer.rotateKey())
        assertTrue(reopened.original(id).isNotEmpty())
        expect("KEY_MISSING") { openText(reopened, corrected) }
    }

    fun testRawOriginalJniRejectsNullAndOversizeInputsWithoutChangingJsonEntryPoint() = withCase {
        val request = obj("schemaVersion" to 1, "operation" to "source_search_terms", "text" to "합성").toString().toByteArray()
        assertTrue(JSONObject(MemoedCore.process(request).decodeToString()).getBoolean("ok"))
        val tooLarge = ByteArray(MaxTextOriginalBytes + 1)
        for (call in listOf<() -> ByteArray>(
            { MemoedCore.processOriginal(request, null) }, { MemoedCore.processOriginal(null, request) },
            { MemoedCore.processOriginal(request, tooLarge) }, { MemoedCore.processOriginal(tooLarge, request) },
            { MemoedCore.process(tooLarge) }
        )) {
            try { call(); fail("expected JNI argument rejection") }
            catch (_: IllegalArgumentException) { }
        }
    }

    fun testProtectedSearchUsesCurrentProjectionAndCoreRanking() = withCase { context ->
        val vectors = vectors()
        val id = "source-synthetic"
        val other = "source-delete"
        var store = fixtureStore(context)
        val spec = searchSpec("합성은 \"참고\"*", id)
        expect("SEARCH_NOT_READY") { store.projectionIndex().search(spec, ::core) }
        store.recover(authority())
        expect("INVALID_SEARCH_SCOPE") {
            val foreign = JSONObject(spec).put("ownerId", "another-owner")
            store.projectionIndex().search(foreign.toString(), ::core)
        }
        indexScenario(store, 0, vectors)
        indexScenario(store, 5, vectors)
        val match = JSONObject(store.projectionIndex().search(spec, ::core)).getJSONObject("result")
        val card = match.getJSONArray("cards").getJSONObject(0)
        assertEquals(id, card.getString("sourceId"))
        assertEquals("original_text", card.getString("matchOrigin"))
        assertEquals(6, card.getJSONObject("originalTextRange").getInt("endByte"))
        assertFalse(card.has("originalHandle"))
        val literalOr = store.projectionIndex().search(searchSpec("합성 OR 참고", id)) { input ->
            val request = JSONObject(input)
            if (request.getString("operation") == "source_search") {
                assertEquals(0, request.getJSONArray("indexHits").length())
            }
            core(input)
        }
        assertEquals(0, JSONObject(literalOr).getJSONObject("result").getJSONArray("cards").length())
        val ranked = searchResult(store, "참고", id, other)
        assertEquals(other, ranked.getJSONArray("cards").getJSONObject(0).getString("sourceId"))
        assertEquals(1, ranked.getInt("duplicateLineageCount"))

        val correction = indexSteps(vectors, 1)
        applyIndexStep(store, correction.getJSONObject(0), vectors)
        assertEquals(0, searchResult(store, "참고", id).getJSONArray("cards").length())
        assertEquals(0, searchResult(store, "수정된", id).getJSONArray("cards").length())
        applyIndexStep(store, correction.getJSONObject(1), vectors)
        val corrected = searchResult(store, "수정된 계획", id).getJSONArray("cards").getJSONObject(0)
        assertEquals("user_correction", corrected.getString("matchOrigin"))
        assertEquals(2, corrected.getJSONObject("version").getInt("rowRevision"))
        assertTrue(corrected.isNull("originalTextRange"))
        assertEquals(vectors.getString("originalText"), store.original(id).decodeToString())

        store.close()
        store = fixtureStore(context)
        expect("SEARCH_NOT_READY") { store.projectionIndex().search(spec, ::core) }
        store.recover(authority())
        assertJson(corrected, searchResult(store, "수정된 계획", id).getJSONArray("cards").getJSONObject(0))
        for (directory in listOf(context.filesDir, context.noBackupFilesDir)) {
            directory.walkTopDown().filter { it.isFile }.forEach { file ->
                val bytes = file.readBytes().toString(Charsets.ISO_8859_1)
                for (canary in listOf(vectors.getString("originalText"), "수정된 합성 계획")) {
                    assertFalse("plaintext in " + file.name, bytes.contains(canary.toByteArray().toString(Charsets.ISO_8859_1)))
                }
                assertFalse(bytes.contains("CREATE VIRTUAL TABLE"))
            }
        }
    }

    fun testProtectedSearchSerializesWithPeerCorrectionDeleteAndRevoke() = withCase { context ->
        val vectors = vectors()
        val corrected = "source-synthetic"
        val deleted = "source-delete"
        val revoked = "source-revoke"
        val reader = fixtureStore(context)
        val writer = fixtureStore(context)
        reader.recover(authority())
        indexScenario(writer, 0, vectors)
        indexScenario(writer, 5, vectors)
        indexScenario(writer, 7, vectors)
        val pool = Executors.newFixedThreadPool(2)

        fun race(id: String, scenario: Int) {
            val processing = CountDownLatch(1)
            val resume = CountDownLatch(1)
            val writing = CountDownLatch(1)
            try {
                val query = pool.submit<String> {
                    reader.projectionIndex().search(searchSpec("참고", id)) { request ->
                        if (JSONObject(request).getString("operation") == "source_search") {
                            processing.countDown()
                            check(resume.await(8, TimeUnit.SECONDS))
                        }
                        core(request)
                    }
                }
                assertTrue(processing.await(5, TimeUnit.SECONDS))
                val mutate = pool.submit {
                    writing.countDown()
                    indexScenario(writer, scenario, vectors)
                }
                assertTrue(writing.await(5, TimeUnit.SECONDS))
                try {
                    mutate.get(300, TimeUnit.MILLISECONDS)
                    fail("peer write crossed the authoritative search transaction")
                } catch (_: TimeoutException) {
                    // The peer's write waits until the reader releases the transaction.
                }
                resume.countDown()
                val card = JSONObject(query.get(8, TimeUnit.SECONDS)).getJSONObject("result")
                    .getJSONArray("cards").getJSONObject(0)
                assertEquals(id, card.getString("sourceId"))
                assertEquals(1, card.getJSONObject("version").getInt("rowRevision"))
                mutate.get(8, TimeUnit.SECONDS)
                assertEquals(0, searchResult(reader, "참고", id).getJSONArray("cards").length())
            } finally {
                resume.countDown()
            }
        }

        try {
            race(corrected, 1)
            assertEquals(1, searchResult(reader, "수정된 계획", corrected).getJSONArray("cards").length())
            race(deleted, 6)
            race(revoked, 8)
            for (id in listOf(deleted, revoked)) {
                expect("ORIGINAL_UNAVAILABLE") { reader.original(id) }
            }
        } finally {
            pool.shutdownNow()
            assertTrue(pool.awaitTermination(10, TimeUnit.SECONDS))
        }
    }

    private fun saveLargeFixture(store: ProtectedStore, source: JSONObject) {
        runSourceFixture(store, "large-${source.getString("id")}", obj("type" to "ingest", "source" to source))
    }

    fun testProtectedSearchKeepsGlobalRankAndCoverageWithinJniByteLimit() = withCase { context ->
        val store = fixtureStore(context)
        store.recover(authority())
        val template = vectors().getJSONObject("source").toString()
        val ids = List(128) { "scope-" + it.toString().padStart(3, '0') }
        for ((index, id) in ids.withIndex()) {
            val source = JSONObject(template).put("id", id).put("status", "origin_missing")
            val match = index <= 80 && index % 8 == 0
            val prefix = when {
                index == 0 || index == 64 -> "needle needle duplicate "
                match -> "needle distinct $index "
                else -> "inactive $index "
            }
            val body = prefix.padEnd(32_768, '"')
            val digest = hash(body.toByteArray())
            source.getJSONObject("original").apply {
                put("availability", "missing"); put("handle", JSONObject.NULL)
                put("sha256", digest); put("bytes", body.length)
            }
            if (index == 127) source.put("content", JSONObject.NULL)
            else source.getJSONObject("content").apply {
                put("body", body); put("originalSha256", digest)
                getJSONObject("anchor").put("endByte", body.length)
            }
            saveLargeFixture(store, source)
        }

        fun search(spec: String): JSONObject {
            val response = JSONObject(store.projectionIndex().search(spec) { request ->
                assertTrue("UTF-8 request exceeds JNI transport", request.toByteArray().size <= 4 * 1024 * 1024)
                core(request)
            })
            assertTrue(response.toString(), response.getBoolean("ok"))
            return response.getJSONObject("result")
        }

        val spec = searchSpec("needle", *ids.toTypedArray())
        val result = search(spec)
        val cards = result.getJSONArray("cards")
        assertEquals(ids.take(64).filterIndexed { index, _ -> index % 8 == 0 },
            (0 until cards.length()).map { cards.getJSONObject(it).getString("sourceId") })
        assertEquals(1, result.getInt("duplicateLineageCount"))
        assertEquals(1, result.getInt("sourcesWithoutText"))
        assertTrue(result.getBoolean("truncated"))
        val time = coreResult("time_range", "precision" to "day", "local" to "2026-11-18", "zone" to "Etc/UTC")
        val unknown = search(JSONObject(spec).put("timeFilter", time).toString())
        assertEquals(11, unknown.getInt("unknownTimeCount"))
        assertEquals(1, unknown.getInt("sourcesWithoutText"))
        assertEquals("no_matches", unknown.getString("status"))
    }

    fun testPeerPublicationFencesInterruptedRecoveryBeforeCacheReset() = withCase { context ->
        val vectors = vectors()
        val id = "source-synthetic"
        val reader = fixtureStore(context)
        val recovering = fixtureStore(context)
        val snapshot = authority(1)
        reader.recover(snapshot)
        indexScenario(reader, 0, vectors)

        SQLiteDatabase.openDatabase(File(reader.root, "main.sqlite").path, null, SQLiteDatabase.OPEN_READWRITE).use { main ->
            // At the second connection's start boundary, inject the exact
            // completed ready/sequence state the first recover can publish.
            main.execSQL("""CREATE TRIGGER peer_publishes AFTER INSERT ON meta
                WHEN NEW.k = 'recoveryDigest' AND NEW.v <> '' BEGIN
                UPDATE meta SET v = '1' WHERE k = 'ready';
                UPDATE meta SET v = '0' WHERE k = 'recoverySequence';
                UPDATE meta SET v = '' WHERE k IN ('recoveryDigest', 'recoveryAttempt');
                END""")
        }
        val cache = File(context.noBackupFilesDir, "MemoedStore/cache.sqlite")
        SQLiteDatabase.openDatabase(cache.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.execSQL("""CREATE TRIGGER stop_refill BEFORE INSERT ON records
                WHEN NEW.kind = 'projection' BEGIN SELECT RAISE(ABORT, 'synthetic interrupted refill'); END""")
        }
        try {
            recovering.recover(snapshot)
            fail("expected interrupted or superseded recovery")
        } catch (_: android.database.sqlite.SQLiteConstraintException) {
            // The original implementation advances to cache rebuild and aborts.
        } catch (error: StoreException) {
            assertEquals("RECOVERY_SUPERSEDED", error.code)
        }
        assertEquals(1, searchResult(reader, "참고", id).getJSONArray("cards").length())

        SQLiteDatabase.openDatabase(File(reader.root, "main.sqlite").path, null, SQLiteDatabase.OPEN_READWRITE).use {
            it.execSQL("DROP TRIGGER peer_publishes")
        }
        try {
            recovering.recover(snapshot)
            fail("expected interrupted refill")
        } catch (_: android.database.sqlite.SQLiteConstraintException) {
            expect("SEARCH_NOT_READY") { searchResult(reader, "참고", id) }
        }
        SQLiteDatabase.openDatabase(cache.path, null, SQLiteDatabase.OPEN_READWRITE).use {
            it.execSQL("DROP TRIGGER stop_refill")
        }
        recovering.recover(snapshot)
        assertEquals(1, searchResult(reader, "참고", id).getJSONArray("cards").length())
    }

    private fun committedMainTables(main: File): List<String> =
        SQLiteDatabase.openDatabase(main.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
            db.rawQuery("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'android_metadata' ORDER BY name", null).use { cursor ->
                buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
            }
        }

    fun testConcurrentFirstOpenPublishesSchemaWithIdentity() = withCase { context ->
        val case = context as CaseContext
        val workers = Executors.newFixedThreadPool(2)
        val provisioning = CountDownLatch(1)
        val release = CountDownLatch(1)
        val peerStarting = CountDownLatch(1)
        fun track(name: String) = TrackingKeys(name).also { key ->
            synchronized(case.providers) { case.providers.add(key) }
        }
        val first = workers.submit<String> {
            lateinit var namespace: String
            ProtectedStore(context, "owner-synthetic") { name ->
                namespace = name
                provisioning.countDown()
                check(release.await(15, TimeUnit.SECONDS)) { "first key provider timed out" }
                track(name)
            }.use { assertEquals(1L, it.generation()) }
            namespace
        }
        try {
            assertTrue("first opener reached key provisioning", provisioning.await(10, TimeUnit.SECONDS))
            val main = File(context.filesDir, "MemoedStore/main.sqlite")
            assertEquals("schema visible before the initial identity committed", emptyList<String>(), committedMainTables(main))
            val peer = workers.submit<String> {
                peerStarting.countDown()
                lateinit var namespace: String
                ProtectedStore(context, "owner-synthetic") { name ->
                    namespace = name
                    track(name)
                }.use { assertEquals(1L, it.generation()) }
                namespace
            }
            assertTrue("second opener started", peerStarting.await(5, TimeUnit.SECONDS))
            release.countDown()
            val firstNamespace = first.get(15, TimeUnit.SECONDS)
            assertEquals(firstNamespace, peer.get(15, TimeUnit.SECONDS))
            assertEquals(listOf("meta", "records"), committedMainTables(main))
            assertEquals("owner-synthetic", fixtureStore(context).ownerId)
            assertEquals(firstNamespace, case.providers.last().namespace)
        } finally {
            release.countDown()
            workers.shutdown()
            check(workers.awaitTermination(20, TimeUnit.SECONDS)) { "Store opener did not finish" }
        }
    }

    fun testUnsupportedCanonicalTablesPreserveExistingDatabase() = withCase { context ->
        val store = fixtureStore(context)
        store.putOriginal("source-c8", "original-c8", "owned synthetic original".toByteArray())
        store.close()
        val main = File(store.root, "main.sqlite")
        SQLiteDatabase.openDatabase(main.path, null, SQLiteDatabase.OPEN_READWRITE).use { db ->
            db.execSQL("CREATE TABLE unrelated(k TEXT PRIMARY KEY)")
            db.execSQL("INSERT INTO unrelated VALUES('synthetic')")
        }
        fun contents() = SQLiteDatabase.openDatabase(main.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
            db.rawQuery("""
                SELECT 'meta', k, v FROM meta
                UNION ALL SELECT kind, id, hex(payload) FROM records
                UNION ALL SELECT 'unrelated', k, k FROM unrelated ORDER BY 1,2
            """.trimIndent(), null).use { cursor ->
                buildList { while (cursor.moveToNext()) add(List(3) { cursor.getString(it) }) }
            }
        }
        val before = contents()
        val original = File(store.root, "Media").listFiles()!!.single()
        val originalBytes = original.readBytes()
        expect("UNSUPPORTED_MAIN_SCHEMA") { fixtureStore(context) }
        assertEquals(listOf("meta", "records", "unrelated"), committedMainTables(main))
        assertEquals("rejected database contents changed", before, contents())
        assertTrue("rejected database's original changed", originalBytes.contentEquals(original.readBytes()))
    }

    fun testOriginalsAboveKeystoreChunkReopenExactly() = withCase { context ->
        // Android 8.0 Keystore truncates or fails one-shot AES-GCM input above 64 KiB.
        val sizes = listOf(65537, 131072, 1 shl 20, 4 shl 20)
        val bodies = sizes.mapIndexed { index, size -> ByteArray(size) { (it * 31 + index).toByte() } }
        val store = fixtureStore(context)
        bodies.forEachIndexed { index, body -> store.putOriginal("source-chunk-$index", "original-chunk-$index", body) }
        store.close()
        // New envelopes stay org.json-compatible with the ciphertext member last; a legacy rewrite
        // with escaped slashes still reopens through the byte-level envelope reader.
        val legacy = File(store.root, "Media/${hash("original-chunk-3".toByteArray())}.blob")
        val parsed = JSONObject(legacy.readText())
        assertEquals("ciphertext", parsed.keys().asSequence().last())
        legacy.writeText(parsed.toString())
        assertTrue(legacy.readText().contains("\\/"))
        val reopened = fixtureStore(context)
        bodies.forEachIndexed { index, body -> assertTrue("original ${sizes[index]}", reopened.stagedOriginal("original-chunk-$index")!!.contentEquals(body)) }
        // The byte-level reader accepts only the canonical layout: ciphertext last, after a comma, then EOF.
        val small = File(store.root, "Media/${hash("original-chunk-0".toByteArray())}.blob")
        val sealed = small.readText()
        val cut = sealed.indexOf(",\"ciphertext\":\"")
        val value = sealed.substring(cut + 15, sealed.length - 2)
        val variants = listOf(
            "ORIGINAL_INTEGRITY_FAILED" to sealed + " ",
            "ORIGINAL_INTEGRITY_FAILED" to sealed.substring(0, cut) + ",'ciphertext':\"\"/* \"ciphertext\":\"" + value + "\" */}",
            "ORIGINAL_INTEGRITY_FAILED" to "{\"ciphertext\":\"" + value + "\"," + sealed.substring(1, cut) + "}",
            "PAYLOAD_AUTHENTICATION_FAILED" to sealed.substring(0, cut) + ",\"ciphertext\":\"" + value.replaceRange(0, 1, "!") + "\"}",
            "PAYLOAD_AUTHENTICATION_FAILED" to sealed.substring(0, cut) + ",\"ciphertext\":\"" + value.replaceRange(0, 1, if (value[0] == 'A') "B" else "A") + "\"}")
        try {
            for ((code, text) in variants) { small.writeText(text); expect(code) { reopened.stagedOriginal("original-chunk-0") } }
        } finally { small.writeText(sealed) }
        assertTrue(reopened.stagedOriginal("original-chunk-0")!!.contentEquals(bodies[0]))
        reopened.close()
    }
    fun testOriginalReopenUsesAndroidKeystoreAndEncryptedFiles() {
      withCase { context ->
        val store = fixtureStore(context)
        val body = "합성 ANDROID PRIVATE CANARY".toByteArray()
        store.putOriginal("source-a","original-a",body)
        store.close()
        val reopened = fixtureStore(context)
        assertTrue(reopened.stagedOriginal("original-a")!!.contentEquals(body))
        listOf(context.filesDir,context.noBackupFilesDir).flatMap { it.walkTopDown().filter { f -> f.isFile }.toList() }.forEach { assertFalse("plaintext canary in owned files",it.readBytes().toString(Charsets.ISO_8859_1).contains(body.toString(Charsets.ISO_8859_1))) }
        reopened.close()
      }
    }
    fun testActualCoreMutationsClaimsAndCrossSourceRejection() = withCase { context ->
        val vectors=JSONObject(instrumentation.context.assets.open("store-vectors.json").bufferedReader().use { it.readText() })
        val scenarios=vectors.getJSONArray("scenarios")
        val store=fixtureStore(context)
        try {
            store.recover(authority())
            fun run(index: Int) {
                val scenario=scenarios.getJSONObject(index);val begin=scenario.getJSONObject("begin");val source=begin.getJSONObject("state").getJSONObject("source").getString("id");val run=scenario.getString("name")
                val journal=store.journal(run,source,store.generation());assertTrue(journal.commit(0,begin.toString()))
                val steps=scenario.getJSONArray("steps")
                for(i in 0 until steps.length()) {
                    val step=steps.getJSONObject(i);val prepared=step.getJSONObject("prepared");val saved=JSONObject(journal.load(run)!!);val revision=prepared.getJSONObject("state").getLong("revision")
                    if(saved.getJSONObject("state").getLong("revision")!=revision) assertTrue(journal.commit(saved.getJSONObject("state").getLong("revision"),prepared.toString()))
                    val effect=prepared.getJSONObject("effect");val id=effect.getString("id")
                    assertTrue(journal.claim(id,revision));assertFalse(journal.claim(id,revision))
                    val result=store.execute(effect.toString(),source,store.generation(),vectors.getString("originalText").toByteArray())
                    assertJson(step.getJSONObject("event"),JSONObject(result));journal.recordOutcome(effect.toString(),result)
                    assertJson(JSONObject(result),JSONObject(journal.loadOutcome(id,effect.getString("kind"))!!))
                    assertTrue(journal.commit(revision,step.getJSONObject("next").toString()))
                }
            }
            run(0);assertEquals(1,store.projections().size)
            val wrong=store.journal("ingest-a","source-b",1)
            expect("FOREIGN_JOURNAL") { wrong.load("ingest-a") };expect("FOREIGN_JOURNAL") { wrong.claim("ingest-a:1",1) };expect("FOREIGN_JOURNAL") { wrong.loadOutcome("ingest-a:1","stage_original") }
            run(1);val source=JSONObject(store.source("source-synthetic")!!)
            assertEquals(vectors.getString("originalText"),source.getJSONObject("content").getString("body"));assertEquals("수정된 합성 계획",source.getJSONObject("correction").getString("body"))
            run(2);assertEquals(0,store.projections().size);run(3);assertEquals(1,store.projections().size)
            run(5);val beforeB=store.source("source-delete");run(4)
            assertNull(store.stagedOriginal("original-synthetic"));assertEquals(beforeB,store.source("source-delete"));assertEquals(0,store.pending().size)
            run(7);run(8);assertNull(store.stagedOriginal("original-revoke"))
            run(9);run(10);run(11);run(12)
            val missing=JSONObject(store.source("source-missing")!!)
            assertEquals("origin_missing",missing.getString("status"));assertEquals("missing",missing.getJSONObject("original").getString("availability"));assertTrue(missing.getJSONObject("original").isNull("handle"))
            expect("ORIGINAL_UNAVAILABLE") { store.original("source-missing") }
        } finally { store.close() }
    }
    fun testMissingKeystoreKeyDoesNotRecreateOrReturnEmptyStore() = withCase { context ->
        val store=fixtureStore(context);store.putOriginal("source-a","original-a","SYNTHETIC KEY LOSS".toByteArray());val keys=store.keyStore;store.close()
        val before=File(context.filesDir,"MemoedStore/Media").listFiles()!!.associate { it.name to it.readBytes().toList() }
        keys.deleteVersion(1)
        expect("KEY_MISSING") { fixtureStore(context).close() }
        assertEquals(before,File(context.filesDir,"MemoedStore/Media").listFiles()!!.associate { it.name to it.readBytes().toList() })
    }
    fun testKeyRotationKeepsOldEnvelopeReadableOnReopen() = withCase { context ->
        var store=fixtureStore(context);val bytes="SYNTHETIC ROTATION".toByteArray();store.putOriginal("source-a","original-a",bytes)
        assertEquals(2,store.rotateKey());store.putOriginal("source-b","original-b",bytes)
        store.close();store=fixtureStore(context)
        try { assertTrue(store.stagedOriginal("original-a")!!.contentEquals(bytes));assertTrue(store.stagedOriginal("original-b")!!.contentEquals(bytes)) }
        finally { store.close() }
    }
    fun testInterruptedRecoveryRejectsOlderAuthorityAndResumesAllTombstones() = withCase { context ->
        var store=fixtureStore(context);store.recover(authority(2,65));store.close()
        SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use {
            it.execSQL("CREATE TRIGGER owned_fault BEFORE INSERT ON records WHEN NEW.kind='tombstone' AND NEW.id='deleted-70' BEGIN SELECT RAISE(ABORT,'owned fault'); END")
        }
        store=fixtureStore(context)
        try { store.recover(authority(3,80));fail("injected TX fault missing") } catch(_:android.database.sqlite.SQLiteException) {}
        expect("SEARCH_NOT_READY") { store.projections() };store.close()
        SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use { it.execSQL("DROP TRIGGER owned_fault") }
        store=fixtureStore(context)
        try {
            expect("STALE_AUTHORITY") { store.recover(authority(2,65)) };expect("SEARCH_NOT_READY") { store.projections() }
            expect("AUTHORITY_SNAPSHOT_CONFLICT") { store.recover(authority(3,65)) }
            store.recover(authority(3,80));assertEquals(2,JSONObject(store.tombstone("deleted-79")!!).getInt("sourceEpoch"));assertNull(store.source("deleted-79"))
        }finally { store.close() }
    }
    fun testCorruptCanonicalDatabaseFailsWithoutAutomaticDeletionOrEmptySuccess() = withCase { context ->
        val store=fixtureStore(context);store.putOriginal("source-a","original-a","CORRUPTION FIXTURE".toByteArray());val keys=store.keyStore;store.close()
        val file=File(context.filesDir,"MemoedStore/main.sqlite");val corrupted=file.readBytes()
        "NOT_SQLITE_INPUT".toByteArray().copyInto(corrupted,0);file.writeBytes(corrupted)
        var rejected=false
        try { fixtureStore(context).close() } catch(_:Exception) { rejected=true }
        assertTrue("corrupt canonical DB accepted as a fresh empty Store",rejected)
        assertTrue("canonical corruption handler replaced the input",file.readBytes().contentEquals(corrupted))
    }
    fun testFullDeletePersistsGenerationAndResurrectionBarriers() = withCase { context ->
        var store=fixtureStore(context);store.putOriginal("source-a","original-a","SYNTHETIC ERASE".toByteArray())
        try {
            assertEquals(2L,store.deleteAll());assertEquals(2L,store.generation());assertNull(store.source("source-a"));assertNotNull(store.tombstone("source-a"))
            assertEquals(0,File(context.filesDir,"MemoedStore/Media").listFiles()!!.size)
            expect("SOURCE_REMOVED") { store.putOriginal("source-a","late-original","late".toByteArray()) };expect("SEARCH_NOT_READY") { store.projections() }
            store.close();store=fixtureStore(context)
            assertEquals(2L,store.generation());assertNotNull(store.tombstone("source-a"));expect("SOURCE_REMOVED") { store.putOriginal("source-a","restored-original","late".toByteArray()) }
        }finally { store.close() }
    }
    fun testAuthorityReplayAfterFullDelete() = checkAuthorityReplayAfterErase(1)
    fun testAuthorityReplayAfterRepeatedFullDelete() = checkAuthorityReplayAfterErase(2)
    fun testExactAuthorityReplayPreservesLegacyEraseBarrier() = checkAuthorityReplayAfterErase(1,legacy=true)

    private fun checkAuthorityReplayAfterErase(count: Int,legacy: Boolean=false) = withCase { context ->
        val vectors=JSONObject(instrumentation.context.assets.open("store-vectors.json").bufferedReader().use { it.readText() })
        val scenario=vectors.getJSONObject("c3Ingest")
        val source="source-c3"
        val run=scenario.getString("name")
        val original=vectors.getString("originalText").toByteArray()
        val store=fixtureStore(context)
        fun snapshot(sequence: Long,revision: Int) = JSONObject(authority(sequence)).put("tombstones",JSONArray().put(obj("sourceId" to source,"sourceEpoch" to 2,"rowRevision" to revision))).toString()
        val revision=if(legacy) 1 else 7
        val accepted=snapshot(3,revision)
        store.recover(authority(2))
        if (legacy) {
            // Retain completed authority metadata and have the real erase write
            // an authenticated local marker of the same shape as the old erase.
            store.recover(accepted)
            SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use {
                it.execSQL("DELETE FROM records WHERE kind='tombstone' AND id=?",arrayOf(source))
            }
        }
        assertTrue(store.journal(run,source,1).commit(0,scenario.getJSONObject("begin").toString()))
        val steps=scenario.getJSONArray("steps")
        for (index in 0 until steps.length()) {
            val effect=steps.getJSONObject(index).getJSONObject("prepared").getJSONObject("effect")
            store.execute(effect.toString(),source,1,original)
        }
        assertEquals(1,store.projections().size)
        val marker=if (legacy) canonical(obj("contentRevision" to 1,"rowRevision" to 2,"serverSequence" to null,"sourceEpoch" to 3,"sourceId" to source)) else {
            store.recover(accepted)
            store.tombstone(source)!!.also {
                val fields=JSONObject(it)
                assertEquals(2,fields.getInt("sourceEpoch"))
                assertEquals(7,fields.getInt("rowRevision"))
                assertEquals(3,fields.getInt("serverSequence"))
            }
        }
        for (index in 1..count) assertEquals(index.toLong()+1,store.deleteAll())
        val erasedMarker=store.tombstone(source)
        store.close()
        val reopened=fixtureStore(context)
        expect("SEARCH_NOT_READY") { reopened.projections() }
        expect("STALE_AUTHORITY") { reopened.recover(snapshot(2,revision)) }
        expect("AUTHORITY_SNAPSHOT_CONFLICT") { reopened.recover(snapshot(3,revision+1)) }
        try { reopened.recover(accepted) }
        catch (error: StoreException) { throw AssertionError("C3 identical snapshot rejected after $count erase(s): ${error.code}; before=$marker after=$erasedMarker",error) }
        assertEquals(marker,erasedMarker)
        assertEquals(marker,reopened.tombstone(source))
        assertNull(reopened.source(source))
        assertNull(reopened.stagedOriginal("original-c3"))
        assertEquals(0,reopened.projections().size)
        val generation=count.toLong()+1
        expect("STALE_WORK_GENERATION") { reopened.journal(run,source,1).load(run) }
        assertNull(reopened.journal(run,source,generation).load(run))
        expect("SOURCE_REMOVED") { reopened.putOriginal(source,"late-original",original) }
        val next=vectors.getJSONArray("scenarios").getJSONObject(7).getJSONArray("steps")
        for (index in 0 until next.length()) {
            val effect=next.getJSONObject(index).getJSONObject("prepared").getJSONObject("effect")
            reopened.execute(effect.toString(),"source-revoke",generation,original)
        }
        assertEquals(listOf("source-revoke"),reopened.projections().map { JSONObject(it).getString("sourceId") })
        if (legacy) {
            expect("STALE_TOMBSTONE") { reopened.recover(snapshot(4,revision)) }
            expect("SEARCH_NOT_READY") { reopened.projections() }
            assertEquals(marker,reopened.tombstone(source))
        }
    }

    fun testCorruptCacheRebuildPreservesCanonicalRowsAndOriginal() = withCase { context ->
        var store=fixtureStore(context)
        val body="CACHE RECOVERY ORIGINAL".toByteArray();store.putOriginal("source-a","original-a",body);store.close()
        val main=File(context.filesDir,"MemoedStore/main.sqlite")
        fun payloads()=SQLiteDatabase.openDatabase(main.path,null,SQLiteDatabase.OPEN_READONLY).use { db -> db.rawQuery("SELECT hex(payload) FROM records ORDER BY kind,id",null).use { c -> buildList { while(c.moveToNext()) add(c.getString(0)) } } }
        val before=payloads();val file=File(context.noBackupFilesDir,"MemoedStore/cache.sqlite")
        val corrupt=file.readBytes();"CORRUPT_CACHE_ONLY".toByteArray().copyInto(corrupt,0);file.writeBytes(corrupt)
        store=fixtureStore(context)
        assertTrue(store.stagedOriginal("original-a")!!.contentEquals(body));assertEquals(before,payloads())
        expect("SEARCH_NOT_READY") { store.projections() };store.recover(authority());assertEquals(0,store.projections().size)
    }
    fun testLostNonceLedgerRejectsWithoutDeletingOriginal() = withCase { context ->
        val store=fixtureStore(context);store.putOriginal("source-a","original-a","NONCE INPUT".toByteArray());store.close()
        val media=File(context.filesDir,"MemoedStore/Media");val before=media.listFiles()!!.associate { it.name to it.readBytes().toList() }
        SQLiteDatabase.openDatabase(File(context.noBackupFilesDir,"MemoedStore/nonce.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use { it.execSQL("DELETE FROM nonces") }
        expect("NONCE_LEDGER_MISSING") { fixtureStore(context).close() }
        assertEquals(before,media.listFiles()!!.associate { it.name to it.readBytes().toList() })
    }

    fun testC9NonceLookupRequiresBlobAtTheRecordedKeyVersion() = withCase { context ->
        val bytes="synthetic C9 original".toByteArray()
        val store=fixtureStore(context)
        store.putOriginal("source-c9","original-c9",bytes)
        val envelope=JSONObject(File(store.root,"Media").listFiles()!!.single().readText())
        val keyVersion=envelope.getInt("keyVersion")
        val nonce=android.util.Base64.decode(envelope.getString("nonce"),android.util.Base64.NO_WRAP)
        store.close()

        val ledger=File(context.noBackupFilesDir,"MemoedStore/nonce.sqlite")
        fun updateLedger(action: (SQLiteDatabase) -> Unit) {
            SQLiteDatabase.openDatabase(ledger.path,null,SQLiteDatabase.OPEN_READWRITE).use(action)
        }
        fun readOriginal() = fixtureStore(context).use { it.stagedOriginal("original-c9") }
        assertTrue(readOriginal()!!.contentEquals(bytes))
        updateLedger {
            it.execSQL("DELETE FROM nonces WHERE version=? AND nonce=?",arrayOf(keyVersion,nonce))
            it.execSQL("INSERT INTO nonces VALUES(?,?)",arrayOf(keyVersion+1,nonce))
        }
        expect("NONCE_LEDGER_MISSING") { readOriginal() }
        updateLedger { it.execSQL("INSERT INTO nonces VALUES(?,CAST(? AS TEXT))",arrayOf(keyVersion,nonce)) }
        expect("NONCE_LEDGER_MISSING") { readOriginal() }
        updateLedger { it.execSQL("INSERT INTO nonces VALUES(?,?)",arrayOf(keyVersion,nonce)) }
        assertTrue(readOriginal()!!.contentEquals(bytes))
    }

    fun testAllCoreMutationsRollbackSourceAndOutboxOnActualSQLAbort() = withCase { context ->
        val vectors=JSONObject(instrumentation.context.assets.open("store-vectors.json").bufferedReader().use { it.readText() })
        val store=fixtureStore(context);val scenarios=vectors.getJSONArray("scenarios");var faults=0
        SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use { raw ->
            for(index in 0 until scenarios.length()) {
                val scenario=scenarios.getJSONObject(index);val sourceId=scenario.getJSONObject("begin").getJSONObject("state").getJSONObject("source").getString("id");val steps=scenario.getJSONArray("steps")
                for(n in 0 until steps.length()) {
                    val step=steps.getJSONObject(n);val effect=step.getJSONObject("prepared").getJSONObject("effect")
                    if(effect.getString("kind")=="commit_source") {
                        val before=store.source(sourceId);val pending=store.pending()
                        raw.execSQL("CREATE TRIGGER owned_abort BEFORE INSERT ON records WHEN NEW.kind='outbox' BEGIN SELECT RAISE(ABORT,'all mutation TX fault'); END")
                        var rejected=false;try { store.execute(effect.toString(),sourceId,1) } catch(_:android.database.sqlite.SQLiteException) { rejected=true }
                        assertTrue("TX abort missing for "+scenario.getString("name"),rejected);assertEquals(before,store.source(sourceId));assertEquals(pending,store.pending())
                        raw.execSQL("DROP TRIGGER owned_abort");faults++
                    }
                    assertJson(step.getJSONObject("event"),JSONObject(store.execute(effect.toString(),sourceId,1,vectors.getString("originalText").toByteArray())))
                    val canaries=listOf(vectors.getString("originalText"),"수정된 합성 계획","수정된 원본 누락 합성")
                    for(directory in listOf(context.filesDir,context.noBackupFilesDir)) directory.walkTopDown().filter { it.isFile }.forEach { file ->
                        val bytes=file.readBytes().toString(Charsets.ISO_8859_1)
                        for(canary in canaries) assertFalse("plaintext in owned file "+file.name,bytes.contains(canary.toByteArray().toString(Charsets.ISO_8859_1)))
                    }
                }
            }
        }
        assertEquals(13,faults)
    }

    fun testDeleteRevokeACKOutcomeGapsSurviveRepeatedRestartPurge() = withCase { context ->
        val vectors=JSONObject(instrumentation.context.assets.open("store-vectors.json").bufferedReader().use { it.readText() });val scenarios=vectors.getJSONArray("scenarios");val cases=vectors.getJSONArray("ackLossCases")
        for(index in 0 until cases.length()) for(withOutcome in listOf(false,true)) {
            (context as CaseContext).dataset("ack-$index-$withOutcome")
            var store=fixtureStore(context);val c=cases.getJSONObject(index);val prerequisites=c.getJSONArray("prerequisites")
            for(p in 0 until prerequisites.length()) {
                val prerequisite=scenarios.getJSONObject(prerequisites.getInt(p));val sourceId=prerequisite.getJSONObject("begin").getJSONObject("state").getJSONObject("source").getString("id");val steps=prerequisite.getJSONArray("steps")
                for(n in 0 until steps.length()) store.execute(steps.getJSONObject(n).getJSONObject("prepared").getJSONObject("effect").toString(),sourceId,1,vectors.getString("originalText").toByteArray())
            }
            val scenario=scenarios.getJSONObject(c.getInt("scenarioIndex"));val run=scenario.getString("name");val sourceId=scenario.getJSONObject("begin").getJSONObject("state").getJSONObject("source").getString("id");val steps=scenario.getJSONArray("steps");val stop=c.getInt("stepIndex")
            var journal=store.journal(run,sourceId,1);assertTrue(journal.commit(0,scenario.getJSONObject("begin").toString()))
            for(n in 0..stop) {
                val step=steps.getJSONObject(n);val prepared=step.getJSONObject("prepared");val effect=prepared.getJSONObject("effect");val revision=prepared.getJSONObject("state").getLong("revision");val prior=JSONObject(journal.load(run)!!).getJSONObject("state").getLong("revision")
                if(prior!=revision) assertTrue(journal.commit(prior,prepared.toString()))
                assertTrue(journal.claim(effect.getString("id"),revision));val event=store.execute(effect.toString(),sourceId,1)
                if(n<stop||withOutcome) journal.recordOutcome(effect.toString(),event)
                if(n<stop) assertTrue(journal.commit(revision,step.getJSONObject("next").toString()))
            }
            store.close();store=fixtureStore(context);store.recover(authority());store.recover(authority());journal=store.journal(run,sourceId,1)
            val stopped=steps.getJSONObject(stop);val effect=stopped.getJSONObject("prepared").getJSONObject("effect");val revision=stopped.getJSONObject("prepared").getJSONObject("state").getLong("revision")
            assertFalse(journal.claim(effect.getString("id"),revision));val outcome=journal.loadOutcome(effect.getString("id"),effect.getString("kind"))
            if(withOutcome) assertJson(stopped.getJSONObject("event"),JSONObject(outcome!!)) else assertNull(outcome)
            val restored=c.getJSONObject("restored");val prepared=c.getJSONObject("prepared")
            assertTrue(journal.commit(revision,restored.toString()));assertTrue(journal.commit(restored.getJSONObject("state").getLong("revision"),prepared.toString()))
            val query=prepared.getJSONObject("effect");val queryRevision=prepared.getJSONObject("state").getLong("revision")
            assertTrue(journal.claim(query.getString("id"),queryRevision));val event=store.execute(query.toString(),sourceId,1);assertJson(c.getJSONObject("event"),JSONObject(event))
            journal.recordOutcome(query.toString(),event);assertTrue(journal.commit(queryRevision,c.getJSONObject("next").toString()))
            assertNull(store.stagedOriginal(if(sourceId=="source-synthetic") "original-synthetic" else "original-revoke"));store.close()
        }
    }

    fun testInvalidAuthorityAndStoreIdFailBeforeRecoveryPoisonOrKeyFactory() = withCase { context ->
        val store=fixtureStore(context);store.putOriginal("source-a","original-a","INVALID META ORIGINAL".toByteArray())
        val invalid=JSONObject(authority(3)).put("tombstones",JSONArray().put(obj("sourceId" to "bad","sourceEpoch" to 0,"rowRevision" to 1)))
        expect("INVALID_REVISION") { store.recover(invalid.toString()) }
        SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READONLY).use { db -> db.rawQuery("SELECT count(*) FROM meta WHERE k='recoverySequence'",null).use { it.moveToFirst();assertEquals(0,it.getInt(0)) } }
        store.close();val media=File(context.filesDir,"MemoedStore/Media");val before=media.listFiles()!!.associate { it.name to it.readBytes().toList() }
        SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use { it.execSQL("UPDATE meta SET v='../outside' WHERE k='storeID'") }
        val providers=(context as CaseContext).providers.size
        expect("INVALID_STORE_ID") { fixtureStore(context).close() };assertEquals(providers,context.providers.size)
        assertEquals(before,media.listFiles()!!.associate { it.name to it.readBytes().toList() })
    }

    fun testAuthorityRawTypesCannotMutateWatermarksOrPurgeBeforeValidation() = withCase { context ->
        val cases=listOf(
            Triple("sequence_fraction","owner-synthetic",obj("sequence" to 100.5)),
            Triple("sequence_string","owner-synthetic",obj("sequence" to "100")),
            Triple("confirmed_string","owner-synthetic",obj("confirmed" to "true")),
            Triple("schema_fraction","owner-synthetic",obj("schemaVersion" to 1.5)),
            Triple("schema_string","owner-synthetic",obj("schemaVersion" to "1")),
            Triple("policy_fraction","owner-synthetic",obj("policyVersion" to 1.5)),
            Triple("policy_string","owner-synthetic",obj("policyVersion" to "1")),
            Triple("owner_number","123",obj("ownerId" to 123)),
            Triple("owner_boolean","true",obj("ownerId" to true)),
            Triple("owner_null","null",obj("ownerId" to JSONObject.NULL)),
            Triple("source_number","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to 123,"sourceEpoch" to 4,"rowRevision" to 2)))),
            Triple("epoch_fraction","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to "source-synthetic","sourceEpoch" to 4.5,"rowRevision" to 2)))),
            Triple("epoch_string","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to "source-synthetic","sourceEpoch" to "4","rowRevision" to 2)))),
            Triple("row_fraction","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to "source-synthetic","sourceEpoch" to 4,"rowRevision" to 2.5)))),
            Triple("row_string","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to "source-synthetic","sourceEpoch" to 4,"rowRevision" to "2")))),
            Triple("row_null","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to "source-synthetic","sourceEpoch" to 4,"rowRevision" to JSONObject.NULL)))),
            Triple("row_boolean","owner-synthetic",obj("tombstones" to JSONArray().put(obj("sourceId" to "source-synthetic","sourceEpoch" to 4,"rowRevision" to true))))
        )
        val vectors=JSONObject(instrumentation.context.assets.open("store-vectors.json").bufferedReader().use { it.readText() });val observations=JSONArray()
        for((index,c) in cases.withIndex()) {
            val (label,owner,patch)=c;(context as CaseContext).dataset("authority-$index")
            val store=fixtureStore(context,owner)
            try {
                if(owner=="owner-synthetic") {
                    val steps=vectors.getJSONArray("scenarios").getJSONObject(0).getJSONArray("steps")
                    for(n in 0 until steps.length()) store.execute(steps.getJSONObject(n).getJSONObject("prepared").getJSONObject("effect").toString(),"source-synthetic",1,vectors.getString("originalText").toByteArray())
                }
                val baseline=JSONObject(authority(2)).put("ownerId",owner);store.recover(baseline.toString())
                fun watermarks(): Map<String,String> = SQLiteDatabase.openDatabase(File(context.filesDir,"MemoedStore/main.sqlite").path,null,SQLiteDatabase.OPEN_READONLY).use { db ->
                    db.rawQuery("SELECT k,v FROM meta WHERE k IN ('sequence','recoverySequence','authorityDigest','recoveryDigest') ORDER BY k",null).use { cursor -> buildMap { while(cursor.moveToNext()) put(cursor.getString(0),cursor.getString(1)) } }
                }
                val before=watermarks();val invalid=JSONObject(authority(100)).put("ownerId",owner);patch.keys().forEach { invalid.put(it,patch.get(it)) }
                var rejected=false
                try { store.recover(invalid.toString()) } catch(_:StoreException) { rejected=true } catch(_:org.json.JSONException) { rejected=true }
                val unchanged=watermarks()==before
                val originalIntact=owner!="owner-synthetic"||try { store.original("source-synthetic").contentEquals(vectors.getString("originalText").toByteArray()) } catch(_:StoreException) { false }
                var lowerAccepted=false
                try { store.recover(JSONObject(authority(3)).put("ownerId",owner).toString());lowerAccepted=true } catch(_:StoreException) {}
                var absentDefaultAccepted=false
                try {
                    store.recover(JSONObject(authority(4)).put("ownerId",owner).put("tombstones",JSONArray().put(obj("sourceId" to "absent-row","sourceEpoch" to 1))).toString())
                    absentDefaultAccepted=JSONObject(store.tombstone("absent-row")!!).getLong("rowRevision")==1L
                } catch(_:StoreException) {}
                observations.put(obj("case" to label,"rejected" to rejected,"watermarksUnchanged" to unchanged,"lowerSequenceAccepted" to lowerAccepted,"missingOptionalRowDefaultsToOne" to absentDefaultAccepted,"originalIntact" to originalIntact))
            } finally { store.close() }
        }
        val report=File(instrumentation.targetContext.noBackupFilesDir,"m101-authority-coercion.jsonl");report.appendText(obj("cases" to observations).toString()+"\n")
        val failures=(0 until observations.length()).map { observations.getJSONObject(it) }.filter { o -> listOf("rejected","watermarksUnchanged","lowerSequenceAccepted","missingOptionalRowDefaultsToOne","originalIntact").any { !o.getBoolean(it) } }
        assertEquals("Raw authority coercion or prevalidation mutation: "+JSONArray(failures),0,failures.size)
    }


    fun testC4OriginalMetadataStableAndProtectionRepairedOnReopen() = withCase { context ->
        val store=fixtureStore(context)
        val original="synthetic C4 original".toByteArray()
        store.putOriginal("source-media-c4","original-c4",original)
        val blob=File(store.root,"Media").listFiles()!!.single()
        val initial=android.system.Os.lstat(blob.path)
        assertEquals(0x180,initial.st_mode and 0x1ff)
        // API 26 exposes ctime in whole seconds, so cross a timestamp boundary.
        android.os.SystemClock.sleep(1_100)
        assertNull(store.source("unrelated-c4"))
        val run="journal-c4"
        val payload=obj("state" to obj("revision" to 1,"source" to obj("id" to "unrelated-c4"),"spec" to obj("runId" to run,"ownerId" to "owner-synthetic"))).toString()
        assertTrue(store.journal(run,"unrelated-c4",1).commit(0,payload))
        store.recover(authority(2,16))
        val after=android.system.Os.lstat(blob.path)
        assertEquals("unrelated operations rewrote the original's file metadata",initial.st_ctime,after.st_ctime)
        assertTrue(store.stagedOriginal("original-c4")!!.contentEquals(original))
        store.close()

        android.system.Os.chmod(blob.path,0x1a4)
        val reopened=fixtureStore(context)
        assertEquals(0x180,android.system.Os.lstat(blob.path).st_mode and 0x1ff)
        val privateRoot=File(context.noBackupFilesDir,"MemoedStore")
        fun checkDatabases() {
            assertEquals(0x1c0,android.system.Os.lstat(reopened.root.path).st_mode and 0x1ff)
            assertEquals(0x1c0,android.system.Os.lstat(privateRoot.path).st_mode and 0x1ff)
            for (file in listOf(File(reopened.root,"main.sqlite"),File(privateRoot,"cache.sqlite"),File(privateRoot,"nonce.sqlite"))) {
                for (suffix in listOf("","-wal","-shm")) {
                    val path=file.path+suffix
                    assertEquals(file.name+suffix,0x180,android.system.Os.lstat(path).st_mode and 0x1ff)
                }
            }
        }
        checkDatabases()
        reopened.deleteAll()
        assertFalse(blob.exists())
        checkDatabases()
    }

    fun testC4ReopenRepairsExistingCacheBeforeSQLiteOpen() = withCase { context ->
        fixtureStore(context).close()
        val cache=File(context.noBackupFilesDir,"MemoedStore/cache.sqlite")
        val inode=android.system.Os.stat(cache.path).st_ino
        // The old multi-step protection could stop between removing and restoring access.
        android.system.Os.chmod(cache.path,0)
        assertEquals(0,android.system.Os.stat(cache.path).st_mode and 0x1ff)

        val reopened=fixtureStore(context)
        val repaired=android.system.Os.stat(cache.path)
        assertEquals(inode,repaired.st_ino)
        assertEquals(0x180,repaired.st_mode and 0x1ff)
        reopened.recover(authority())
    }

    fun testC4UnrelatedMissingTempCannotHideCommitResultOrActionError() = withCase { context ->
        val store=fixtureStore(context)
        val source="source-c4";val run="journal-c4"
        val payload=obj("state" to obj("revision" to 1,"source" to obj("id" to source),"spec" to obj("runId" to run,"ownerId" to "owner-synthetic"))).toString()
        val orphan=File(store.root,"Media/owned-disappeared-c4.tmp")
        android.system.Os.symlink(File(store.root,"Media/absent-target").path,orphan.path)
        expect("STALE_WORK_GENERATION") { store.journal(run,source,9).commit(0,payload) }
        val journal=store.journal(run,source,1)
        assertTrue(journal.commit(0,payload))
        assertNotNull(journal.load(run))
        assertFalse(journal.commit(0,payload))
        store.recover(authority(2))
        assertFalse(java.nio.file.Files.exists(orphan.toPath(),java.nio.file.LinkOption.NOFOLLOW_LINKS))
    }

    private fun applySecondSearchCorrection(store: ProtectedStore, sourceId: String) {
        fun result(operation: String, input: JSONObject): JSONObject =
            JSONObject(core(input.put("schemaVersion",1).put("operation",operation).toString())).getJSONObject("result")
        val clock="store-fixture-clock"
        val source=JSONObject(store.source(sourceId)!!)
        val mutation=obj("type" to "correct_text","source" to source,"body" to "최신 합성 일정","recordedAtMs" to 1794691000006L)
        var state=result("source_begin",obj("spec" to obj("runId" to "correct-twice","clockDomain" to clock,
            "startedAtMs" to 10,"stopAtMs" to 1000,"mutation" to mutation))).getJSONObject("state")
        fun fields()=obj("state" to state,"expectedRevision" to state.getLong("revision"),"nowMs" to 20,
            "clockDomain" to clock,"authority" to JSONObject(store.authority(sourceId,3,20)))
        for(kind in listOf("commit_source","apply_index")){
            val prepared=result("source_prepare_effect",fields())
            val effect=prepared.getJSONObject("effect")
            assertEquals(kind,effect.getString("kind"))
            state=prepared.getJSONObject("state")
            val event=JSONObject(store.execute(effect.toString(),sourceId,store.generation()))
            state=result("source_advance",fields().put("event",event)).getJSONObject("state")
        }
    }

    private fun restoreLayer(store: ProtectedStore, row: JSONObject) {
        SQLiteDatabase.openDatabase(File(store.root,"main.sqlite").path,null,SQLiteDatabase.OPEN_READWRITE).use {
            it.execSQL("INSERT OR REPLACE INTO records VALUES(?,?,?,?,?,?,?)",arrayOf(row.getString("kind"),
                row.getString("id"),row.getString("sourceId"),row.getLong("rowRevision"),row.getLong("generation"),
                row.getInt("keyVersion"),row.toString().toByteArray()))
        }
    }

    fun testRestoredOldCorrectionCannotBecomeLatestProtectedSearch() = withCase { context ->
        val store=fixtureStore(context)
        val fixture=vectors()
        val sourceId="source-synthetic"
        store.recover(authority())
        indexScenario(store,0,fixture)
        indexScenario(store,1,fixture)
        val older=store.stored("correction",sourceId)!!
        assertEquals(2L,older.getLong("rowRevision"))
        applySecondSearchCorrection(store,sourceId)
        val latest=searchResult(store,"최신",sourceId).getJSONArray("cards").getJSONObject(0)
        assertEquals(3L,latest.getJSONObject("version").getLong("rowRevision"))
        assertEquals(2L,latest.getLong("correctionRevision"))

        restoreLayer(store,older)
        val replay=runCatching { JSONObject(store.projectionIndex().search(searchSpec("계획",sourceId),::core)) }
        val cards=replay.getOrNull()?.optJSONObject("result")?.optJSONArray("cards")
        assertEquals("Restored correction appeared in protected search: $cards","RECORD_BINDING_FAILED",(replay.exceptionOrNull() as? StoreException)?.code)
        expect("RECORD_BINDING_FAILED") { store.source(sourceId) }

        val deletion=JSONObject(authority(1)).put("tombstones",JSONArray().put(obj("sourceId" to sourceId,"sourceEpoch" to 4)))
        store.recover(deletion.toString())
        assertEquals(4L,JSONObject(store.tombstone(sourceId)!!).getLong("sourceEpoch"))
        assertNull(store.stored("correction",sourceId))
        assertNull(store.stored("media","original-synthetic"))
        assertEquals("no_matches",JSONObject(store.projectionIndex().search(searchSpec("계획",sourceId),::core))
            .getJSONObject("result").getString("status"))
    }

    fun testFullEraseUsesSourceMetadataWhenInterpretationIsUnreadable() = withCase { context ->
        val store=fixtureStore(context)
        val sourceId="source-synthetic"
        store.recover(authority())
        indexScenario(store,0,vectors())
        val layer=store.stored("interpretation",sourceId)!!
        val flag=android.util.Base64.NO_WRAP
        val ciphertext=android.util.Base64.decode(layer.getString("ciphertext"),flag)
        ciphertext[0]=(ciphertext[0].toInt() xor 1).toByte()
        restoreLayer(store,layer.put("ciphertext",android.util.Base64.encodeToString(ciphertext,flag)))
        expect("PAYLOAD_AUTHENTICATION_FAILED") { store.source(sourceId) }
        assertEquals(2L,store.deleteAll())
        assertNull(store.source(sourceId))
        assertNull(store.stored("interpretation",sourceId))
        assertEquals(4L,JSONObject(store.tombstone(sourceId)!!).getLong("sourceEpoch"))
    }

    fun testPreparedDeletionWithStaleLayerKeepsDurableJournalUsable() = withCase { context ->
        val store=fixtureStore(context)
        val sourceId="source-synthetic"
        val fixture=vectors()
        store.recover(authority())
        indexScenario(store,0,fixture)
        indexScenario(store,1,fixture)
        val older=store.stored("correction",sourceId)!!
        indexScenario(store,2,fixture)
        indexScenario(store,3,fixture)
        val scenario=fixture.getJSONArray("scenarios").getJSONObject(4)
        val journal=store.journal("delete-a",sourceId,store.generation())
        assertTrue(journal.commit(0,scenario.getJSONObject("begin").toString()))
        restoreLayer(store,older)
        expect("RECORD_BINDING_FAILED") { store.source(sourceId) }
        expect("RECORD_BINDING_FAILED") { store.original(sourceId) }
        expect("RECORD_BINDING_FAILED") { store.projectionIndex().search(searchSpec("계획",sourceId),::core) }

        val steps=scenario.getJSONArray("steps")
        for(index in 0 until steps.length()){
            val saved=try{journal.load("delete-a")}catch(error: StoreException){
                throw AssertionError("Prepared deletion blocked by stale layer in durable Journal.load",error)
            }
            val previous=JSONObject(saved!!).getJSONObject("state").getLong("revision")
            val step=steps.getJSONObject(index)
            val prepared=step.getJSONObject("prepared")
            val revision=prepared.getJSONObject("state").getLong("revision")
            val effect=prepared.getJSONObject("effect")
            val id=effect.getString("id")
            assertTrue(journal.commit(previous,prepared.toString()))
            assertTrue(journal.claim(id,revision))
            assertFalse(journal.claim(id,revision))
            val event=store.execute(effect.toString(),sourceId,store.generation())
            assertJson(step.getJSONObject("event"),JSONObject(event))
            assertJson(step.getJSONObject("event"),JSONObject(store.execute(effect.toString(),sourceId,store.generation())))
            journal.recordOutcome(effect.toString(),event)
            assertJson(step.getJSONObject("event"),JSONObject(journal.loadOutcome(id,effect.getString("kind"))!!))
            assertTrue(journal.commit(revision,step.getJSONObject("next").toString()))
        }
        expect("ORIGINAL_UNAVAILABLE") { store.original(sourceId) }
        assertNull(store.stored("media","original-synthetic"))
        assertEquals("no_matches",JSONObject(store.projectionIndex().search(searchSpec("계획",sourceId),::core))
            .getJSONObject("result").getString("status"))
    }
}
