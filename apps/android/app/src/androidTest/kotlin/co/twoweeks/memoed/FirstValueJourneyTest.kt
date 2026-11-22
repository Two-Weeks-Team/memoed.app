package co.twoweeks.memoed

import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.os.SystemClock
import android.test.InstrumentationTestCase
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.TextView
import co.twoweeks.memoed.store.ProtectedStore
import example.memoed.MemoedCore
import example.memoed.MemoedEngine
import example.memoed.MemoedRuntime
import example.memoed.MemoedSourceStorePorts
import example.memoed.MemoedStoreJournal
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.MessageDigest
import java.util.UUID

@Suppress("DEPRECATION")
class FirstValueJourneyTest : InstrumentationTestCase() {
    fun testProductUsesItsOwnInstallNamespace() {
        val context = instrumentation.targetContext

        assertEquals("co.twoweeks.memoedagent.debug", context.packageName)
        assertNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
    }

    fun testNoteSearchAndOriginalSurviveStoreReopen() = runBlocking {
        withStoreFixture { context -> checkStoreReopen(context) }
    }

    private suspend fun checkStoreReopen(context: Context) {
        val token = "memoed" + UUID.randomUUID().toString().take(8)
        val body = "합성 메모 🏖️ é $token"
        val id = UUID.randomUUID()
        AppServices.open(context).use { services ->
            assertEquals(id.toString(), services.saveNote(body, id = id))
        }
        AppServices.open(context).use { services ->
            val found = services.search(token).cards.single()
            assertEquals(id.toString(), found.sourceId)
            assertTrue(services.openOriginalText(found).contains(token))
        }
        ProtectedStore(context, AppServices.OWNER).use { store ->
            assertEquals(body, store.original(id.toString()).decodeToString())
        }
    }

    fun testCorrectionInvalidatesOnlyDependentPreparation() = runBlocking {
        withStoreFixture { context -> checkCorrection(context) }
    }

    private suspend fun checkCorrection(context: Context) {
        val token = UUID.randomUUID().toString().take(8)
        val recordTerm = "record" + token
        val referenceTerm = "reference" + token
        val correctedTerm = "corrected" + token
        val original = "합성 기록 🏖️ $recordTerm"
        val reference = "합성 참고 e\u0301 $referenceTerm"
        val recordId: String
        val referenceId: String
        AppServices.open(context).use { services ->
            recordId = services.saveNote(original)
            referenceId = services.saveNote(reference, reference = true)
            val record = services.search(recordTerm).cards.single()
            val excerpt = services.search(referenceTerm).cards.single()
            assertEquals("own_record", record.purpose)
            assertEquals("reference", excerpt.purpose)
            services.prepare(record)
            services.prepare(excerpt)
            assertEquals(setOf(recordId, referenceId), services.preparations().map { it.sourceId }.toSet())
            services.correct(record, "합성 정정 $correctedTerm")
            assertTrue(runCatching { services.prepare(record) }.isFailure)
            assertEquals(listOf(referenceId), services.preparations().map { it.sourceId })
            assertEquals(recordId, services.search(correctedTerm).cards.single().sourceId)
        }
        AppServices.open(context).use { services ->
            assertEquals(listOf(referenceId), services.preparations().map { it.sourceId })
            assertTrue(services.search(referenceTerm).cards.single().excerpt.contains(referenceTerm))
        }
        ProtectedStore(context, AppServices.OWNER).use { store ->
            assertEquals(original, store.original(recordId).decodeToString())
            assertEquals(reference, store.original(referenceId).decodeToString())
        }
    }

    fun testDraftSurvivesActivityRecreation() {
        val context = instrumentation.targetContext
        val launch = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        val original = instrumentation.startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        val monitor = instrumentation.addMonitor(MainActivity::class.java.name, null, false)
        val body = "합성 초안 🏖️"
        val note = original.findViewById<EditText>(R.id.note_input)
        try {
            instrumentation.runOnMainSync {
                note.setText(body)
                original.recreate()
            }
            val recreated = checkNotNull(instrumentation.waitForMonitorWithTimeout(monitor, 5_000))
            assertNotSame(original, recreated)
            var restored = ""
            instrumentation.runOnMainSync {
                restored = recreated.findViewById<EditText>(R.id.note_input).text.toString()
                recreated.finish()
            }
            assertEquals(body, restored)
        } finally {
            instrumentation.removeMonitor(monitor)
        }
    }

    fun testStagedTextResumesWithoutReplacingRun() = runBlocking {
        withStoreFixture { context ->
            val body = "memoedstaged" + UUID.randomUUID().toString().take(8)
            val stage = stageCapture(context, body, sourceCommitted = false)
            AppServices.open(context).use { services ->
                services.recoverStagedText()
                assertEquals(0, services.unresolvedTextCaptures)
                val card = services.search(body).cards.single()
                assertEquals(stage.sourceId, card.sourceId)
                assertEquals(body, services.openOriginalText(card))
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val run = checkNotNull(store.journal(stage.runId, stage.sourceId, stage.generation).load(stage.runId))
                assertTrue(JSONObject(run).getJSONObject("view").getBoolean("saved"))
            }
        }
    }

    fun testCommittedNoteRetryRebuildsMissingProjectionInTheOpenStore() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val body = "memoedindex" + UUID.randomUUID().toString().take(8)
                val stage = stageCapture(context, body, sourceCommitted = true)
                assertTrue(services.search(body).cards.isEmpty())
                assertEquals(stage.sourceId, services.saveNote(body, id = UUID.fromString(stage.sourceId)))
                assertEquals(stage.sourceId, services.search(body).cards.single().sourceId)
            }
        }
    }

    private data class InterruptedCapture(val runId: String, val sourceId: String, val generation: Long)

    private suspend fun CoroutineScope.stageCapture(context: Context, body: String, sourceCommitted: Boolean): InterruptedCapture {
        val sourceId = UUID.randomUUID().toString()
        val runId = UUID.randomUUID().toString()
        val handle = UUID.randomUUID().toString()
        val bytes = body.encodeToByteArray()
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes).toHexString()
        val time = System.currentTimeMillis()
        val source = JSONObject("""
            {
              "schemaVersion":1, "id":"$sourceId", "ownerId":"device-local", "kind":"note",
              "origin":"own_capture", "isSample":false, "status":"active", "uploadStatus":"pending",
              "rowRevision":1, "contentRevision":1, "sourceEpoch":1,
              "original":{"sha256":"$digest","bytes":${bytes.size},"availability":"local","handle":"$handle"},
              "content":{"schemaVersion":1,"contentRevision":1,"purpose":"own_record","originalSha256":"$digest",
                         "body":"$body","method":"original_text","methodVersion":"utf8-v1",
                         "anchor":{"kind":"text","startByte":0,"endByte":${bytes.size}}},
              "correction":null,"sourceDeclaredAt":null,"firstObservedAtMs":$time,"recordedAtMs":$time
            }
        """.trimIndent())
        val clock = SystemClock::elapsedRealtime
        val domain = "android-boot-elapsed-v1"
        return ProtectedStore(context, AppServices.OWNER).use { store ->
            store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
            val generation = store.generation()
            val runtime = MemoedRuntime(
                core = { MemoedCore.process(it.encodeToByteArray()).decodeToString() },
                ports = MemoedSourceStorePorts(store, sourceId, generation, 1, clock) { requested ->
                    bytes.takeIf { requested == handle }
                },
                journal = MemoedStoreJournal(store.journal(runId, sourceId, generation)),
                scope = this, engine = MemoedEngine.SOURCE, clockDomain = domain, clock = clock,
            )
            val start = clock()
            runtime.start("""{"runId":"$runId","clockDomain":"$domain","startedAtMs":$start,"stopAtMs":${start + 120_000},"mutation":{"type":"ingest","source":$source}}""")
            assertTrue(runtime.step())
            assertEquals(body, store.stagedOriginal(handle)?.decodeToString())
            assertNull(store.source(sourceId))
            if (sourceCommitted) {
                assertTrue(runtime.step())
                assertNotNull(store.source(sourceId))
                assertFalse(store.hasCurrentLocalProjection(sourceId, generation))
            }
            InterruptedCapture(runId, sourceId, generation)
        }
    }

    private suspend fun withStoreFixture(test: suspend (Context) -> Unit) {
        val app = instrumentation.targetContext
        val path = File(app.filesDir, "test-store-" + UUID.randomUUID())
        val context = object : ContextWrapper(app) {
            override fun getApplicationContext(): Context = this
            override fun getFilesDir() = File(path, "files")
            override fun getNoBackupFilesDir() = File(path, "no-backup")
        }
        try {
            test(context)
        } finally {
            val database = File(context.filesDir, "MemoedStore/main.sqlite")
            if (database.isFile) {
                val storeId = SQLiteDatabase.openDatabase(database.path, null, SQLiteDatabase.OPEN_READONLY).use { db ->
                    db.rawQuery("SELECT v FROM meta WHERE k='storeID'", null).use { cursor ->
                        if (cursor.moveToFirst()) UUID.fromString(cursor.getString(0)).toString() else null
                    }
                }
                if (storeId != null) {
                    val owner = MessageDigest.getInstance("SHA-256").digest(AppServices.OWNER.encodeToByteArray()).toHexString()
                    KeyStore.getInstance("AndroidKeyStore").apply {
                        load(null)
                        deleteEntry("co.twoweeks.memoed.store.$storeId.$owner.v1")
                    }
                }
            }
            check(path.deleteRecursively()) { "Test Store cleanup failed" }
        }
    }

    fun testNativeReferenceSearchPreparationAndCorrection() {
        val context = instrumentation.targetContext
        val launch = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
        val activity = instrumentation.startActivitySync(launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        try {
            val runner = instrumentation as NavigationTestRunner
            val config = activity.resources.configuration
            runner.expectedLanguage?.let { assertEquals(it, config.locales[0].language) }
            runner.fontScale?.let { assertEquals(it, config.fontScale, 0.01f) }

            fun find(name: String): View? =
                activity.findViewById(activity.resources.getIdentifier(name, "id", context.packageName))

            fun view(name: String): View = checkNotNull(find(name)) { "Missing product control: $name" }

            fun await(description: String, check: () -> Boolean) {
                val end = SystemClock.uptimeMillis() + 5_000
                do {
                    var satisfied = false
                    instrumentation.runOnMainSync { satisfied = check() }
                    if (satisfied) return
                    SystemClock.sleep(25)
                } while (SystemClock.uptimeMillis() < end)
                fail("Timed out waiting for $description")
            }

            fun awaitText(name: String, expected: String) =
                await(name) { (find(name) as? TextView)?.text?.contains(expected) == true }

            val memoryTab = view("memory_tab")
            instrumentation.runOnMainSync { memoryTab.performClick() }
            val token = "memoed" + UUID.randomUUID().toString().take(8)
            val body = "합성 원본 🏖️ $token"
            val noteInput = view("note_input") as EditText
            val saveNote = view("save_note")
            await("local Store") { saveNote.isEnabled }
            val reference = view("note_reference")
            instrumentation.runOnMainSync {
                noteInput.setText(body)
                reference.performClick()
                saveNote.performClick()
            }
            awaitText("memory_status", activity.getString(activity.resources.getIdentifier("note_saved", "string", context.packageName)))
            instrumentation.runOnMainSync {
                (view("memory_query") as EditText).setText(token)
                view("search_memories").performClick()
            }
            awaitText("memory_result", token)
            val openOriginal = view("open_original")
            instrumentation.runOnMainSync { openOriginal.performClick() }
            awaitText("memory_original", token)

            fun click(name: String) {
                val control = view(name)
                instrumentation.runOnMainSync { control.performClick() }
            }

            fun preparationContains(search: String): Boolean {
                val list = find("preparation_list") as ViewGroup
                return list.isShown && (0 until list.childCount).any { index ->
                    (list.getChildAt(index) as? TextView)?.text?.contains(search) == true
                }
            }

            click("prepare_memory")
            await("the selected preparation") { preparationContains(token) }
            click("memory_tab")
            click("open_original")
            awaitText("memory_original", token)
            click("correct_memory")

            val revised = "revised" + UUID.randomUUID().toString().take(8)
            val correction = view("correction_input") as EditText
            instrumentation.runOnMainSync { correction.setText("합성 정정 $revised") }
            click("save_correction")
            awaitText("memory_status", activity.getString(R.string.correction_saved))
            click("preparation_tab")
            await("dependent preparation removed") { !preparationContains(token) }
            click("memory_tab")
            val query = view("memory_query") as EditText
            instrumentation.runOnMainSync { query.setText(revised) }
            click("search_memories")
            awaitText("memory_result", revised)
        } finally {
            instrumentation.runOnMainSync { activity.finish() }
        }
    }
}
