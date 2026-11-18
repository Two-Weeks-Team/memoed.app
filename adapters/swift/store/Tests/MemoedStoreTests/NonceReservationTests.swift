import CSQLite
import Foundation
import XCTest
@testable import MemoedStore

final class NonceReservationTests: XCTestCase {
    func testRepeatedJournalReadsAndWritesReserveOnlyUsedNonces() async throws {
        let path = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../target/store-vectors.json").standardizedFileURL
        let fixture = try json(Data(contentsOf: path))
        let scenario = (fixture["scenarios"] as! [Object])[0]
        let run = scenario["name"] as! String
        let source = "source-synthetic"
        let begin = scenario["begin"] as! Object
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
}
