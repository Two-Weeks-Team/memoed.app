package co.twoweeks.memoed.store

import org.json.JSONObject

@Suppress("DEPRECATION")
class LocalPreparationPlanTests : StoreFixtureTest() {
    private fun ingest(store: ProtectedStore, id: String, text: String, time: Long, reading: Boolean = false) {
        val raw = text.encodeToByteArray()
        val source = vectors().getJSONObject("source").apply {
            put("id", id)
            put("kind", if (reading) "web" else "note")
            put("isSample", false)
            put("recordedAtMs", time)
            put("firstObservedAtMs", time)
            getJSONObject("original").apply {
                put("handle", id)
                put("sha256", hash(raw))
                put("bytes", raw.size)
            }
            getJSONObject("content").apply {
                put("purpose", if (reading) "reference" else "own_record")
                put("body", text)
                put("originalSha256", hash(raw))
                getJSONObject("anchor").put("endByte", raw.size)
            }
        }
        runSourceFixture(store, "ingest-$id", obj("type" to "ingest", "source" to source), raw)
    }

    private fun source(store: ProtectedStore, id: String) = JSONObject(checkNotNull(store.source(id)))

    private fun selection(store: ProtectedStore, id: String) =
        ProtectedStore.PreparationSourceSelection(id, checkNotNull(version(source(store, id))).toString())

    private fun change(store: ProtectedStore, id: String, action: String, text: String? = null) {
        val record = source(store, id)
        val mutation = obj("type" to action, "source" to record, "recordedAtMs" to record.getLong("recordedAtMs") + 1)
        if (text != null) mutation.put("body", text)
        runSourceFixture(store, "$action-$id", mutation)
    }

    fun testPlansRequireReadyStore() = withCase { context ->
        val store = fixtureStore(context)
        expect("SEARCH_NOT_READY") { store.localPreparationPlans() }
        store.recover(authority())
        assertTrue(store.localPreparationPlans().isEmpty())
    }

    fun testThreePlansIndependentInvalidationSingleItemAckAndOriginalPreserved() = withCase { context ->
        val store = fixtureStore(context)
        store.recover(authority())
        val original = "Dawn at the harbor."
        ingest(store, "harbor", original, 1_000)
        ingest(store, "boat", "Take the ferry.", 2_000)
        ingest(store, "guide", "A guide to the coast.", 3_000, reading = true)
        ingest(store, "weather", "Watch the tide.", 4_000)
        val generation = store.generation()
        val harbor = selection(store, "harbor")
        val boat = selection(store, "boat")
        val guide = selection(store, "guide")
        store.recordLocalPreparation("harbor", generation, harbor.expectedVersion)
        store.recordLocalPreparation("weather", generation, selection(store, "weather").expectedVersion)
        assertEquals(setOf("harbor", "weather"), store.localPreparationSources().map { JSONObject(it).getString("id") }.toSet())
        store.createLocalPreparationPlan("walk", "Morning walk", "", 1_000, listOf(harbor, boat), generation)
        store.createLocalPreparationPlan("talk", "Coast talk", "", 2_000, listOf(harbor, guide), generation)
        store.createLocalPreparationPlan("book", "Reading", "", 3_000, listOf(guide), generation)
        store.updateLocalPreparationPlan("book", "Reading list", "Only the guide", generation)
        fun plans() = store.localPreparationPlans().associateBy { it.id }

        change(store, "harbor", "correct_text", "At the inlet.")
        change(store, "boat", "correct_text", "Take the train.")
        val corrected = plans()
        assertEquals(listOf("harbor", "boat"), corrected.getValue("walk").changedSourceIds)
        assertEquals(listOf("harbor"), corrected.getValue("talk").changedSourceIds)
        assertEquals(0, corrected.getValue("book").needsReviewCount)
        expect("STALE_PREPARATION") {
            store.acknowledgeLocalPreparationSource("walk", "harbor", harbor.expectedVersion, generation)
        }
        fun acknowledgeWalk(id: String) {
            store.acknowledgeLocalPreparationSource("walk", id, selection(store, id).expectedVersion, generation)
        }
        acknowledgeWalk("harbor")
        assertEquals(listOf("boat"), plans().getValue("walk").changedSourceIds)
        assertEquals(listOf("harbor"), plans().getValue("talk").changedSourceIds)
        acknowledgeWalk("boat")
        assertEquals(0, plans().getValue("walk").needsReviewCount)

        change(store, "guide", "revoke")
        val revoked = plans()
        assertEquals(0, revoked.getValue("walk").missingCount)
        assertEquals(1, revoked.getValue("talk").missingCount)
        assertEquals(1, revoked.getValue("book").missingCount)
        assertFalse("guide" in revoked.getValue("talk").sourceIds)
        store.pruneUnavailableLocalPreparationSources("book", generation)
        assertEquals(0, plans().getValue("book").missingCount)
        assertEquals(1, plans().getValue("talk").missingCount)
        assertEquals(original, store.original("harbor").decodeToString())
        store.rotateKey()
        store.close()

        val reopened = fixtureStore(context)
        reopened.recover(authority())
        val saved = reopened.localPreparationPlans().associateBy { it.id }
        assertEquals(3, saved.size)
        assertEquals("Reading list", saved.getValue("book").title)
        assertEquals(listOf("harbor"), saved.getValue("talk").changedSourceIds)
        assertEquals(listOf("weather"), reopened.localPreparationSources().map { JSONObject(it).getString("id") })
        reopened.deleteLocalPreparationPlan("walk", reopened.generation())
        assertEquals(2, reopened.localPreparationPlans().size)
        assertEquals(original, reopened.original("harbor").decodeToString())
    }

    fun testScopedLocalSourceWindowAndPage() = withCase { context ->
        val store = fixtureStore(context)
        store.recover(authority())
        ingest(store, "morning", "Morning note", 1_000)
        ingest(store, "reading", "A coastal guide", 2_000, reading = true)
        ingest(store, "evening", "Evening note", 3_000)
        val expected = mapOf(
            ProtectedStore.LocalSourceScope.ALL to listOf("evening", "reading", "morning"),
            ProtectedStore.LocalSourceScope.MINE to listOf("evening", "morning"),
            ProtectedStore.LocalSourceScope.SAVED to listOf("reading"),
        )
        for ((scope, ids) in expected) {
            assertEquals(ids, store.localSourceWindow(scope).ids)
            assertEquals(ids, store.localSourcePage(after = null, scope = scope).sources.map { it.getString("id") })
        }
    }

    fun testOpenQuestionAudioRoundTrip() = withCase { context ->
        val store = fixtureStore(context)
        store.recover(authority())
        val generation = store.generation()
        val runId = "harbor-question"
        val audio = ByteArray(320_044) { index -> (index % 127).toByte() }
        val spec = obj("kind" to "ptt_goal", "runId" to runId, "ownerId" to store.ownerId,
            "lease" to obj("generation" to generation))
        val initial = obj("state" to obj("spec" to spec, "revision" to 1))
        assertNull(store.openQuestionAudio(runId, generation))
        assertTrue(store.questionJournal(runId, generation).commit(0, initial.toString(), initialAudio = audio))
        store.close()
        val reopened = fixtureStore(context)
        reopened.recover(authority())
        val restored = checkNotNull(reopened.openQuestionAudio(runId, reopened.generation()))
        try {
            assertTrue(audio.contentEquals(restored))
        } finally {
            restored.fill(0)
        }
    }
}
