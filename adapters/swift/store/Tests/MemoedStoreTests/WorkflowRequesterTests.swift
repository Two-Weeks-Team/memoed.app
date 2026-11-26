import Foundation
import XCTest
@testable import MemoedStore

final class WorkflowRequesterTests: XCTestCase {
    private func state(owner: String, run: String, request: String?, revision: Int = 1,
                       sources: [String] = [], pending: Object? = nil) throws -> Data {
        var spec: Object = [
            "ownerId": owner, "runId": run, "kind": "text_goal",
            "scope": ["sourceVersions": sources.map { ["sourceId": $0] }],
        ]
        if let request { spec["requestKey"] = request }
        var state: Object = ["spec": spec, "revision": revision, "artifact": [:] as Object]
        if let pending { state["pending"] = pending }
        return try bytes(["state": state, "view": [:] as Object])
    }

    #if os(macOS)

    @MainActor
    func testMediaAnalysisIsSourceBoundAndCannotReplaceAnUnknownRun() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-analysis-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let owner = "owner-synthetic", id = "source-synthetic"
        let store = try ProtectedStore(root: root, ownerID: owner, keys: FixtureKeys())
        defer { try? store.close() }
        func authority(_ tombstones: [Object] = [], sequence: Int = 0) throws -> Data {
            try bytes(["schemaVersion": 1, "policyVersion": 1, "ownerId": owner,
                       "confirmed": true, "sequence": sequence, "tombstones": tombstones])
        }
        try store.recover(authority: authority())
        let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../").standardizedFileURL
        let fixture = try json(Data(contentsOf: repository.appendingPathComponent("target/store-vectors.json")))
        var source = try XCTUnwrap(fixture["source"] as? Object)
        source["kind"] = "audio"; source["isSample"] = false
        source["content"] = NSNull(); source["correction"] = NSNull()
        try store.write(reserving: 1) { try store.put("source", id, source: id, revision: 1, payload: bytes(source)) }
        func analysis(_ run: String, revision: Int = 1, settled: Bool = false) throws -> Data {
            let status = settled ? "failed" : "in_flight"
            return try bytes(["state": [
                "spec": ["ownerId": owner, "runId": run, "requestKey": run, "kind": "capture", "analysisOnly": true,
                         "inputRef": run, "scope": ["sourceVersions": []]],
                "revision": revision, "artifact": [:] as Object, "status": status,
                "ledger": ["unknown": settled ? 0 : 1, "reserved": 0, "cloudReserved": 0],
                "reservations": [], "pending": NSNull(), "cleanupTarget": NSNull()
            ], "view": ["status": status, "artifact": NSNull(), "cleanupRequired": false, "canReconcile": false],
                "effect": NSNull(), "recoveryEffects": []])
        }
        let first = try store.workflowJournal(runID: "analysis-first", generation: 1, analysisSourceID: id)
        let firstSaved = try await first.commit(expectedRevision: 0, result: analysis("analysis-first"))
        XCTAssertTrue(firstSaved)
        XCTAssertEqual(try store.mediaAnalysisRun(sourceID: id, generation: 1), "analysis-first")
        XCTAssertFalse(try store.mediaAnalysisRetryable(runID: "analysis-first", sourceID: id, generation: 1))
        let retry = try store.workflowJournal(runID: "analysis-retry", generation: 1, analysisSourceID: id)
        do {
            _ = try await retry.commit(expectedRevision: 0, result: analysis("analysis-retry"))
            XCTFail("An uncertain provider dispatch must keep its original run")
        } catch { XCTAssertEqual(error as? StoreError, .conflict) }
        let settled = try await first.commit(expectedRevision: 1, result: analysis("analysis-first", revision: 2, settled: true))
        XCTAssertTrue(settled)
        XCTAssertTrue(try store.mediaAnalysisRetryable(runID: "analysis-first", sourceID: id, generation: 1))
        let retried = try await retry.commit(expectedRevision: 0, result: analysis("analysis-retry"))
        XCTAssertTrue(retried)
        XCTAssertEqual(try store.mediaAnalysisRun(sourceID: id, generation: 1), "analysis-retry")
        try store.recover(authority: authority([["sourceId": id, "sourceEpoch": 4]], sequence: 1))
        XCTAssertNil(try store.mediaAnalysisRun(sourceID: id, generation: 1))
        let removedFirst = try await first.load(runID: "analysis-first")
        let removedRetry = try await retry.load(runID: "analysis-retry")
        XCTAssertNil(removedFirst)
        XCTAssertNil(removedRetry)
        XCTAssertEqual(try store.workflowRun(requestKey: "analysis-first", generation: 1), "analysis-first")
    }
    @MainActor
    func testActualCoreGoalCannotCommitASecondBudgetForTheSameRequest() async throws {
        let repository = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../../../").standardizedFileURL
        let fixture = try json(Data(contentsOf: repository.appendingPathComponent("fixtures/core/runtime-begin.json")))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-requester-core-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try ProtectedStore(root: root, ownerID: "synthetic-owner", keys: FixtureKeys())
        defer { try? store.close() }
        let generation = try store.generation()

        func startCore(_ runID: String) throws -> Object {
            var request = fixture
            var spec = try XCTUnwrap(request["spec"] as? Object)
            spec["runId"] = runID
            spec["requestKey"] = "repeat-core-goal"
            request["spec"] = spec
            let process = Process(), input = Pipe(), output = Pipe()
            process.executableURL = ProcessInfo.processInfo.environment["MEMOED_CORE_CLI"].map { URL(fileURLWithPath: $0) } ?? repository.appendingPathComponent("target/debug/memoed-cli")
            process.standardInput = input
            process.standardOutput = output
            try process.run()
            try input.fileHandleForWriting.write(contentsOf: bytes(request))
            try input.fileHandleForWriting.close()
            let response = try json(output.fileHandleForReading.readDataToEndOfFile())
            process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, 0)
            XCTAssertEqual(response["ok"] as? Bool, true)
            return try XCTUnwrap(response["result"] as? Object)
        }

        let firstResult = try startCore("first-core-run")
        let secondResult = try startCore("second-core-run")
        let view = try XCTUnwrap(firstResult["view"] as? Object)
        let ledger = try XCTUnwrap(view["ledger"] as? Object)
        XCTAssertEqual(ledger["limit"] as? Int, 2)
        let first = try store.workflowJournal(runID: "first-core-run", generation: generation)
        let second = try store.workflowJournal(runID: "second-core-run", generation: generation)
        let recorded = try await first.commit(expectedRevision: 0, result: bytes(firstResult))
        let duplicate = try await second.commit(expectedRevision: 0, result: bytes(secondResult))
        XCTAssertTrue(recorded)
        XCTAssertFalse(duplicate)
        XCTAssertEqual(try store.workflowRun(requestKey: "repeat-core-goal", generation: generation), "first-core-run")
        let missing = try await second.load(runID: "second-core-run")
        XCTAssertNil(missing)
    }
    #endif

    @MainActor
    func testRacingConnectionsCommitOnlyOneRunAndBindAcrossRestart() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-requester-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let owner = "synthetic-owner"
        let first = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        let second = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        let generation = try first.generation()
        let left = try first.workflowJournal(runID: "left", generation: generation)
        let right = try second.workflowJournal(runID: "right", generation: generation)
        let leftState = try state(owner: owner, run: "left", request: "goal-request")
        let rightState = try state(owner: owner, run: "right", request: "goal-request")
        async let firstWon = left.commit(expectedRevision: 0, result: leftState)
        async let secondWon = right.commit(expectedRevision: 0, result: rightState)
        let result = try await (firstWon, secondWon)
        XCTAssertNotEqual(result.0, result.1)
        let winner = result.0 ? "left" : "right"
        let loser = result.0 ? "right" : "left"
        XCTAssertEqual(try first.workflowRun(requestKey: "goal-request", generation: generation), winner)
        try first.close()
        try second.close()

        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? reopened.close() }
        XCTAssertEqual(try reopened.workflowRun(requestKey: "goal-request", generation: generation), winner)
        let winningJournal = try reopened.workflowJournal(runID: winner, generation: generation)
        let winningState = try await winningJournal.load(runID: winner)
        XCTAssertNotNil(winningState)
        let losingJournal = try reopened.workflowJournal(runID: loser, generation: generation)
        let losingState = try await losingJournal.load(runID: loser)
        XCTAssertNil(losingState)
        let newRun = try await losingJournal.commit(expectedRevision: 0, result: state(owner: owner, run: loser, request: "next-goal"))
        XCTAssertTrue(newRun)
        XCTAssertEqual(try reopened.workflowRun(requestKey: "next-goal", generation: generation), loser)
    }

    @MainActor
    func testSourcePurgeErasesDependentWorkAndKeepsTheSpentRequestBinding() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-requester-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let owner = "synthetic-owner"
        let store = try ProtectedStore(root: root, ownerID: owner, keys: FixtureKeys())
        defer { try? store.close() }
        let generation = try store.generation()
        let dependent = try store.workflowJournal(runID: "dependent", generation: generation)
        let other = try store.workflowJournal(runID: "unrelated", generation: generation)
        let effectID = "dependent:effect"
        let effect: Object = ["id": effectID, "kind": "refresh_authority"]
        let outcome: Object = ["type": "authority", "effectId": effectID]
        let addedDependent = try await dependent.commit(expectedRevision: 0, result: state(
            owner: owner, run: "dependent", request: "spent-request", sources: ["deleted-source", "retained-source"],
            pending: effect))
        XCTAssertTrue(addedDependent)
        let claimed = try await dependent.claim(effectID: effectID, expectedRevision: 1)
        XCTAssertTrue(claimed)
        try await dependent.recordOutcome(effect: bytes(effect), event: bytes(outcome))
        let savedOutcome = try await dependent.loadOutcome(effectID: effectID, kind: "refresh_authority")
        XCTAssertEqual(savedOutcome, try bytes(outcome))
        let addedOther = try await other.commit(expectedRevision: 0, result: state(
            owner: owner, run: "unrelated", request: "other-request", sources: ["retained-source"]))
        XCTAssertTrue(addedOther)

        try store.recover(authority: bytes([
            "schemaVersion": 1, "policyVersion": 1, "confirmed": true, "sequence": 1, "ownerId": owner,
            "tombstones": [["sourceId": "deleted-source", "sourceEpoch": 2, "rowRevision": 2]],
        ]))
        let removed = try await dependent.load(runID: "dependent")
        let retained = try await other.load(runID: "unrelated")
        let removedOutcome = try await dependent.loadOutcome(effectID: effectID, kind: "refresh_authority")
        XCTAssertNil(removed)
        XCTAssertNil(removedOutcome)
        XCTAssertNotNil(retained)
        let rowsLeft = try store.snapshot {
            try store.count("SELECT count(*) FROM records WHERE id=? AND kind IN ('workflow_claim','workflow_outcome')",
                            [effectID])
        }
        XCTAssertEqual(rowsLeft, 0)
        XCTAssertEqual(try store.workflowRun(requestKey: "spent-request", generation: generation), "dependent")
        let retry = try store.workflowJournal(runID: "retry", generation: generation)
        let reopenedBudget = try await retry.commit(expectedRevision: 0, result: state(
            owner: owner, run: "retry", request: "spent-request", sources: ["retained-source"]))
        XCTAssertFalse(reopenedBudget)
        let recycledRun = try await dependent.commit(expectedRevision: 0, result: state(
            owner: owner, run: "dependent", request: "different-key", sources: ["retained-source"]))
        XCTAssertFalse(recycledRun)
        XCTAssertNil(try store.workflowRun(requestKey: "different-key", generation: generation))
    }

    @MainActor
    func testUnrelatedSourceTombstoneDoesNotRetireWorkflow() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-requester-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let owner = "synthetic-owner"
        let store = try ProtectedStore(root: root, ownerID: owner, keys: FixtureKeys())
        defer { try? store.close() }
        let generation = try store.generation()
        let runID = "separate-source-workflow"
        let run = try store.workflowJournal(runID: runID, generation: generation)
        let result = try state(owner: owner, run: runID, request: "still-valid")
        let started = try await run.commit(expectedRevision: 0, result: result)
        XCTAssertTrue(started)

        let unrelatedSource = "workflow:" + MemoedStore.hash(Data(runID.utf8))
        try store.recover(authority: bytes([
            "schemaVersion": 1, "policyVersion": 1, "ownerId": owner, "confirmed": true, "sequence": 1,
            "tombstones": [["sourceId": unrelatedSource, "sourceEpoch": 2, "rowRevision": 2]],
        ]))

        let restored = try await run.load(runID: runID)
        XCTAssertNotNil(restored)
        XCTAssertEqual(try store.workflowRun(requestKey: "still-valid", generation: generation), runID)
    }

    @MainActor
    func testFullEraseLeavesNoSyntheticSourceTombstoneAndFencesOldGeneration() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-requester-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let owner = "synthetic-owner"
        let keys = FixtureKeys()
        let first = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        let firstGeneration = try first.generation()
        let runID = "first-then-erased"
        let request = "request-restored-after-erase"
        let initial = try first.workflowJournal(runID: runID, generation: firstGeneration)
        let result = try state(owner: owner, run: runID, request: request)
        let started = try await initial.commit(expectedRevision: 0, result: result)
        XCTAssertTrue(started)
        let freshGeneration = try first.deleteAll()
        let internalTag = "workflow:" + MemoedStore.hash(Data(runID.utf8))
        let marker = try first.snapshot { try first.tombstoneLocked(internalTag) }
        XCTAssertNil(marker)
        XCTAssertThrowsError(try first.workflowRun(requestKey: request, generation: firstGeneration)) {
            XCTAssertEqual($0 as? StoreError, .staleGeneration)
        }
        try first.close()

        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? reopened.close() }
        XCTAssertGreaterThan(freshGeneration, firstGeneration)
        XCTAssertNil(try reopened.workflowRun(requestKey: request, generation: freshGeneration))
        let fresh = try reopened.workflowJournal(runID: runID, generation: freshGeneration)
        let restarted = try await fresh.commit(expectedRevision: 0, result: result)
        XCTAssertTrue(restarted)
    }

    @MainActor
    func testRetryCannotReplaceTheKeyOfAnExistingWorkflow() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-requester-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let owner = "synthetic-owner"
        let store = try ProtectedStore(root: root, ownerID: owner, keys: FixtureKeys())
        defer { try? store.close() }
        let generation = try store.generation()
        let run = try store.workflowJournal(runID: "same-run", generation: generation)
        let started = try await run.commit(expectedRevision: 0, result: state(owner: owner, run: "same-run", request: "request-1"))
        XCTAssertTrue(started)
        do {
            _ = try await run.commit(expectedRevision: 1, result: state(owner: owner, run: "same-run", request: "request-2", revision: 2))
            XCTFail("changed request key must fail")
        } catch StoreError.conflict {}
        let resumed = try await run.commit(expectedRevision: 1, result: state(owner: owner, run: "same-run", request: "request-1", revision: 2))
        XCTAssertTrue(resumed)
        XCTAssertNil(try store.workflowRun(requestKey: "request-2", generation: generation))
    }
}
