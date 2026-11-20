package example.memoed

import co.twoweeks.memoed.store.ContextPngResolution
import co.twoweeks.memoed.store.ContextWavResolution
import co.twoweeks.memoed.store.PhotoOriginalResolution
import co.twoweeks.memoed.store.ProtectedStore
import co.twoweeks.memoed.store.SourceJournal
import co.twoweeks.memoed.store.VideoOriginalResolution
import org.json.JSONObject
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

class MemoedStoreJournal(private val journal: SourceJournal) : MemoedJournal {
    override suspend fun commit(expectedRevision: Long,result: String)=journal.commit(expectedRevision,result)
    override suspend fun claim(effectId: String,expectedRevision: Long)=journal.claim(effectId,expectedRevision)
    override suspend fun recordOutcome(effect: String,event: String)=journal.recordOutcome(effect,event)
    override suspend fun load(runId: String)=journal.load(runId)
    override suspend fun loadOutcome(effectId: String,kind: String)=journal.loadOutcome(effectId,kind)
}
class MemoedSourceStorePorts(private val store: ProtectedStore,private val sourceId: String,private val generation: Long,
    private val missingSourceEpoch: Long,private val clock: () -> Long,private val original: suspend (String) -> ByteArray?) : MemoedPorts {
    override suspend fun authority(): String {
        return store.authority(sourceId,missingSourceEpoch,clock())
    }
    override suspend fun execute(effect: String,context: MemoedExecutionContext): String {
        currentCoroutineContext().ensureActive()
        val e=JSONObject(effect)
        val bytes=if(e.getString("kind")=="stage_original") original(e.getJSONObject("original").getString("handle")) else null
        currentCoroutineContext().ensureActive()
        return store.execute(effect,sourceId,generation,bytes)
    }
}

/** Collection ports for the protected Store. Start the Collection with
 * [co.twoweeks.memoed.store.AndroidContextMemberBytesLimit] as the spec's `memberBytesLimit`. */
class MemoedCollectionStorePorts(private val store: ProtectedStore, private val contextId: String,
    private val generation: Long, private val acquisition: MemoedPorts,
    private val original: suspend (String) -> ByteArray?) : MemoedPorts {
    constructor(store: ProtectedStore, contextId: String, generation: Long, acquisition: MemoedPorts) :
        this(store, contextId, generation, acquisition, { null })

    override suspend fun authority(): String = acquisition.authority()

    override suspend fun execute(effect: String, context: MemoedExecutionContext): String {
        if (JSONObject(effect).getString("kind") != "store_context") return acquisition.execute(effect, context)
        val operation = currentCoroutineContext()
        return store.storeContext(effect, contextId, generation, ::processStoreCore, { operation.ensureActive() }, original)
    }
}

private fun processStoreCore(request: String): String = MemoedCore.process(request.toByteArray()).decodeToString()

/** Search the protected Store and return the same snapshot's original access with successful cards. */
fun ProtectedStore.searchSources(spec: String): String = searchSources(spec, ::processStoreCore)

/** Open the JPEG selected by a card and its original access from [searchSources]. */
fun ProtectedStore.openPhotoOriginal(access: String, card: String): PhotoOriginalResolution =
    openPhotoOriginal(access, card, ::processStoreCore)

/** Open the MP4 at the verified presentation timestamp selected by [searchSources]. */
fun ProtectedStore.openVideoOriginal(access: String, card: String): VideoOriginalResolution =
    openVideoOriginal(access, card, ::processStoreCore)

/** Verify the text anchor selected by [searchSources] against its exact protected original. */
fun ProtectedStore.openTextOriginal(access: String, card: String): String = resolveTextOriginal(access, card, ::processStoreCore) {
    request, original -> MemoedCore.processOriginal(request.toByteArray(), original).decodeToString()
}

/** Open the acquired ContextSet WAV and interval selected by [searchSources]. */
fun ProtectedStore.openContextWavOriginal(access: String, card: String): ContextWavResolution =
    openContextWavOriginal(access, card, ::processStoreCore) { request, original ->
        MemoedCore.processOriginal(request.toByteArray(), original).decodeToString()
    }

/** Open the acquired ContextSet PNG, screen selection and raster rectangle selected by [searchSources]. */
fun ProtectedStore.openContextPngOriginal(access: String, card: String): ContextPngResolution =
    openContextPngOriginal(access, card, ::processStoreCore) { request, original ->
        MemoedCore.processOriginal(request.toByteArray(), original).decodeToString()
    }

/** Open the admitted ContextSet observation selected by [searchSources]. */
fun ProtectedStore.openContextEventOriginal(access: String, card: String): String =
    openContextEventOriginal(access, card, ::processStoreCore)
