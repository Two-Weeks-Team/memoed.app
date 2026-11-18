import CSQLite
import CryptoKit
import Darwin
import Foundation
import XCTest
@testable import MemoedStore

final class NonceReservationTests: XCTestCase {
    private let run = "ingest-a", source = "source-synthetic", owner = "owner-synthetic"

    private func journalPayload(_ revision: Int) throws -> Data {
        var payload = try initialJournal(), state = payload["state"] as! Object
        state["revision"] = revision
        payload["state"] = state
        return try bytes(payload)
    }

    private func initialJournal() throws -> Object {
        let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let fixture = try json(Data(contentsOf: path))
        return (fixture["scenarios"] as! [Object])[0]["begin"] as! Object
    }

    func testRepeatedJournalReadsAndWritesReserveOnlyUsedNonces() async throws {
        let begin = try initialJournal()
        let initial = try bytes(begin)
        let iterations = 128
        for mode in ["load", "commit"] {
            for trial in 1...3 {
                let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-nonce-" + UUID().uuidString)
                defer { try? FileManager.default.removeItem(at: root) }
                let store = try ProtectedStore(root: root, ownerID: "owner-synthetic", keys: FixtureKeys())
                defer { try? store.close() }
                let journal = try store.journal(runID: run, sourceID: source, generation: 1)
                let seeded = try await journal.commit(expectedRevision: 0, result: initial)
                XCTAssertTrue(seeded)
                let revisions = try (2...(iterations + 1)).map { revision in
                    var complete = begin, state = begin["state"] as! Object
                    state["revision"] = revision
                    complete["state"] = state
                    return try bytes(complete)
                }
                func metrics() throws -> (rows: Int64, bytes: Int64) {
                    let checkpoint = try store.rows("PRAGMA main.wal_checkpoint(TRUNCATE)")
                    XCTAssertEqual(checkpoint.first?.first as? Int64, 0)
                    return (try store.count("SELECT count(*) FROM nonces"),
                            try store.count("PRAGMA main.page_count") * store.count("PRAGMA main.page_size"))
                }
                let before = try metrics()
                let started = DispatchTime.now().uptimeNanoseconds
                for index in 0..<iterations {
                    if mode == "load" {
                        let result = try await journal.load(runID: run)
                        XCTAssertEqual(result, initial)
                    } else {
                        let committed = try await journal.commit(expectedRevision: UInt64(index + 1), result: revisions[index])
                        XCTAssertTrue(committed)
                    }
                }
                let elapsed = Double(DispatchTime.now().uptimeNanoseconds - started) / 1_000_000
                let after = try metrics()
                let nonces = after.rows - before.rows
                print("C2_SAMPLE host=Swift mode=\(mode) trial=\(trial) ops=\(iterations) sqlite=\(String(cString: sqlite3_libversion())) elapsed_ms=\(elapsed) nonce_delta=\(nonces) main_bytes_delta=\(after.bytes - before.bytes)")
                XCTAssertEqual(nonces, mode == "load" ? 0 : Int64(iterations), "C2 \(mode) reserved unused nonces")
            }
        }
    }

    func testReadAndRejectedCASReserveNothingAndPeersUseDistinctNonces() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-nonce-peers-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        let peer = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? peer.close() }
        let journal = try store.journal(runID: run, sourceID: source, generation: 1)
        let other = try peer.journal(runID: run, sourceID: source, generation: 1)
        let first = try journalPayload(1), second = try journalPayload(2)
        let seeded = try await journal.commit(expectedRevision: 0, result: first)
        XCTAssertTrue(seeded)
        try store.sql("INSERT INTO nonces VALUES(1,zeroblob(12))") // Older unused reservation, from outside this write.
        let before = try nonceValues(store)
        let missing = try await journal.loadOutcome(effectID: "ingest-a:1", kind: "stage_original")
        XCTAssertNil(missing)
        let lookup = try store.execute(effect: bytes(["kind":"query_receipt","sourceId":source,"id":"lookup:1",
            "idempotencyKey":"lookup-key","targetKey":"missing-key","targetId":"ingest-a:1"]), sourceID: source, generation: 1)
        XCTAssertEqual(try json(lookup)["type"] as? String, "receipt_absent")
        XCTAssertTrue(try nonceValues(store) == before)

        async let left = journal.commit(expectedRevision: 1, result: second)
        async let right = other.commit(expectedRevision: 1, result: second)
        let winners = try await [left, right].filter { $0 }
        XCTAssertEqual(winners.count, 1)
        let after = try nonceValues(store)
        XCTAssertEqual(after.subtracting(before).count, 1)
        XCTAssertTrue(before.isSubset(of: after))
        let saved = try await other.load(runID: run)
        XCTAssertEqual(saved, second)
    }

    private func nonceValues(_ store: ProtectedStore) throws -> Set<String> {
        Set(try store.rows("SELECT hex(nonce) FROM nonces WHERE version=1").map { $0[0] as! String })
    }

    private final class ReentrantKeys: StoreKeyProvider, @unchecked Sendable {
        private let keys = FixtureKeys()
        var onRead: (() -> Void)?

        func key(version: Int, create: Bool) throws -> SymmetricKey {
            if !create { onRead?() }
            return try keys.key(version:version,create:create)
        }
    }

    func testFailedReentrantWriteCannotClearOuterSealReservations() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-nonce-reentrant-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = ReentrantKeys()
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { keys.onRead = nil; try? store.close() }
        let before = try nonceValues(store)
        var keyReads = 0, nestedError: StoreError?
        keys.onRead = {
            keyReads += 1
            // The first read checks the active key. The second is inside seal,
            // after the outer write consumed its first reserved nonce.
            guard keyReads == 2 else { return }
            do { _ = try store.rotateKey(); XCTFail("Nested transaction unexpectedly opened") }
            catch { nestedError = error as? StoreError }
        }
        let original = Data("C2 synthetic reentrant key provider".utf8)
        XCTAssertNoThrow(try store.putOriginal(sourceID:source,handle:"original-c2",bytes:original))
        XCTAssertEqual(nestedError,.sqlite(SQLITE_ERROR))
        keys.onRead = nil
        XCTAssertEqual(try store.stagedOriginal(handle:"original-c2"),original)
        XCTAssertEqual(try nonceValues(store).subtracting(before).count,2)
    }

    func testOriginalRenameFailureKeepsNonceOfStagedCiphertext() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-nonce-media-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try ProtectedStore(root: root, ownerID: owner, keys: FixtureKeys())
        defer { try? store.close() }
        let handle = "original-c2", original = Data("C2 synthetic rename conflict".utf8)
        let destination = store.mediaURL(handle)
        try FileManager.default.createDirectory(at: destination, withIntermediateDirectories:false)
        let before = try nonceValues(store)
        XCTAssertThrowsError(try store.putOriginal(sourceID:source, handle:handle, bytes:original)) {
            XCTAssertEqual($0 as? StoreError,.missingOriginal)
        }
        let media = destination.deletingLastPathComponent()
        let temporary = try XCTUnwrap(FileManager.default.contentsOfDirectory(at:media, includingPropertiesForKeys:nil).first { $0.pathExtension == "tmp" })
        let orphan = try JSONDecoder().decode(Row.self, from:Data(contentsOf:temporary))
        let after = try nonceValues(store)
        XCTAssertEqual(after.subtracting(before).count, 2)
        XCTAssertEqual(try store.unseal(orphan), original)
        XCTAssertNil(try store.stagedOriginal(handle:handle))
        try FileManager.default.removeItem(at: destination)
        try store.putOriginal(sourceID:source, handle:handle, bytes:original)
        let committed = try JSONDecoder().decode(Row.self, from:Data(contentsOf:destination))
        XCTAssertNotEqual(committed.nonce,orphan.nonce)
        XCTAssertTrue(after.isSubset(of:try nonceValues(store)))
        XCTAssertEqual(try store.stagedOriginal(handle:handle),original)
    }

    // A fixed key is scoped to this cross-process synthetic fixture.
    private struct CrashKeys: StoreKeyProvider {
        func key(version: Int, create: Bool) throws -> SymmetricKey {
            guard version == 1 else { throw StoreError.keyUnavailable }
            return SymmetricKey(data: SHA256.hash(data: Data("C2 synthetic crash fixture key".utf8)))
        }
    }

    func testKilledWriterKeepsNonceAndRollsBackJournalAcrossReopen() async throws {
        if let childRoot = ProcessInfo.processInfo.environment["MEMOED_C2_SWIFT_CRASH_ROOT"] {
            let childStore = try ProtectedStore(root: URL(fileURLWithPath: childRoot), ownerID: owner, keys: CrashKeys())
            let journal = try childStore.journal(runID: run, sourceID: source, generation: 1)
            _ = try await journal.commit(expectedRevision: 1, result: journalPayload(2))
            XCTFail("Crash fixture insert finished before the writer was killed")
            return
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-nonce-crash-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try ProtectedStore(root: root, ownerID: owner, keys: CrashKeys())
        defer { try? store.close() }
        let journal = try store.journal(runID: run, sourceID: source, generation: 1)
        let first = try journalPayload(1), second = try journalPayload(2)
        let seeded = try await journal.commit(expectedRevision: 0, result: first)
        XCTAssertTrue(seeded)
        let before = try nonceValues(store)
        // The insert receives an already sealed row. Keep that statement in the
        // uncommitted transaction while the parent observes the committed ledger.
        try store.sql("""
            CREATE TRIGGER owned_c2_pause BEFORE INSERT ON records WHEN NEW.kind='journal' BEGIN
              SELECT CASE WHEN (WITH RECURSIVE work(n) AS (VALUES(0) UNION ALL SELECT n+1 FROM work WHERE n<200000000)
                SELECT max(n) FROM work)=200000000 THEN RAISE(ABORT,'C2 crash deadline') END;
            END
            """)
        try store.sql("PRAGMA busy_timeout=0")
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/usr/bin/xcrun")
        child.arguments = ["xctest", "-XCTest", "MemoedStoreTests.NonceReservationTests/testKilledWriterKeepsNonceAndRollsBackJournalAcrossReopen", Bundle(for: Self.self).bundlePath]
        child.environment = ProcessInfo.processInfo.environment.merging(["MEMOED_C2_SWIFT_CRASH_ROOT":root.path]) { _, new in new }
        try child.run()
        defer { if child.isRunning { _ = Darwin.kill(child.processIdentifier, SIGKILL); child.waitUntilExit() } }
        let deadline = ContinuousClock.now + .seconds(10)
        var reservation = Set<String>()
        while child.isRunning && ContinuousClock.now < deadline {
            let durable = try nonceValues(store).subtracting(before)
            if !durable.isEmpty {
                do { try store.sql("BEGIN IMMEDIATE"); try store.sql("ROLLBACK") }
                catch StoreError.sqlite(SQLITE_BUSY) { reservation = durable; break }
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(reservation.isEmpty, "writer never held a transaction after the durable reservation")
        XCTAssertEqual(Darwin.kill(child.processIdentifier, SIGKILL), 0)
        child.waitUntilExit()
        XCTAssertEqual(child.terminationReason, .uncaughtSignal)
        try store.close()

        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: CrashKeys())
        defer { try? reopened.close() }
        let resumed = try reopened.journal(runID: run, sourceID: source, generation: 1)
        let rolledBack = try await resumed.load(runID: run)
        XCTAssertEqual(rolledBack, first)
        XCTAssertTrue(reservation.isSubset(of: try nonceValues(reopened)))
        try reopened.sql("DROP TRIGGER owned_c2_pause")
        try reopened.sql("CREATE TRIGGER owned_c2_abort BEFORE INSERT ON records WHEN NEW.kind='journal' BEGIN SELECT RAISE(ABORT,'C2 abort after seal'); END")
        let beforeAbort = try nonceValues(reopened)
        do {
            _ = try await resumed.commit(expectedRevision: 1, result: second)
            XCTFail("Post-seal INSERT should abort")
        } catch StoreError.sqlite(SQLITE_CONSTRAINT) {}
        let afterAbort = try nonceValues(reopened)
        XCTAssertEqual(afterAbort.subtracting(beforeAbort).count, 1)
        let unchanged = try await resumed.load(runID: run)
        XCTAssertEqual(unchanged, first)
        try reopened.sql("DROP TRIGGER owned_c2_abort")
        let retried = try await resumed.commit(expectedRevision: 1, result: second)
        XCTAssertTrue(retried)
        let sealed = try XCTUnwrap(reopened.stored("journal", run))
        let committedNonce = sealed.nonce.map { String(format: "%02X", $0) }.joined()
        XCTAssertFalse(afterAbort.contains(committedNonce))
        let afterRetry = try nonceValues(reopened)
        XCTAssertTrue(afterRetry.contains(committedNonce) && afterAbort.isSubset(of:afterRetry))
        _ = try reopened.deleteAll()
        XCTAssertTrue(afterRetry.isSubset(of: try nonceValues(reopened)))
    }
}
