package co.twoweeks.memoed

import android.content.Context
import android.content.ContextWrapper
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.graphics.Bitmap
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
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.io.File
import java.io.ByteArrayOutputStream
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
                services.recoverCaptures()
                assertEquals(0, services.unresolvedCaptures)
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

    fun testExpiredStagedTextRecoversOnceAcrossTwoRestarts() = runBlocking {
        withStoreFixture { context ->
            val note = "memoedexpirednote"
            val excerpt = "memoedexpiredreference"
            val stagedNote = stageCapture(context, note, sourceCommitted = false, expired = true)
            val stagedExcerpt = stageCapture(context, excerpt, sourceCommitted = false, expired = true, reference = true)
            repeat(2) {
                AppServices.open(context).use { services ->
                    services.recoverCaptures()
                    assertEquals(0, services.unresolvedCaptures)
                    val notes = services.search(note)
                    assertEquals(2, notes.checked)
                    val noteCard = notes.cards.single()
                    assertEquals(stagedNote.sourceId, noteCard.sourceId)
                    assertEquals("own_record", noteCard.purpose)
                    assertEquals(note, services.openOriginalText(noteCard))
                    val excerptCard = services.search(excerpt).cards.single()
                    assertEquals(stagedExcerpt.sourceId, excerptCard.sourceId)
                    assertEquals("reference", excerptCard.purpose)
                    assertEquals(excerpt, services.openOriginalText(excerptCard))
                }
                ProtectedStore(context, AppServices.OWNER).use { store ->
                    for ((stage, kind) in listOf(stagedNote to "note", stagedExcerpt to "web")) {
                        val source = JSONObject(checkNotNull(store.source(stage.sourceId)))
                        assertEquals(kind, source.getString("kind"))
                        assertEquals(stage.handle, source.getJSONObject("original").getString("handle"))
                    }
                }
            }
        }
    }

    fun testStagedPhotoResumesWithoutProviderOrReplacementRun() = runBlocking {
        withStoreFixture { context ->
            val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
            val original = ByteArrayOutputStream().use {
                assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 95, it))
                it.toByteArray()
            }
            bitmap.recycle()
            val stage = stageCapture(context, "", sourceCommitted = false, photo = original)
            repeat(2) {
                AppServices.open(context).use { services ->
                    services.recoverCaptures()
                    assertEquals(0, services.unresolvedCaptures)
                    val item = services.savedMedia().single()
                    assertEquals(stage.sourceId, item.id)
                    assertEquals(MediaKind.PHOTO, item.kind)
                    assertTrue(original.contentEquals(services.readSmallMedia(item)))
                    assertTrue(runCatching { services.openMedia(item.copy(digest = "0".repeat(64))) }.isFailure)
                    assertTrue(services.search("not a transcript").cards.isEmpty())
                }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                val run = checkNotNull(store.journal(stage.runId, stage.sourceId, stage.generation).load(stage.runId))
                assertTrue(JSONObject(run).getJSONObject("view").getBoolean("saved"))
            }
        }
    }

    fun testInterruptedRecordingFinalizesOnlyDurablePcmOnReopen() = runBlocking {
        withStoreFixture { context ->
            val first = byteArrayOf(1, 2, 3, 4)
            val last = byteArrayOf(5, 6)
            val id = AppServices.open(context).use { services ->
                val draft = services.beginRecording()
                services.appendRecording(draft, first)
                services.appendRecording(draft, last)
                services.beginRecording()
                draft.id
            }
            repeat(2) {
                AppServices.open(context).use { services ->
                    services.recoverCaptures()
                    assertEquals(0, services.unresolvedCaptures)
                    val item = services.savedMedia().single()
                    assertEquals(id, item.id)
                    assertEquals(MediaKind.AUDIO, item.kind)
                    assertTrue((recordingWavHeader(first.size + last.size) + first + last).contentEquals(services.readSmallMedia(item)))
                }
            }
        }
    }

    fun testRecordingStopsBeforeBlockedCheckpointFinishesAndSavesOnePartialOriginal() = runBlocking {
        withStoreFixture { context ->
            AppServices.open(context).use { services ->
                val draft = services.beginRecording()
                val checkpoint = CompletableDeferred<Unit>()
                val proceed = CompletableDeferred<Unit>()
                val session = RecordingSession()
                var recording = false
                var stops = 0
                var reads = 0
                val capture = async {
                    collectRecording(session, start = { recording = true }, stop = { recording = false; stops++ },
                        interrupted = { !recording }, read = { samples, count ->
                            reads++
                            samples.fill(0x1234, 0, count)
                            count
                        }) { bytes ->
                        checkpoint.complete(Unit)
                        proceed.await()
                        services.appendRecording(draft, bytes)
                    }
                }
                try {
                    withTimeout(5_000) { checkpoint.await() }
                    assertTrue(recording)
                    session.stop(interrupted = true)
                    assertFalse(recording)
                    assertFalse(capture.isCompleted)
                } finally {
                    proceed.complete(Unit)
                }
                capture.await()
                assertEquals(1, stops)
                assertEquals(10, reads)
                val result = MediaWriteResult(services.finishRecording(draft), session.wasInterrupted())
                assertEquals(R.string.recording_interrupted_saved, result.status())
                val item = services.savedMedia().single()
                val pcm = ByteArray(RECORDING_SAMPLE_RATE * 2) { if (it % 2 == 0) 0x34 else 0x12 }
                assertEquals(result.id, item.id)
                assertTrue((recordingWavHeader(pcm.size) + pcm).contentEquals(services.readSmallMedia(item)))
            }
        }
    }

    fun testRecordingCutsOffBoundaryReadAndLabelsDeviceInterruptions() = runBlocking {
        for (ending in listOf("user", "foreground", "permission", "silenced", "negative", "stopped-empty")) {
            val session = RecordingSession()
            var interrupted = false
            var reads = 0
            val captured = ByteArrayOutputStream()
            collectRecording(session, start = {}, stop = {}, interrupted = { interrupted }, read = { samples, _ ->
                reads++
                samples[0] = if (reads == 1) 0x1234 else 0x5678
                if (reads == 1) 1 else when (ending) {
                    "user" -> { session.stop(interrupted = false); 1 }
                    "foreground" -> { session.stop(interrupted = true); 1 }
                    "permission" -> throw SecurityException("permission lost")
                    "silenced" -> { interrupted = true; 1 }
                    "negative" -> -1
                    else -> { interrupted = true; 0 }
                }
            }) { captured.write(it) }
            assertTrue(ending, byteArrayOf(0x34, 0x12).contentEquals(captured.toByteArray()))
            assertEquals(ending, if (ending == "user") R.string.media_saved else R.string.recording_interrupted_saved,
                MediaWriteResult("saved", session.wasInterrupted()).status())
        }
        val empty = RecordingSession()
        collectRecording(empty, start = {}, stop = {}, interrupted = { true }, read = { _, _ -> error("unexpected read") }) {
            error("unexpected PCM")
        }
        assertEquals(R.string.recording_interrupted_empty, MediaWriteResult(null, empty.wasInterrupted()).status())
    }

    fun testTransientMicInterruptionStopsRecordingWhileCheckpointIsBlocked() = runBlocking {
        val session = RecordingSession()
        val checkpoint = CompletableDeferred<Unit>()
        val proceed = CompletableDeferred<Unit>()
        var reportInterruption: ((Boolean) -> Unit)? = null
        var silenced = false
        var stopped = 0
        var reads = 0
        val captured = ByteArrayOutputStream()
        val capture = async {
            collectRecording(session, start = {}, stop = { stopped++ }, interrupted = { silenced },
                read = { samples, count ->
                    reads++
                    samples.fill(0x1234, 0, count)
                    count
                }, observeInterruption = { report ->
                    reportInterruption = report
                    ({ reportInterruption = null })
                }) { bytes ->
                checkpoint.complete(Unit)
                proceed.await()
                captured.write(bytes)
            }
        }
        try {
            withTimeout(5_000) { checkpoint.await() }
            silenced = true
            checkNotNull(reportInterruption)(silenced)
            silenced = false
            checkNotNull(reportInterruption)(silenced)
            assertEquals(1, stopped)
            assertTrue(session.wasInterrupted())
            assertFalse(capture.isCompleted)
        } finally {
            proceed.complete(Unit)
        }
        capture.await()
        assertEquals(1, stopped)
        assertEquals(10, reads)
        assertNull(reportInterruption)
        val pcm = ByteArray(RECORDING_SAMPLE_RATE * 2) { if (it % 2 == 0) 0x34 else 0x12 }
        assertTrue(pcm.contentEquals(captured.toByteArray()))
        assertEquals(R.string.recording_interrupted_saved, MediaWriteResult("saved", session.wasInterrupted()).status())
    }

    fun testOlderUnanalyzedOriginalOpensFromMemoryList() = runBlocking {
        withStoreFixture { context ->
            val bitmap = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
            val original = ByteArrayOutputStream().use {
                assertTrue(bitmap.compress(Bitmap.CompressFormat.JPEG, 95, it))
                it.toByteArray()
            }
            bitmap.recycle()
            val stage = stageCapture(context, "", sourceCommitted = false, photo = original)
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                repeat(129) { services.saveNote("Newer synthetic note ${it + 1}") }
            }
            ProtectedStore(context, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                assertFalse(store.localSourceWindow().ids.contains(stage.sourceId))
            }
            AppServices.open(context).use { services ->
                val items = services.savedMedia()
                val item = items.single()
                assertEquals(stage.sourceId, item.id)
                var clicked: AppServices.SavedMedia? = null
                instrumentation.runOnMainSync {
                    val memory = MemoryView(context, {}, {}, { clicked = it }, { _, _, _ -> }, {},
                        {}, {}, { _, _ -> })
                    memory.showMedia(items)
                    val date = java.util.Date(item.recordedAtMs)
                    val label = context.getString(R.string.media_original_label, context.getString(item.kind.label),
                        android.text.format.DateFormat.getDateFormat(context).format(date),
                        android.text.format.DateFormat.getTimeFormat(context).format(date))
                    val candidates = ArrayList<View>()
                    memory.findViewsWithText(candidates, label, View.FIND_VIEWS_WITH_TEXT)
                    assertTrue(candidates.single().performClick())
                }
                assertEquals(item, clicked)
                assertTrue(original.contentEquals(services.readSmallMedia(checkNotNull(clicked))))
            }
        }
    }

    fun testExpiredMediaRunRetainsSourceIdentityAndOriginal() = runBlocking {
        withStoreFixture { context ->
            val original = byteArrayOf(4, 3, 2, 1)
            val stage = stageCapture(context, "", sourceCommitted = false, photo = original, expired = true)
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                assertEquals(0, services.unresolvedCaptures)
                val item = services.savedMedia().single()
                assertEquals(stage.sourceId, item.id)
                assertTrue(original.contentEquals(services.readSmallMedia(item)))
            }
        }
    }

    fun testNearLimitVideoRecoversAndReadsInBoundedChunks() = runBlocking {
        withStoreFixture { context ->
            val id = UUID.randomUUID().toString()
            val size = MAX_MEDIA_BYTES - 1
            val chunk = ByteArray(48 * 1024)
            val digest = MessageDigest.getInstance("SHA-256")
            ProtectedStore(context, AppServices.OWNER).use { store ->
                store.recover("""{"schemaVersion":1,"policyVersion":1,"ownerId":"device-local","sequence":0,"confirmed":true,"tombstones":[]}""")
                val staged = store.stageCapturedMedia(id, "video", 1) { output ->
                    for (offset in 0 until size step chunk.size) {
                        val count = minOf(chunk.size, size - offset)
                        for (i in 0 until count) chunk[i] = ((offset + i) * 31).toByte()
                        output.write(chunk, 0, count)
                        digest.update(chunk, 0, count)
                    }
                }
                assertEquals(size, staged.bytes)
            }
            AppServices.open(context).use { services ->
                services.recoverCaptures()
                assertEquals(0, services.unresolvedCaptures)
                val item = services.savedMedia().single()
                assertEquals(id, item.id)
                assertEquals(MediaKind.VIDEO, item.kind)
                assertEquals(digest.digest().toHexString(), item.digest)
                services.openMedia(item).use { reader ->
                    assertEquals(size, reader.size)
                    assertEquals(8, reader.readAt(65_532, chunk, 5, 8))
                    assertTrue((0 until 8).all { chunk[5 + it] == ((65_532 + it) * 31).toByte() })
                    for (offset in 0 until size step chunk.size) {
                        val count = minOf(chunk.size, size - offset)
                        assertEquals(count, reader.readAt(offset.toLong(), chunk, 0, chunk.size))
                        assertTrue((0 until count).all { chunk[it] == ((offset + it) * 31).toByte() })
                    }
                    assertEquals(-1, reader.readAt(size.toLong(), chunk, 0, 1))
                }
            }
        }
    }

    private fun AppServices.readSmallMedia(item: AppServices.SavedMedia): ByteArray = openMedia(item).use { reader ->
        ByteArray(reader.size).also { assertEquals(it.size, reader.readAt(0, it, 0, it.size)) }
    }

    private data class InterruptedCapture(val runId: String, val sourceId: String, val generation: Long, val handle: String)

    private suspend fun CoroutineScope.stageCapture(
        context: Context, body: String, sourceCommitted: Boolean, photo: ByteArray? = null, expired: Boolean = false,
        reference: Boolean = false,
    ): InterruptedCapture {
        val sourceId = UUID.randomUUID().toString()
        val runId = UUID.randomUUID().toString()
        val handle = UUID.randomUUID().toString()
        val bytes = photo ?: body.encodeToByteArray()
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
        if (photo != null) source.put("kind", "photo").put("origin", "unknown_import").put("content", JSONObject.NULL)
        if (reference) {
            source.put("kind", "web").put("origin", "unknown_import")
            source.getJSONObject("content").put("purpose", "reference")
        }
        val clock: () -> Long = if (expired) ({ 1L }) else SystemClock::elapsedRealtime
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
            val stop = if (expired) start + 1 else start + 120_000
            runtime.start("""{"runId":"$runId","clockDomain":"$domain","startedAtMs":$start,"stopAtMs":$stop,"mutation":{"type":"ingest","source":$source}}""")
            assertTrue(runtime.step())
            if (photo == null) assertEquals(body, store.stagedOriginal(handle)?.decodeToString())
            else assertTrue(bytes.contentEquals(checkNotNull(store.stagedOriginal(handle))))
            assertNull(store.source(sourceId))
            if (sourceCommitted) {
                assertTrue(runtime.step())
                assertNotNull(store.source(sourceId))
                assertFalse(store.hasCurrentLocalProjection(sourceId, generation))
            }
            InterruptedCapture(runId, sourceId, generation, handle)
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
