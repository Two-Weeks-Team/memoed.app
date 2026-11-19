package co.twoweeks.memoed.store

import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteException
import org.json.JSONArray
import org.json.JSONObject

/** Candidate selection over an authoritative Store snapshot with query-local FTS. */
class ProjectionIndex internal constructor(private val store: ProtectedStore) {
    fun current(): List<String> = store.projections()

    /** The host supplies the synchronous, pure Core JSON entry point. */
    fun search(specJson: String, processCore: (String) -> String): String = search(specJson, false, processCore)

    internal fun search(specJson: String, includeOriginalAccess: Boolean, processCore: (String) -> String): String {
        requireStore(specJson.length <= 65_536, "INVALID_SEARCH_SCOPE")
        val spec = JSONObject(specJson)
        requireStore(spec.opt("ownerId") == store.ownerId, "INVALID_SEARCH_SCOPE")
        val ids = spec.getJSONArray("sourceIds")
        requireStore(ids.length() <= 128, "INVALID_SEARCH_SCOPE")
        val scope = (0 until ids.length()).map {
            val id = ids.get(it) as? String ?: throw StoreException("INVALID_SEARCH_SCOPE")
            requireStore(id.length <= 128, "INVALID_SEARCH_SCOPE")
            opaque(id)
        }
        requireStore(scope.toSet().size == scope.size, "INVALID_SEARCH_SCOPE")
        val query = spec.opt("query") as? String ?: throw StoreException("INVALID_SEARCH_QUERY")
        requireStore(query.toByteArray().size <= 1024, "INVALID_SEARCH_QUERY")
        spec.put("candidateMode", "index")

        return store.withSearchSnapshot(scope) { sources, indexed, generation ->
            val groups = terms(query, processCore)
            val hits = if (groups.isEmpty() || indexed.isEmpty()) emptyList()
                else selectHits(groups, indexed, processCore)
            val result = searchBatches(spec, sources, hits, processCore)
            if (!includeOriginalAccess) result else {
                val response = JSONObject(result)
                if (response.opt("ok") == true) response.put("originalAccess", obj("ownerId" to store.ownerId, "generation" to generation))
                response.toString()
            }
        }
    }

    private fun searchBatches(
        spec: JSONObject, sources: List<JSONObject>, hits: List<JSONObject>, processCore: (String) -> String
    ): String {
        fun search(rows: List<JSONObject>, selected: List<JSONObject>): String =
            coreRequest(obj(
                "schemaVersion" to 1, "operation" to "source_search", "spec" to spec,
                "sources" to JSONArray(rows), "indexHits" to JSONArray(selected)
            ), processCore)

        if (sources.size <= 8) return search(sources, hits)
        val limit = spec.opt("limit") as? Int ?: throw StoreException("INVALID_SEARCH_LIMIT")
        requireStore(limit in 1..8, "INVALID_SEARCH_LIMIT")
        // One lineage representative per input still fits each batch. Core
        // applies the caller's limit only after ranking all representatives.
        spec.put("limit", 8)
        val hitsBySource = hits.associateBy { it.getString("sourceId") }
        val batches = JSONArray()
        for (rows in sources.chunked(8)) {
            val result = search(rows, rows.mapNotNull { hitsBySource[it.getString("id")] })
            val response = JSONObject(result)
            if (response.opt("ok") != true) return result
            batches.put(response.getJSONObject("result"))
        }
        return coreRequest(obj(
            "schemaVersion" to 1, "operation" to "source_search_merge",
            "limit" to limit, "batches" to batches
        ), processCore)
    }

    private fun coreRequest(request: JSONObject, processCore: (String) -> String): String {
        val input = request.toString()
        requireStore(input.toByteArray().size <= 4 * 1024 * 1024, "SEARCH_INPUT_TOO_LARGE")
        return processCore(input)
    }

    private fun terms(text: String, processCore: (String) -> String): List<List<String>> {
        val request = obj("schemaVersion" to 1, "operation" to "source_search_terms", "text" to text)
        val response = JSONObject(coreRequest(request, processCore))
        requireStore(response.opt("ok") == true, "SEARCH_TERMS_FAILED")
        val groups = response.getJSONArray("result")
        return (0 until groups.length()).map { row ->
            val group = groups.getJSONArray(row)
            requireStore(group.length() in 1..2, "INVALID_SEARCH_TERMS")
            (0 until group.length()).map { column ->
                val token = group.getString(column)
                requireStore(token.length == 65 && token[0] == 'm' &&
                    token.drop(1).all { it in '0'..'9' || it in 'a'..'f' }, "INVALID_SEARCH_TERMS")
                token
            }
        }
    }

    private fun selectHits(
        groups: List<List<String>>, sources: List<JSONObject>, processCore: (String) -> String
    ): List<JSONObject> = try {
        SQLiteDatabase.create(null).use { fts ->
            fts.execSQL("PRAGMA temp_store=MEMORY")
            fts.execSQL("CREATE VIRTUAL TABLE candidates USING fts4(tokens, tokenize=unicode61)")
            sources.forEachIndexed { index, source ->
                val content = source.optJSONObject("correction") ?: source.optJSONObject("content")
                if (content != null) {
                    val keys = terms(content.getString("body"), processCore).flatten().toSet()
                    fts.execSQL("INSERT INTO candidates(docid,tokens) VALUES(?,?)",
                        arrayOf<Any>(index + 1, keys.joinToString(" ")))
                }
            }
            val candidates = sources.indices.toMutableSet()
            for (group in groups) {
                // A word's forms are alternatives. Intersect postings across words
                // in Kotlin so FTS4 never interprets the user's text or Boolean syntax.
                val matched = mutableSetOf<Int>()
                for (token in group) {
                    fts.rawQuery("SELECT docid FROM candidates WHERE tokens MATCH ?", arrayOf(token)).use {
                        while (it.moveToNext()) matched.add(it.getInt(0) - 1)
                    }
                }
                candidates.retainAll(matched)
                if (candidates.isEmpty()) break
            }
            candidates.map { index ->
                val source = sources[index]
                obj("sourceId" to source.getString("id"), "version" to version(source))
            }
        }
    } catch (_: SQLiteException) {
        throw StoreException("SEARCH_ENGINE_FAILED")
    }
}
