import CSQLite
import Foundation
import XCTest
@testable import MemoedStore

#if os(macOS)
final class ProjectionIndexTests: XCTestCase {
    private let owner = "owner-synthetic"
    private let sourceID = "source-synthetic"
    private var repository: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../").standardizedFileURL
    }
    private func authority(sequence: Int = 0, tombstones: [Object] = []) throws -> Data {
        try bytes(["schemaVersion": 1, "policyVersion": 1, "ownerId": owner,
                   "confirmed": true, "sequence": sequence, "tombstones": tombstones])
    }
    private func core(_ input: Data) throws -> Data {
        let task = Process()
        let inputPipe = Pipe(), outputPipe = Pipe()
        task.executableURL = ProcessInfo.processInfo.environment["MEMOED_CORE_CLI"].map { URL(fileURLWithPath: $0) } ?? repository.appendingPathComponent("target/debug/memoed-cli")
        task.standardInput = inputPipe
        task.standardOutput = outputPipe
        try task.run()
        try inputPipe.fileHandleForWriting.write(contentsOf: input)
        try inputPipe.fileHandleForWriting.close()
        let output = outputPipe.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        guard task.terminationStatus == 0 else { throw StoreError.invalidInput }
        return output
    }
    private func search(
        _ store: ProtectedStore, _ query: String, ids: [String]? = nil, time: Object? = nil,
        beforeFinalValidation: (() throws -> Void)? = nil
    ) throws -> Object {
        let spec = try bytes(["ownerId": owner, "query": query, "sourceIds": ids ?? [sourceID],
                              "limit": 8, "includeSamples": true, "timeFilter": time as Any])
        let response = try json(store.projectionIndex().search(spec: spec) { input in
            XCTAssertLessThanOrEqual(input.count, 4 * 1024 * 1024)
            if let beforeFinalValidation, try json(input)["operation"] as? String == "source_search" {
                try beforeFinalValidation()
            }
            return try core(input)
        })
        return try XCTUnwrap(response["result"] as? Object)
    }
    private func withStore(_ test: (ProtectedStore, FixtureKeys) throws -> Void) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-search-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        try test(store, keys)
    }

    private func fixture() throws -> Object {
        try json(Data(contentsOf: repository.appendingPathComponent("target/store-vectors.json")))
    }

    private func apply(_ name: String, to store: ProtectedStore, skippingIndex: Bool = false) throws {
        let fixture = try fixture()
        let scenarios = try XCTUnwrap(fixture["scenarios"] as? [Object])
        let scenario = try XCTUnwrap(scenarios.first { $0["name"] as? String == name })
        let begin = try XCTUnwrap(scenario["begin"] as? Object)
        let state = try XCTUnwrap(begin["state"] as? Object)
        let source = try XCTUnwrap(state["source"] as? Object)
        let id = try text(source["id"])
        let original = Data(try text(fixture["originalText"]).utf8)
        for step in try XCTUnwrap(scenario["steps"] as? [Object]) {
            let prepared = try XCTUnwrap(step["prepared"] as? Object)
            let effect = try XCTUnwrap(prepared["effect"] as? Object)
            if skippingIndex, effect["kind"] as? String == "apply_index" { continue }
            _ = try store.execute(effect: bytes(effect), sourceID: id, generation: 1, originalBytes: original)
        }
    }

    private func applySecondCorrection(to store: ProtectedStore) throws {
        func result(_ operation: String, _ input: Object) throws -> Object {
            var request = input
            request["schemaVersion"] = 1
            request["operation"] = operation
            return try XCTUnwrap(json(core(bytes(request)))["result"] as? Object)
        }
        let clock = "store-fixture-clock"
        let source = try json(XCTUnwrap(store.source(sourceID)))
        var state = try XCTUnwrap(result("source_begin", ["spec": [
            "runId": "correct-twice", "clockDomain": clock, "startedAtMs": 10, "stopAtMs": 1000,
            "mutation": ["type": "correct_text", "source": source, "body": "최신 합성 일정", "recordedAtMs": 1794691000006]
        ]])["state"] as? Object)
        func fields() throws -> Object {
            ["state": state, "expectedRevision": try integer(state["revision"]), "nowMs": 20, "clockDomain": clock,
             "authority": try json(store.authority(sourceID: sourceID, missingEpoch: 3, nowMs: 20))]
        }
        for kind in ["commit_source", "apply_index"] {
            let prepared = try result("source_prepare_effect", fields())
            let effect = try XCTUnwrap(prepared["effect"] as? Object)
            XCTAssertEqual(effect["kind"] as? String, kind)
            state = try XCTUnwrap(prepared["state"] as? Object)
            var input = try fields()
            input["event"] = try json(store.execute(effect: bytes(effect), sourceID: sourceID, generation: 1))
            input["authority"] = try json(store.authority(sourceID: sourceID, missingEpoch: 3, nowMs: 20))
            state = try XCTUnwrap(result("source_advance", input)["state"] as? Object)
        }
    }

    func testRestoredOldSealedCorrectionCannotBecomeLatestSearchCard() throws {
        try withStore { store, _ in
            try store.recover(authority: authority())
            try apply("ingest-a", to: store)
            try apply("correct-a", to: store)
            let older = try XCTUnwrap(store.stored("correction", sourceID))
            XCTAssertEqual(older.revision, 2)
            try applySecondCorrection(to: store)
            let latest = try search(store, "최신")
            let card = try XCTUnwrap((latest["cards"] as? [Object])?.first)
            XCTAssertEqual((card["version"] as? Object)?["rowRevision"] as? Int, 3)
            XCTAssertEqual(card["correctionRevision"] as? Int, 2)
            try store.write { try store.save(older) }
            XCTAssertThrowsError(try search(store, "계획")) { XCTAssertEqual($0 as? StoreError, .authentication) }
            XCTAssertThrowsError(try store.source(sourceID)) { XCTAssertEqual($0 as? StoreError, .authentication) }
            try store.recover(authority: authority(sequence: 1, tombstones: [["sourceId": sourceID, "sourceEpoch": 4]]))
            XCTAssertEqual(try json(XCTUnwrap(store.tombstone(sourceID)))["sourceEpoch"] as? Int, 4)
            XCTAssertNil(try store.stored("correction", sourceID))
            XCTAssertEqual(try search(store, "계획")["status"] as? String, "no_matches")
        }
    }

    func testAuthenticatedInterpretationRequiresSourceAndGenerationBinding() throws {
        for (layerSource, layerGeneration) in [(sourceID, 2), ("different-source", 1)] {
            try withStore { store, _ in
                try store.recover(authority: authority())
                try apply("ingest-a", to: store)
                let current = try XCTUnwrap(store.stored("interpretation", sourceID))
                let plaintext = try store.unseal(current)
                try store.write(reserving: 1) {
                    try store.setMeta("generation", String(layerGeneration))
                    let misbound = try store.seal("interpretation", sourceID, source: layerSource, revision: current.revision, payload: plaintext)
                    try store.setMeta("generation", "1")
                    try store.save(misbound)
                }
                XCTAssertThrowsError(try store.source(sourceID)) { XCTAssertEqual($0 as? StoreError, .authentication) }
                XCTAssertThrowsError(try search(store, "참고")) { XCTAssertEqual($0 as? StoreError, .authentication) }
            }
        }
    }

    func testFullEraseUsesAuthenticatedSourceMetadataWhenLayerIsUnreadable() throws {
        try withStore { store, _ in
            try store.recover(authority: authority())
            try apply("ingest-a", to: store)
            var layer = try XCTUnwrap(store.stored("interpretation", sourceID))
            layer.ciphertext[0] ^= 1
            try store.write { try store.save(layer) }
            XCTAssertThrowsError(try store.source(sourceID)) { XCTAssertEqual($0 as? StoreError, .authentication) }
            XCTAssertEqual(try store.deleteAll(), 2)
            XCTAssertNil(try store.source(sourceID))
            XCTAssertNil(try store.stored("interpretation", sourceID))
            XCTAssertEqual(try json(XCTUnwrap(store.tombstone(sourceID)))["sourceEpoch"] as? Int, 4)
        }
    }

    func testPreparedDeletionWithStaleLayerKeepsDurableJournalUsable() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-search-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try ProtectedStore(root: root, ownerID: owner, keys: FixtureKeys())
        defer { try? store.close() }
        try store.recover(authority: authority())
        try apply("ingest-a", to: store)
        try apply("correct-a", to: store)
        let older = try XCTUnwrap(store.stored("correction", sourceID))
        try apply("hide-a", to: store)
        try apply("unhide-a", to: store)
        let scenarios = try XCTUnwrap(fixture()["scenarios"] as? [Object])
        let deletion = try XCTUnwrap(scenarios.first { $0["name"] as? String == "delete-a" })
        let generation = try store.generation()
        let journal = try store.journal(runID: "delete-a", sourceID: sourceID, generation: generation)
        let begun = try await journal.commit(expectedRevision: 0, result: bytes(deletion["begin"] as! Object))
        XCTAssertTrue(begun)
        try store.write { try store.save(older) }
        XCTAssertThrowsError(try search(store, "계획")) { XCTAssertEqual($0 as? StoreError, .authentication) }
        XCTAssertThrowsError(try store.original(sourceID: self.sourceID)) { XCTAssertEqual($0 as? StoreError, .authentication) }

        for step in try XCTUnwrap(deletion["steps"] as? [Object]) {
            let loaded: Data?
            do { loaded = try await journal.load(runID: "delete-a") }
            catch { return XCTFail("Prepared deletion blocked by stale layer in durable Journal.load: " + String(describing: error)) }
            let saved = try json(XCTUnwrap(loaded))
            let previous = try integer((saved["state"] as? Object)?["revision"])
            let prepared = try XCTUnwrap(step["prepared"] as? Object)
            let revision = UInt64(try integer((prepared["state"] as? Object)?["revision"]))
            let effect = try XCTUnwrap(prepared["effect"] as? Object)
            let id = try text(effect["id"])
            let kind = try text(effect["kind"])
            let committed = try await journal.commit(expectedRevision: UInt64(previous), result: bytes(prepared))
            XCTAssertTrue(committed)
            let claimed = try await journal.claim(effectID: id, expectedRevision: revision)
            let duplicate = try await journal.claim(effectID: id, expectedRevision: revision)
            XCTAssertTrue(claimed)
            XCTAssertFalse(duplicate)
            let receipt = try store.execute(effect: bytes(effect), sourceID: sourceID, generation: generation)
            XCTAssertTrue(same(try json(receipt), step["event"]))
            let retry = try store.execute(effect: bytes(effect), sourceID: sourceID, generation: generation)
            XCTAssertTrue(same(try json(retry), step["event"]))
            try await journal.recordOutcome(effect: bytes(effect), event: receipt)
            let outcome = try await journal.loadOutcome(effectID: id, kind: kind)
            XCTAssertTrue(same(try json(XCTUnwrap(outcome)), step["event"]))
            let done = try await journal.commit(expectedRevision: revision, result: bytes(step["next"] as! Object))
            XCTAssertTrue(done)
        }
        XCTAssertThrowsError(try store.original(sourceID: sourceID)) { XCTAssertEqual($0 as? StoreError, .missingOriginal) }
        XCTAssertNil(try store.stagedOriginal(handle: "original-synthetic"))
        XCTAssertEqual(try search(store, "계획")["status"] as? String, "no_matches")
    }

    func testProtectedProjectionRebuildCorrectionAndRevocation() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-search-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        do {
            let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
            defer { try? store.close() }
            XCTAssertThrowsError(try search(store, "참고")) { XCTAssertEqual($0 as? StoreError, .notReady) }
            try store.recover(authority: authority())
            try apply("ingest-a", to: store)
            try apply("ingest-revoke", to: store)
            let query = "합성 \"OR\""
            XCTAssertEqual(try search(store, query)["status"] as? String, "no_matches")
            let found = try search(store, "합성 \"참고\"")
            let cards = try XCTUnwrap(found["cards"] as? [Object])
            let card = try XCTUnwrap(cards.first)
            XCTAssertEqual(cards.count, 1)
            XCTAssertEqual(card["sourceId"] as? String, sourceID)
            XCTAssertEqual(card["matchOrigin"] as? String, "original_text")
            XCTAssertEqual(card["visitStatus"] as? String, "unconfirmed")
            XCTAssertTrue(same(card["originalTextRange"], ["startByte": 0, "endByte": 6]))
            try apply("correct-a", to: store, skippingIndex: true)
            XCTAssertEqual(try search(store, "참고")["status"] as? String, "no_matches")
            XCTAssertEqual(try search(store, "수정된")["status"] as? String, "no_matches")
        }
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        XCTAssertThrowsError(try search(store, "수정된")) { XCTAssertEqual($0 as? StoreError, .notReady) }
        try store.recover(authority: authority())
        let corrected = try search(store, "수정된 계획")
        let card = try XCTUnwrap((corrected["cards"] as? [Object])?.first)
        XCTAssertEqual(card["matchOrigin"] as? String, "user_correction")
        XCTAssertEqual(card["correctionRevision"] as? Int, 1)
        XCTAssertTrue(same(card["version"], ["rowRevision": 2, "contentRevision": 1, "sourceEpoch": 3]))
        XCTAssertEqual(card["originalTextRange"] as? NSNull, NSNull())
        XCTAssertEqual(try store.original(sourceID: sourceID), Data("합성 참고 글입니다.".utf8))
        try apply("hide-a", to: store)
        XCTAssertEqual(try search(store, "수정된")["status"] as? String, "no_matches")
        try apply("unhide-a", to: store)
        XCTAssertEqual(try search(store, "수정된")["status"] as? String, "matches")
        try apply("delete-a", to: store)
        try apply("revoke-b", to: store)
        try store.recover(authority: authority())
        XCTAssertEqual(try search(store, "수정된")["status"] as? String, "no_matches")
        XCTAssertEqual(try search(store, "참고", ids: ["source-revoke"])["status"] as? String, "no_matches")
        XCTAssertThrowsError(try store.original(sourceID: sourceID))
        XCTAssertThrowsError(try store.original(sourceID: "source-revoke"))
        for case let url as URL in FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])! {
            if try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                let data = try Data(contentsOf: url)
                XCTAssertNil(data.range(of: Data("합성 참고 글입니다.".utf8)))
                XCTAssertNil(data.range(of: Data("수정된 합성 계획".utf8)))
                XCTAssertNil(data.range(of: Data("CREATE VIRTUAL TABLE candidates".utf8)))
            }
        }
    }

    func testFTS5UsesCoreBooleanGroups() throws {
        let keys = ["a", "b", "c"].map { "m" + String(repeating: $0, count: 64) }
        let (a, b, c) = (keys[0], keys[1], keys[2])
        let documents = [[a], [b, c], [a, c], [c]]
        let hits = try MemorySearch.matches(documentCount: documents.count, groups: [[a, b], [c]]) { documents[$0] }
        XCTAssertEqual(hits.sorted(), [1, 2])
    }

    func testScopeAndRevisionGateRunBeforeFTSHits() throws {
        try withStore { store, _ in
            try store.recover(authority: authority())
            try apply("ingest-a", to: store)
            try apply("ingest-revoke", to: store)
            let saved = try XCTUnwrap(store.read("projection", sourceID, cache: true))
            try apply("correct-a", to: store, skippingIndex: true)
            try store.write(reserving: 1) {
                try store.put("projection", sourceID, source: sourceID, revision: 1, payload: saved, cache: true)
            }
            XCTAssertEqual(try search(store, "수정된")["status"] as? String, "no_matches")
            XCTAssertEqual(try search(store, "참고", ids: ["source-revoke"])["status"] as? String, "matches")
            let spec = try bytes(["ownerId": "foreign", "query": "참고", "sourceIds": [sourceID], "limit": 1])
            XCTAssertThrowsError(try store.projectionIndex().search(spec: spec) { _ in
                XCTFail("Unauthorized scope reached Core")
                return Data()
            }) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
        }
    }

    func testPeerCannotMutateDuringFinalValidation() throws {
        try withStore { store, keys in
            let writer = try ProtectedStore(root: store.root, ownerID: owner, keys: keys)
            defer { try? writer.close() }
            try store.recover(authority: authority())
            try apply("ingest-a", to: store)
            try apply("ingest-revoke", to: store)
            try writer.sql("PRAGMA busy_timeout=0")
            for (mutation, id, nextQuery, expected) in [
                ("correct-a", sourceID, "수정된", "matches"),
                ("revoke-b", "source-revoke", "참고", "no_matches")
            ] {
                let result = try search(store, "참고", ids: [id], beforeFinalValidation: {
                    XCTAssertThrowsError(try self.apply(mutation, to: writer)) {
                        XCTAssertEqual($0 as? StoreError, .sqlite(SQLITE_BUSY))
                    }
                })
                XCTAssertEqual(result["status"] as? String, "matches")
                try apply(mutation, to: writer)
                XCTAssertEqual(try search(store, nextQuery, ids: [id])["status"] as? String, expected)
            }
        }
    }

    func testPeerPublicationFencesInterruptedRecovery() throws {
        try withStore { reader, keys in
            let recovering = try ProtectedStore(root: reader.root, ownerID: owner, keys: keys)
            defer { try? recovering.close() }
            try reader.recover(authority: authority())
            try apply("ingest-a", to: reader)
            // Inject the previous recovery's publication at the next attempt's
            // start boundary. A separate failure prevents any wiped rows refilling.
            try recovering.sql("""
                CREATE TEMP TRIGGER peer_publication AFTER UPDATE ON main.meta
                WHEN NEW.k = 'recoveryDigest' AND NEW.v <> '' BEGIN
                    UPDATE meta SET v='1' WHERE k='ready';
                    UPDATE meta SET v='0' WHERE k='recoverySequence';
                    UPDATE meta SET v='' WHERE k IN ('recoveryDigest', 'recoveryAttempt');
                END
                """)
            try recovering.sql("""
                CREATE TEMP TRIGGER stop_refill BEFORE INSERT ON cache.records
                WHEN NEW.kind = 'projection' BEGIN
                    SELECT RAISE(ABORT, 'synthetic interrupted refill');
                END
                """)
            XCTAssertThrowsError(try recovering.recover(authority: authority()))
            XCTAssertEqual(try search(reader, "참고")["status"] as? String, "matches")

            try recovering.sql("DROP TRIGGER peer_publication")
            XCTAssertThrowsError(try recovering.recover(authority: authority()))
            XCTAssertThrowsError(try search(reader, "참고")) { XCTAssertEqual($0 as? StoreError, .notReady) }
            try recovering.sql("DROP TRIGGER stop_refill")
            try recovering.recover(authority: authority())
            XCTAssertEqual(try search(reader, "참고")["status"] as? String, "matches")
        }
    }

    private func sealFixture(_ descriptor: Object, in store: ProtectedStore) throws {
        var source = descriptor
        let id = try text(source["id"])
        let content = source.updateValue(NSNull(), forKey: "content") as? Object
        // These synthetic descriptors exercise the real sealed Store read
        // path. The mutation tests separately use exact Core effects.
        try store.write(reserving: 3) {
            try store.put("source", id, source: id, revision: 1, payload: bytes(source))
            guard let content else { return }
            try store.put("interpretation", id, source: id, revision: 1, payload: bytes(content))
            var projection = try XCTUnwrap(MemoedStore.version(source))
            projection["sourceId"] = id
            projection["indexable"] = true
            try store.put("projection", id, source: id, revision: 1, payload: bytes(projection), cache: true)
        }
    }

    func testFirstMediaExtractionUsesCanonicalCASAndSurvivesIndexRecovery() throws {
        try withStore { store, _ in
            try store.recover(authority: authority())
            let raw = try XCTUnwrap(Data(base64Encoded: "UklGRmQBAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YUABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==")) // Synthetic PCM, no model call
            var source = try XCTUnwrap(fixture()["source"] as? Object)
            source["kind"] = "audio"
            source["isSample"] = false
            source["content"] = NSNull()
            source["correction"] = NSNull()
            source["original"] = ["availability": "local", "sha256": MemoedStore.hash(raw),
                                  "bytes": raw.count, "handle": sourceID]
            let anchor: Object = ["kind": "audio", "startMs": 0, "endMs": 10]
            let content: Object = ["schemaVersion": 1, "contentRevision": 1, "purpose": "own_record",
                                   "originalSha256": MemoedStore.hash(raw), "body": "Synthetic parking code 4829",
                                   "method": "asr", "methodVersion": "synthetic-asr-v1", "anchor": anchor]
            func result(_ operation: String, _ fields: Object) throws -> Object {
                var request = fields
                request["schemaVersion"] = 1
                request["operation"] = operation
                let response = try json(core(bytes(request)))
                XCTAssertEqual(response["ok"] as? Bool, true, "\(response)")
                return try XCTUnwrap(response["result"] as? Object)
            }
            func run(_ mutation: Object, id: String, original: Data? = nil, skipIndex: Bool = false) throws {
                var state = try XCTUnwrap(result("source_begin", ["spec": [
                    "runId": id, "clockDomain": "media-test", "startedAtMs": 10, "stopAtMs": 1000,
                    "mutation": mutation
                ]])["state"] as? Object)
                while state["pending"] is Object {
                    let fields: Object = ["state": state, "expectedRevision": state["revision"]!,
                                          "nowMs": 20, "clockDomain": "media-test",
                                          "authority": try json(store.authority(sourceID: sourceID, missingEpoch: 3, nowMs: 20))]
                    let prepared = try result("source_prepare_effect", fields)
                    let effect = try XCTUnwrap(prepared["effect"] as? Object)
                    if skipIndex, effect["kind"] as? String == "apply_index" { return }
                    var advance = fields
                    let preparedState = try XCTUnwrap(prepared["state"] as? Object)
                    advance["state"] = preparedState
                    advance["expectedRevision"] = preparedState["revision"]
                    advance["event"] = try json(store.execute(effect: bytes(effect), sourceID: sourceID,
                                                               generation: 1, originalBytes: original))
                    advance["authority"] = try json(store.authority(sourceID: sourceID, missingEpoch: 3, nowMs: 20))
                    state = try XCTUnwrap(result("source_advance", advance)["state"] as? Object)
                }
            }
            try run(["type": "ingest", "source": source], id: "media-ingest", original: raw)
            XCTAssertEqual(try search(store, "parking")["status"] as? String, "no_matches")
            let before = try XCTUnwrap(store.source(sourceID))
            let originalBefore = try store.original(sourceID: sourceID)
            let mutation: Object = ["type": "attach_derived_content", "source": try json(before),
                                    "content": content, "recordedAtMs": source["recordedAtMs"]!]
            // Simulate termination after canonical commit but before its index acknowledgement.
            try run(mutation, id: "media-extraction", skipIndex: true)
            try store.recover(authority: authority())
            let cards = try XCTUnwrap(search(store, "parking")["cards"] as? [Object])
            let card = try XCTUnwrap(cards.first)
            XCTAssertEqual(cards.count, 1)
            XCTAssertEqual(card["matchOrigin"] as? String, "extraction")
            XCTAssertTrue(same(card["originalAnchor"], anchor))
            XCTAssertEqual((card["version"] as? Object)?["rowRevision"] as? Int, 2)
            XCTAssertEqual(try store.original(sourceID: sourceID), originalBefore)
            XCTAssertEqual(originalBefore, raw)
            let current = try XCTUnwrap(store.source(sourceID))
            // An old result cannot repeat or replace the extraction through the same old row CAS.
            XCTAssertThrowsError(try run(mutation, id: "media-stale-result"))
            XCTAssertEqual(try store.source(sourceID), current)
            XCTAssertEqual(try search(store, "4829")["status"] as? String, "matches")
            let opened = try store.resolveAudioOriginal(access: bytes(["ownerId": owner, "generation": 1]),
                                                        card: bytes(card), processCore: core)
            XCTAssertEqual((try json(opened.response)["result"] as? Object)?["status"] as? String, "local")
            XCTAssertEqual(opened.original, raw)
            let access = try bytes(["ownerId": owner, "generation": 1])
            let projected = try XCTUnwrap(store.questionSource(access: access, card: bytes(card),
                                                               processCore: core, processOriginal: { _, _ in throw StoreError.invalidInput }))
            let projection = try XCTUnwrap(json(projected)["result"] as? Object)
            let records = try XCTUnwrap(projection["records"] as? [Object])
            XCTAssertEqual((records.first?["content"] as? Object)?["body"] as? String, content["body"] as? String)
            XCTAssertEqual((records.first?["content"] as? Object)?["method"] as? String, "asr")
            XCTAssertNil(try store.questionSource(access: bytes(["ownerId": owner, "generation": 2]), card: bytes(card),
                                                  processCore: core, processOriginal: { _, _ in throw StoreError.invalidInput }))
        }
    }

    func testAudioAndWebKeepDifferentOriginsAndAnchors() throws {
        try withStore { store, _ in
            try store.recover(authority: authority())
            let template = try XCTUnwrap(fixture()["source"] as? Object)
            let audioAnchor: Object = ["kind": "audio", "startMs": 1000, "endMs": 3000]
            for (kind, origin, purpose, method, body) in [
                ("audio", "own_capture", "own_record", "asr", "ＰＡＲＫＩＮＧ 주차는"),
                ("web", "shared", "reference", "original_text", "parking 주차 참고 글")
            ] {
                var source = template
                source["id"] = kind
                source["kind"] = kind
                source["origin"] = origin
                let original = kind == "audio" ? Data("synthetic audio bytes".utf8) : Data(body.utf8)
                let digest = MemoedStore.hash(original)
                source["original"] = ["availability": "other_device", "sha256": digest, "bytes": original.count]
                var content = try XCTUnwrap(template["content"] as? Object)
                content["purpose"] = purpose
                content["method"] = method
                content["body"] = body
                content["originalSha256"] = digest
                content["anchor"] = kind == "audio" ? audioAnchor : ["kind": "text", "startByte": 0, "endByte": original.count]
                source["content"] = content
                try sealFixture(source, in: store)
            }
            let result = try search(store, "parking　주차가", ids: ["web", "audio"])
            let cards = try XCTUnwrap(result["cards"] as? [Object])
            XCTAssertEqual(cards.compactMap { $0["sourceId"] as? String }, ["audio", "web"])
            XCTAssertEqual(cards.compactMap { $0["purpose"] as? String }, ["own_record", "reference"])
            XCTAssertEqual(cards.compactMap { $0["matchOrigin"] as? String }, ["extraction", "original_text"])
            XCTAssertTrue(same(cards.first?["originalAnchor"], audioAnchor))
            XCTAssertEqual(cards.last?["visitStatus"] as? String, "unconfirmed")
            XCTAssertEqual(cards.first?["originalAvailability"] as? String, "other_device")
            XCTAssertThrowsError(try store.original(sourceID: "audio"))
        }
    }

    func testLargeProtectedScopeKeepsGlobalRankAndCoverage() throws {
        try withStore { store, _ in
            try store.recover(authority: authority())
            let fixture = try fixture()
            let template = try XCTUnwrap(fixture["source"] as? Object)
            let ids = (0..<128).map { String(format: "scope-%03d", $0) }
            for (index, id) in ids.enumerated() {
                let matches = index <= 80 && index.isMultiple(of: 8)
                let prefix = index == 0 || index == 64 ? "needle needle duplicate " :
                    matches ? "needle distinct \(index) " : "inactive \(index) "
                let body = prefix.padding(toLength: 32_768, withPad: "\"", startingAt: 0)
                let digest = MemoedStore.hash(Data(body.utf8))
                var source = template
                source["id"] = id
                source["status"] = "origin_missing"
                source["original"] = ["availability": "missing", "sha256": digest, "bytes": body.utf8.count]
                var content = try XCTUnwrap(template["content"] as? Object)
                content["body"] = body
                content["originalSha256"] = digest
                content["anchor"] = ["kind": "text", "startByte": 0, "endByte": body.utf8.count]
                source["content"] = index == 127 ? NSNull() : content
                try sealFixture(source, in: store)
            }
            let result = try search(store, "needle", ids: Array(ids.reversed()))
            let cards = try XCTUnwrap(result["cards"] as? [Object])
            XCTAssertEqual(cards.compactMap { $0["sourceId"] as? String }, stride(from: 0, to: 64, by: 8).map { ids[$0] })
            XCTAssertEqual(result["duplicateLineageCount"] as? Int, 1)
            XCTAssertEqual(result["sourcesWithoutText"] as? Int, 1)
            XCTAssertEqual(result["truncated"] as? Bool, true)
            let request = try bytes(["schemaVersion": 1, "operation": "time_range",
                                     "precision": "day", "local": "2026-11-18", "zone": "Etc/UTC"])
            let time = try XCTUnwrap(json(core(request))["result"] as? Object)
            let unknown = try search(store, "needle", ids: ids, time: time)
            XCTAssertEqual(unknown["unknownTimeCount"] as? Int, 11)
            XCTAssertEqual(unknown["sourcesWithoutText"] as? Int, 1)
            XCTAssertEqual(unknown["status"] as? String, "no_matches")
        }
    }
}
#endif
