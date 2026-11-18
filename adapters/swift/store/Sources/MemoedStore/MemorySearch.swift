import CSQLite

/// The connection, its FTS5 shadow tables and SQLite temporary storage are
/// query-local memory. Only validated Core keys are bound to MATCH.
enum MemorySearch {
    static func matches(
        documentCount: Int, groups: [[String]], keysForDocument: (Int) throws -> [String]
    ) throws -> [Int] {
        guard documentCount > 0, !groups.isEmpty else { return [] }
        var db: OpaquePointer?
        let status = sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nil)
        defer { sqlite3_close(db) }
        try check(status, expected: SQLITE_OK)
        try check(sqlite3_exec(db, "PRAGMA temp_store=MEMORY", nil, nil, nil), expected: SQLITE_OK)
        try check(sqlite3_exec(db, "CREATE VIRTUAL TABLE candidates USING fts5(tokens, tokenize='ascii')",
                               nil, nil, nil), expected: SQLITE_OK)
        try statement(db, "INSERT INTO candidates(rowid, tokens) VALUES (?, ?)") { stmt in
            for index in 0..<documentCount {
                try check(sqlite3_bind_int64(stmt, 1, Int64(index)), expected: SQLITE_OK)
                try bind(keysForDocument(index).joined(separator: " "), to: stmt, at: 2)
                try check(sqlite3_step(stmt), expected: SQLITE_DONE)
                try check(sqlite3_reset(stmt), expected: SQLITE_OK)
            }
        }

        // Core returns alternatives within each word and requires every word.
        let expression = groups.map { "(" + $0.joined(separator: " OR ") + ")" }.joined(separator: " AND ")
        return try statement(db, "SELECT rowid FROM candidates WHERE tokens MATCH ?") { stmt in
            try bind(expression, to: stmt, at: 1)
            var hits: [Int] = []
            var step = sqlite3_step(stmt)
            while step == SQLITE_ROW {
                hits.append(Int(sqlite3_column_int64(stmt, 0)))
                step = sqlite3_step(stmt)
            }
            try check(step, expected: SQLITE_DONE)
            return hits
        }
    }

    private static func check(_ result: Int32, expected: Int32) throws {
        guard result == expected else { throw StoreError.sqlite(result) }
    }

    private static func statement<T>(_ db: OpaquePointer?, _ sql: String, _ action: (OpaquePointer?) throws -> T) throws -> T {
        var stmt: OpaquePointer?
        defer { sqlite3_finalize(stmt) }
        try check(sqlite3_prepare_v2(db, sql, -1, &stmt, nil), expected: SQLITE_OK)
        return try action(stmt)
    }

    private static func bind(_ value: String, to stmt: OpaquePointer?, at column: Int32) throws {
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        try check(sqlite3_bind_text(stmt, column, value, -1, transient), expected: SQLITE_OK)
    }
}
