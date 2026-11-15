package dev.memoed.coreproof

import android.content.Context
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.appcheck.AppCheckProvider
import com.google.firebase.appcheck.AppCheckProviderFactory
import com.google.firebase.appcheck.AppCheckToken
import com.google.firebase.appcheck.FirebaseAppCheck
import dev.memoed.core.MemoedFirebaseSdkPort
import example.memoed.MemoedCore

/** Public AppCheckProvider backed by the RAM token pool. getToken() (the SDK's cached and
 * persisted standard path: DefaultFirebaseAppCheck -> StorageHelper SharedPreferences) always
 * fails with a fixed error; only getLimitedUseToken() returns a token, each one once. firebase-ai
 * requests limited-use tokens when the port is built with useLimitedUseAppCheckTokens=true.
 * No DebugAppCheckProviderFactory is installed; no debug secret reaches the device. */
class LimitedUseAppCheckProviderFactory(private val pool: LimitedUseTokenPool) : AppCheckProviderFactory {
    override fun create(app: FirebaseApp): AppCheckProvider = provider(pool)
    companion object {
        fun provider(pool: LimitedUseTokenPool): AppCheckProvider = object : AppCheckProvider {
            override fun getToken(): Task<AppCheckToken> {
                pool.recordStandardRefusal()
                return Tasks.forException(IllegalStateException(LimitedUseTokenPool.STANDARD_TOKEN_DISABLED))
            }
            override fun getLimitedUseToken(): Task<AppCheckToken> = when (val t = pool.take()) {
                is LimitedUseTokenPool.Take.Issued -> Tasks.forResult(MemoryToken(t.token, pool.expiresAt()))
                LimitedUseTokenPool.Take.Expired -> Tasks.forException(IllegalStateException(LimitedUseTokenPool.EXPIRED))
                LimitedUseTokenPool.Take.Exhausted -> Tasks.forException(IllegalStateException(LimitedUseTokenPool.EXHAUSTED))
            }
            override fun toString() = "LimitedUseAppCheckProvider(REDACTED)"
        }
    }
    private class MemoryToken(private val value: String, private val expires: Long) : AppCheckToken() {
        override fun getToken(): String = value
        override fun getExpireTimeMillis(): Long = expires
        override fun toString() = "AppCheckToken(REDACTED)"
    }
}

/** The unchanged SDK library port (adapters/android/sdk): measure() counts tokens for a Rust
 * measure_input effect; invoke() only generates after Core marks inputVerified=true. Cloud
 * generation is gated by a parent permit inside the port's own beforeDispatch hook. */
class FirebaseSdkBridge(
    app: FirebaseApp,
    override val sdkVersion: String,
    permits: PermitGate,
    clock: () -> Long,
    resolveMedia: suspend (String) -> ByteArray,
) : SdkBridge {
    private val port = MemoedFirebaseSdkPort(
        app = { app },
        beforeDispatch = { effect ->
            if (ProofDispatcher.needsCloud(StrictJson.parse(effect) as Map<*, *>) && !permits.request("cloud_generation")) {
                throw IllegalStateException("cloud_generation_permit_denied")
            }
        },
        useLimitedUseAppCheckTokens = true,
        sdkVersion = sdkVersion,
        clock = clock,
        resolveMedia = resolveMedia,
    )
    override val countsInsideInvoke = false
    override val measure: (suspend (String) -> String)? = { effect -> port.measure(effect) }
    override suspend fun invoke(effect: String, checkInput: suspend (String) -> String): String =
        port.invoke(effect, checkInput)
}

class FirebaseProofRunner(
    private val context: Context,
    private val clock: () -> Long = System::currentTimeMillis,
) : ProofRunner {
    override suspend fun run(config: ProofConfig, permits: PermitGate): Map<String, Any?> {
        val options = FirebaseOptions.Builder()
            .setApiKey(config.apiKey)
            .setApplicationId(config.appId)
            .setProjectId(config.projectId)
            .setGcmSenderId(config.projectNumber)
            .build()
        val pool = LimitedUseTokenPool(config.appCheckTokens, config.appCheckExpiresAtMs, clock)
        var app: FirebaseApp? = null
        var persistenceKey: String? = null
        var deleted = false
        val result: MutableMap<String, Any?> = try {
            val created = FirebaseApp.initializeApp(context, options, "memoed-proof-" + config.sessionId.replace(':', '-'))
            app = created
            persistenceKey = created.persistenceKey
            val appCheck = FirebaseAppCheck.getInstance(created)
            appCheck.installAppCheckProviderFactory(LimitedUseAppCheckProviderFactory(pool), false)
            appCheck.setTokenAutoRefreshEnabled(false)
            val core: (String) -> String = { request -> String(MemoedCore.process(request.toByteArray(Charsets.UTF_8)), Charsets.UTF_8) }
            val media = ProofMedia(java.io.File(context.cacheDir, "memoed-proof-media"))
            LinkedHashMap(ProofExecution(core, FirebaseSdkBridge(created, config.sdkVersion, permits, clock, media::resolve), permits, config, clock).execute())
        } catch (e: Exception) {
            linkedMapOf("kind" to "error", "code" to "runner_" + failureType(e))
        } finally {
            val toDelete = app
            // FirebaseApp.delete() releases the instance; it is NOT evidence that any SDK store
            // was cleared (firebase-common 23.0.0 registers no App Check lifecycle cleanup).
            if (toDelete != null) deleted = runCatching { toDelete.delete() }.isSuccess
        }
        result["sdkAppDeleted"] = deleted
        result["appCheck"] = pool.stats()
        result["appCheckStoreObservation"] = persistenceKey?.let { observeStores(it) }
        return result
    }

    /** One observation of the SDK-owned SharedPreferences files after the run. firebase-appcheck
     * 20.1.0 writes the standard token asynchronously (apply()), so "absent" at this instant is
     * not proof that nothing was or will be persisted. Names are returned without the key. */
    private fun observeStores(persistenceKey: String): Map<String, Any?> {
        val dir = java.io.File(context.applicationInfo.dataDir, "shared_prefs")
        fun exists(name: String) = java.io.File(dir, "$name.xml").exists()
        val appCheckStore = "com.google.firebase.appcheck.store.$persistenceKey"
        val heartbeatStore = "FirebaseHeartBeat$persistenceKey"
        val appCheckBefore = exists(appCheckStore)
        val heartbeatBefore = exists(heartbeatStore)
        // Cleanup of the SDK-named file via the public Context API (not a Firebase API).
        val deleteCalled = if (appCheckBefore) runCatching { context.deleteSharedPreferences(appCheckStore) }.getOrDefault(false) else false
        return linkedMapOf(
            "observedAtMs" to clock(),
            "appCheckStoreFileExistedAfterRun" to appCheckBefore,
            "appCheckStoreDeleteReturned" to deleteCalled,
            "appCheckStoreFileExistsAfterCleanup" to exists(appCheckStore),
            "heartbeatStoreFileExistsAfterRun" to heartbeatBefore,
            "interpretation" to "single observation; async SharedPreferences.apply() may write later; not a non-persistence PASS",
        )
    }
}
