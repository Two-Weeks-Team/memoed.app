import CSQLite
import Foundation
import XCTest
@testable import MemoedStore

final class LocalPreparationPlanTests: XCTestCase {
    private let owner = "owner-synthetic"

    private func authority(sequence: Int = 0, tombstones: [Object] = []) throws -> Data {
        try bytes([
            "schemaVersion": 1,
            "policyVersion": 1,
            "ownerId": owner,
            "confirmed": true,
            "sequence": sequence,
            "tombstones": tombstones,
        ])
    }

    private func versionData(rowRevision: Int64 = 1, contentRevision: Int64 = 1, sourceEpoch: Int64 = 1) throws -> Data {
        try bytes([
            "rowRevision": rowRevision,
            "contentRevision": contentRevision,
            "sourceEpoch": sourceEpoch,
        ])
    }

    private func withStore(_ body: (ProtectedStore, FixtureKeys, URL) throws -> Void) throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-prep-plan-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        try store.recover(authority: authority())
        try body(store, keys, root)
    }

    @discardableResult
    private func seedSource(
        in store: ProtectedStore,
        id: String,
        kind: String,
        origin: String = "own_capture",
        status: String = "active",
        isSample: Bool = false,
        rowRevision: Int64 = 1,
        contentRevision: Int64 = 1,
        sourceEpoch: Int64 = 1,
        recordedAtMs: Int64 = 1_794_691_000_000,
        originalBytes: Data? = nil,
        body: String? = nil,
        correctionBody: String? = nil,
        purpose: String = "own_record"
    ) throws -> Data {
        let raw = originalBytes ?? Data("synthetic-\(kind)-\(id)".utf8)
        let digest = MemoedStore.hash(raw)
        let handle = "orig-\(id)-r\(rowRevision)"
        if status == "active" {
            try store.putOriginal(sourceID: id, handle: handle, bytes: raw)
        }
        var metadata: Object = [
            "schemaVersion": 1,
            "id": id,
            "ownerId": owner,
            "kind": kind,
            "origin": origin,
            "isSample": isSample,
            "status": status,
            "uploadStatus": "pending",
            "rowRevision": rowRevision,
            "contentRevision": contentRevision,
            "sourceEpoch": sourceEpoch,
            "original": status == "origin_missing"
                ? ["sha256": digest, "bytes": raw.count, "availability": "missing"] as Object
                : ["sha256": digest, "bytes": raw.count, "availability": "local", "handle": handle] as Object,
            "content": NSNull(),
            "correction": NSNull(),
            "sourceDeclaredAt": NSNull(),
            "firstObservedAtMs": recordedAtMs,
            "recordedAtMs": recordedAtMs,
        ]
        try store.write(reserving: 3) {
            try store.put("source", id, source: id, revision: rowRevision, payload: bytes(metadata))
            if let body {
                let content: Object = [
                    "schemaVersion": 1,
                    "contentRevision": contentRevision,
                    "purpose": purpose,
                    "originalSha256": digest,
                    "body": body,
                    "method": "original_text",
                    "methodVersion": "utf8-v1",
                    "anchor": ["kind": "text", "startByte": 0, "endByte": raw.count],
                ]
                try store.put("interpretation", id, source: id, revision: rowRevision, payload: bytes(content))
            } else {
                try store.sql("DELETE FROM records WHERE kind='interpretation' AND id=?", [id])
            }
            if let correctionBody {
                let correction: Object = [
                    "schemaVersion": 1,
                    "correctionRevision": max(1, rowRevision - 1),
                    "body": correctionBody,
                    "recordedAtMs": recordedAtMs + 1_000,
                ]
                try store.put("correction", id, source: id, revision: rowRevision, payload: bytes(correction))
            } else {
                try store.sql("DELETE FROM records WHERE kind='correction' AND id=?", [id])
            }
        }
        metadata.removeAll()
        return try versionData(rowRevision: rowRevision, contentRevision: contentRevision, sourceEpoch: sourceEpoch)
    }

    private func nonceCount(_ store: ProtectedStore) throws -> Int64 {
        try store.count("SELECT count(*) FROM nonces")
    }

    func testCreateReadReopenOrderingPendingMediaAndEncryptedStorage() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-prep-plan-reopen-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()

        let titleCanary = "강릉 주말 해변 준비 PLAN-CANARY"
        let goalCanary = "원본 사진과 음성 메모만 확인 GOAL-CANARY"
        let noteBodyCanary = "PRIVATE NOTE BODY CANARY FOR PREP"
        let photoID = "src-photo-pending"
        let videoID = "src-video-pending"
        let voiceID = "src-voice-pending"
        let noteID = "src-note-text"
        let webID = "src-web-reference"

        do {
            let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
            defer { try? store.close() }
            XCTAssertThrowsError(try store.localPreparationPlans()) { XCTAssertEqual($0 as? StoreError, .notReady) }
            try store.recover(authority: authority())
            let generation = try store.generation()

            let photoVer = try seedSource(in: store, id: photoID, kind: "photo", origin: "own_capture",
                                          originalBytes: Data([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10]), body: nil)
            let videoVer = try seedSource(in: store, id: videoID, kind: "video", origin: "unknown_import",
                                          originalBytes: Data("synthetic-mp4-bytes".utf8), body: nil)
            let voiceVer = try seedSource(in: store, id: voiceID, kind: "audio", origin: "own_capture",
                                          originalBytes: Data("RIFFsyntheticWAVE".utf8), body: nil)
            let noteVer = try seedSource(in: store, id: noteID, kind: "note", origin: "own_capture",
                                         originalBytes: Data(noteBodyCanary.utf8), body: noteBodyCanary, purpose: "own_record")
            let webVer = try seedSource(in: store, id: webID, kind: "web", origin: "unknown_import",
                                        originalBytes: Data("Saved beach article".utf8), body: "Saved beach article", purpose: "reference")

            let beforePhoto = try XCTUnwrap(store.source(photoID))
            let beforeNote = try XCTUnwrap(store.source(noteID))

            // Both top-level and nested PreparationSourceSelection spellings refer to the same type.
            let nestedSelection = ProtectedStore.PreparationSourceSelection(sourceID: photoID, expectedVersion: photoVer)
            let topLevelSelection = PreparationSourceSelection(sourceID: videoID, expectedVersion: videoVer)

            // Real empty plan with optional empty goal.
            try store.createLocalPreparationPlan(
                id: "plan-z-earliest",
                title: "  빈 준비 초안  ",
                goal: "   ",
                createdAtMs: 1_000,
                sources: [],
                generation: generation
            )
            // Created out of ID order and with same timestamp tie-break check.
            try store.createLocalPreparationPlan(
                id: "plan-b-tie",
                title: titleCanary,
                goal: goalCanary,
                createdAtMs: 2_000,
                sources: [
                    nestedSelection,
                    topLevelSelection,
                    PreparationSourceSelection(sourceID: voiceID, expectedVersion: voiceVer),
                    PreparationSourceSelection(sourceID: noteID, expectedVersion: noteVer),
                    PreparationSourceSelection(sourceID: webID, expectedVersion: webVer),
                ],
                generation: generation
            )
            try store.createLocalPreparationPlan(
                id: "plan-a-tie",
                title: "같은 시각 다른 준비",
                goal: "순서 결정성 확인",
                createdAtMs: 2_000,
                sources: [PreparationSourceSelection(sourceID: voiceID, expectedVersion: voiceVer)],
                generation: generation
            )

            // Prep inclusion must not mutate Sources or imply any visit status.
            XCTAssertEqual(try store.source(photoID), beforePhoto)
            XCTAssertEqual(try store.source(noteID), beforeNote)

            let expectedPlans = [
                ProtectedStore.LocalPreparationPlan(
                    id: "plan-z-earliest",
                    title: "빈 준비 초안",
                    goal: "",
                    createdAtMs: 1_000,
                    sourceIDs: [],
                    needsReviewCount: 0
                ),
                ProtectedStore.LocalPreparationPlan(
                    id: "plan-a-tie",
                    title: "같은 시각 다른 준비",
                    goal: "순서 결정성 확인",
                    createdAtMs: 2_000,
                    sourceIDs: [voiceID],
                    needsReviewCount: 0
                ),
                ProtectedStore.LocalPreparationPlan(
                    id: "plan-b-tie",
                    title: titleCanary,
                    goal: goalCanary,
                    createdAtMs: 2_000,
                    sourceIDs: [photoID, videoID, voiceID, noteID, webID],
                    needsReviewCount: 0
                ),
            ]
            XCTAssertEqual(try store.localPreparationPlans(), expectedPlans)

            // Verify no plaintext title, goal, source body, or attached source IDs appear in any file under root.
            for case let url as URL in FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])! {
                if try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                    let bytes = try Data(contentsOf: url)
                    for canary in [titleCanary, goalCanary, noteBodyCanary, "빈 준비 초안"] {
                        XCTAssertNil(bytes.range(of: Data(canary.utf8)), "plaintext leaked in \(url.lastPathComponent)")
                    }
                }
            }

            // Plan payload itself must not store any record body.
            let planRow = try XCTUnwrap(store.stored("local_preparation_plan", "plan-b-tie"))
            let planPayload = try store.unseal(planRow)
            XCTAssertNil(planPayload.range(of: Data(noteBodyCanary.utf8)))
        }

        // Reopen store: gated until recover(authority:), then plans survive intact.
        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? reopened.close() }
        XCTAssertThrowsError(try reopened.localPreparationPlans()) { XCTAssertEqual($0 as? StoreError, .notReady) }
        XCTAssertThrowsError(try reopened.createLocalPreparationPlan(
            id: "plan-blocked", title: "Blocked", goal: "", createdAtMs: 3_000, sources: [], generation: 1
        )) { XCTAssertEqual($0 as? StoreError, .notReady) }
        XCTAssertThrowsError(try reopened.addLocalPreparationSources(
            [], to: "plan-b-tie", generation: 1
        )) { XCTAssertEqual($0 as? StoreError, .notReady) }

        try reopened.recover(authority: authority())
        let restored = try reopened.localPreparationPlans()
        XCTAssertEqual(restored.map(\.id), ["plan-z-earliest", "plan-a-tie", "plan-b-tie"])
        XCTAssertEqual(restored.last?.sourceIDs, [photoID, videoID, voiceID, noteID, webID])
        XCTAssertEqual(restored.last?.needsReviewCount, 0)
    }

    func testStaleHiddenOriginMissingAndDeletedSourcesCountAsNeedsReviewWithoutStaleIDs() throws {
        try withStore { store, _, _ in
            let generation = try store.generation()
            let vCorrected = try seedSource(in: store, id: "s-corrected", kind: "note", body: "Original note")
            let vHidden = try seedSource(in: store, id: "s-hidden", kind: "photo", body: nil)
            let vMissing = try seedSource(in: store, id: "s-missing", kind: "audio", body: nil)
            let vDeleted = try seedSource(in: store, id: "s-deleted", kind: "web", origin: "unknown_import", body: "Saved page")
            let vCurrent = try seedSource(in: store, id: "s-current", kind: "video", origin: "attested_own_import", body: nil)

            try store.createLocalPreparationPlan(
                id: "plan-review",
                title: "정정 및 삭제 확인",
                goal: "오래된 근거 제외",
                createdAtMs: 10_000,
                sources: [
                    PreparationSourceSelection(sourceID: "s-corrected", expectedVersion: vCorrected),
                    PreparationSourceSelection(sourceID: "s-hidden", expectedVersion: vHidden),
                    PreparationSourceSelection(sourceID: "s-missing", expectedVersion: vMissing),
                    PreparationSourceSelection(sourceID: "s-deleted", expectedVersion: vDeleted),
                    PreparationSourceSelection(sourceID: "s-current", expectedVersion: vCurrent),
                ],
                generation: generation
            )

            // Mutate four of the five sources; keep s-current untouched.
            let vCorrectedNew = try seedSource(in: store, id: "s-corrected", kind: "note", rowRevision: 2,
                                               body: "Original note", correctionBody: "Corrected note")
            _ = try seedSource(in: store, id: "s-hidden", kind: "photo", status: "hidden", rowRevision: 2, body: nil)
            _ = try seedSource(in: store, id: "s-missing", kind: "audio", status: "origin_missing", rowRevision: 2, body: nil)

            // Tombstone s-deleted AND an unrelated tombstone matching the plan's internal source tag.
            let internalTag = "local_preparation_plan:" + MemoedStore.hash(Data("plan-review".utf8))
            try store.recover(authority: authority(sequence: 1, tombstones: [
                ["sourceId": "s-deleted", "sourceEpoch": 2, "rowRevision": 2],
                ["sourceId": "plan-review", "sourceEpoch": 2, "rowRevision": 2],
                ["sourceId": internalTag, "sourceEpoch": 2, "rowRevision": 2],
            ]))

            let afterMutations = try XCTUnwrap(store.localPreparationPlans().first)
            XCTAssertEqual(afterMutations.id, "plan-review")
            XCTAssertEqual(afterMutations.sourceIDs, ["s-current"])
            XCTAssertEqual(afterMutations.needsReviewCount, 4)

            // Trying to re-add s-corrected at its old version must fail atomically.
            XCTAssertThrowsError(try store.addLocalPreparationSources(
                [PreparationSourceSelection(sourceID: "s-corrected", expectedVersion: vCorrected)],
                to: "plan-review",
                generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .conflict) }

            // Re-adding s-corrected at its validated new exact version refreshes it without duplicating its ID.
            try store.addLocalPreparationSources(
                [PreparationSourceSelection(sourceID: "s-corrected", expectedVersion: vCorrectedNew)],
                to: "plan-review",
                generation: generation
            )
            let refreshed = try XCTUnwrap(store.localPreparationPlans().first)
            XCTAssertEqual(refreshed.sourceIDs, ["s-corrected", "s-current"])
            XCTAssertEqual(refreshed.needsReviewCount, 3)
        }
    }

    func testAtomicValidationRejectsInvalidSampleSharedStaleAndMalformedInputs() throws {
        try withStore { store, _, _ in
            let generation = try store.generation()
            let validVer = try seedSource(in: store, id: "s-valid", kind: "photo", body: nil)
            let sampleVer = try seedSource(in: store, id: "s-sample", kind: "note", isSample: true, body: "Sample")
            let sharedVer = try seedSource(in: store, id: "s-shared", kind: "web", origin: "shared", body: "Shared")
            let hiddenVer = try seedSource(in: store, id: "s-hidden", kind: "audio", status: "hidden", body: nil)
            let missingOrigVer = try seedSource(in: store, id: "s-origin-missing", kind: "note", status: "origin_missing", body: "Missing")
            let staleVer = try versionData(rowRevision: 2, contentRevision: 1, sourceEpoch: 1)

            let validSel = PreparationSourceSelection(sourceID: "s-valid", expectedVersion: validVer)
            let invalidBatches: [[PreparationSourceSelection]] = [
                [validSel, PreparationSourceSelection(sourceID: "s-sample", expectedVersion: sampleVer)],
                [validSel, PreparationSourceSelection(sourceID: "s-shared", expectedVersion: sharedVer)],
                [validSel, PreparationSourceSelection(sourceID: "s-hidden", expectedVersion: hiddenVer)],
                [validSel, PreparationSourceSelection(sourceID: "s-origin-missing", expectedVersion: missingOrigVer)],
                [validSel, PreparationSourceSelection(sourceID: "s-valid", expectedVersion: staleVer)],
                [validSel, PreparationSourceSelection(sourceID: "s-does-not-exist", expectedVersion: validVer)],
            ]

            for (idx, batch) in invalidBatches.enumerated() {
                XCTAssertThrowsError(try store.createLocalPreparationPlan(
                    id: "plan-invalid-\(idx)", title: "Should fail", goal: "", createdAtMs: 100,
                    sources: batch, generation: generation
                )) { XCTAssertEqual($0 as? StoreError, .conflict, "batch \(idx)") }
            }
            XCTAssertEqual(try store.localPreparationPlans(), [])

            // Create an empty base plan and verify addLocalPreparationSources also fails atomically.
            try store.createLocalPreparationPlan(
                id: "plan-base", title: "Base", goal: "", createdAtMs: 100, sources: [], generation: generation
            )
            for (idx, batch) in invalidBatches.enumerated() {
                XCTAssertThrowsError(try store.addLocalPreparationSources(batch, to: "plan-base", generation: generation)) {
                    XCTAssertEqual($0 as? StoreError, .conflict, "add batch \(idx)")
                }
            }
            XCTAssertEqual(try store.localPreparationPlans().first?.sourceIDs, [])

            // Missing planID rejects with conflict.
            XCTAssertThrowsError(try store.addLocalPreparationSources([validSel], to: "plan-missing", generation: generation)) {
                XCTAssertEqual($0 as? StoreError, .conflict)
            }

            // Pure input validation fails with .invalidInput and reserves 0 nonces.
            let noncesBefore = try nonceCount(store)
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "../bad", title: "Valid", goal: "", createdAtMs: 1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-blank", title: "   \n\t ", goal: "", createdAtMs: 1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-ctrl", title: "Bad\0Title", goal: "", createdAtMs: 1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-ctrl-goal", title: "Good", goal: "Bad\u{0007}Goal", createdAtMs: 1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-long-title", title: String(repeating: "a", count: 1_025), goal: "", createdAtMs: 1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-long-goal", title: "Good", goal: String(repeating: "g", count: 4_097), createdAtMs: 1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-neg-time", title: "Good", goal: "", createdAtMs: -1, sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-bad-ver", title: "Good", goal: "", createdAtMs: 1,
                sources: [PreparationSourceSelection(sourceID: "s-valid", expectedVersion: Data("{\"rowRevision\":true}".utf8))],
                generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-extra-ver", title: "Good", goal: "", createdAtMs: 1,
                sources: [PreparationSourceSelection(
                    sourceID: "s-valid",
                    expectedVersion: try bytes(["rowRevision": 1, "contentRevision": 1, "sourceEpoch": 1, "extra": 1])
                )],
                generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertEqual(try nonceCount(store), noncesBefore)
        }
    }

    func testIdempotencyDeduplicationAndNonceDiscipline() throws {
        try withStore { store, _, _ in
            let generation = try store.generation()
            let v1 = try seedSource(in: store, id: "s-1", kind: "note", body: "One")
            let v2 = try seedSource(in: store, id: "s-2", kind: "photo", body: nil)
            let s1 = PreparationSourceSelection(sourceID: "s-1", expectedVersion: v1)
            let s2 = PreparationSourceSelection(sourceID: "s-2", expectedVersion: v2)

            let beforeCreate = try nonceCount(store)
            try store.createLocalPreparationPlan(
                id: "plan-idem", title: "Trip", goal: "Checklist", createdAtMs: 5_000,
                sources: [s1, s1], generation: generation
            )
            let afterCreate = try nonceCount(store)
            XCTAssertEqual(afterCreate - beforeCreate, 1)
            XCTAssertEqual(try store.localPreparationPlans().first?.sourceIDs, ["s-1"])

            // Exact create retry is idempotent and consumes 0 additional nonces.
            try store.createLocalPreparationPlan(
                id: "plan-idem", title: "Trip", goal: "Checklist", createdAtMs: 5_000,
                sources: [s1], generation: generation
            )
            XCTAssertEqual(try nonceCount(store), afterCreate)

            // Conflicting create for same ID fails with .conflict.
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-idem", title: "Other Trip", goal: "Checklist", createdAtMs: 5_000,
                sources: [s1], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .conflict) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-idem", title: "Trip", goal: "Checklist", createdAtMs: 5_001,
                sources: [s1], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .conflict) }
            XCTAssertThrowsError(try store.createLocalPreparationPlan(
                id: "plan-idem", title: "Trip", goal: "Checklist", createdAtMs: 5_000,
                sources: [], generation: generation
            )) { XCTAssertEqual($0 as? StoreError, .conflict) }

            // Adding duplicate s1 + new s2 deduplicates and consumes 1 nonce.
            let beforeAdd = try nonceCount(store)
            try store.addLocalPreparationSources([s1, s2, s2], to: "plan-idem", generation: generation)
            let afterAdd = try nonceCount(store)
            XCTAssertEqual(afterAdd - beforeAdd, 1)
            XCTAssertEqual(try store.localPreparationPlans().first?.sourceIDs, ["s-1", "s-2"])

            // Retrying the add and adding empty [] are idempotent no-ops consuming 0 nonces.
            try store.addLocalPreparationSources([s1, s2], to: "plan-idem", generation: generation)
            try store.addLocalPreparationSources([], to: "plan-idem", generation: generation)
            XCTAssertEqual(try nonceCount(store), afterAdd)
            XCTAssertEqual(try store.localPreparationPlans().first?.sourceIDs, ["s-1", "s-2"])
        }
    }

    func testConcurrentAddsAcrossPeerConnectionsMergeWithoutLostItems() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-prep-plan-concurrent-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let left = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? left.close() }
        let right = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? right.close() }

        try left.recover(authority: authority())
        try right.recover(authority: authority())
        let generation = try left.generation()

        let total = 24
        var selections: [PreparationSourceSelection] = []
        for idx in 0..<total {
            let id = String(format: "s-concurrent-%02d", idx)
            let kind = ["photo", "video", "audio", "note"][idx % 4]
            let ver = try seedSource(in: left, id: id, kind: kind, body: kind == "note" ? "Note \(idx)" : nil)
            selections.append(PreparationSourceSelection(sourceID: id, expectedVersion: ver))
        }

        try left.createLocalPreparationPlan(
            id: "plan-shared-writer", title: "동시 추가 병합", goal: "항목 유실 없음",
            createdAtMs: 9_000, sources: [], generation: generation
        )

        let immutableSelections = selections
        try await withThrowingTaskGroup(of: Void.self) { group in
            for idx in 0..<total {
                let connection = idx.isMultiple(of: 2) ? left : right
                let batch = idx > 0 ? [immutableSelections[idx - 1], immutableSelections[idx]] : [immutableSelections[idx]]
                group.addTask {
                    try connection.addLocalPreparationSources(batch, to: "plan-shared-writer", generation: generation)
                }
            }
            try await group.waitForAll()
        }

        let planLeft = try XCTUnwrap(left.localPreparationPlans().first)
        let planRight = try XCTUnwrap(right.localPreparationPlans().first)
        XCTAssertEqual(planLeft, planRight)
        XCTAssertEqual(planLeft.sourceIDs.count, total)
        XCTAssertEqual(Set(planLeft.sourceIDs), Set(immutableSelections.map(\.sourceID)))
        XCTAssertEqual(planLeft.needsReviewCount, 0)
    }

    func testKeyRotationDeleteAllGenerationFencingAndTamperAuthentication() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-prep-plan-lifecycle-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? store.close() }
        try store.recover(authority: authority())
        let gen1 = try store.generation()

        let v1 = try seedSource(in: store, id: "s-rot-1", kind: "audio", body: nil)
        let v2 = try seedSource(in: store, id: "s-rot-2", kind: "photo", body: nil)

        try store.createLocalPreparationPlan(
            id: "plan-rot-1", title: "Key v1 Plan", goal: "Before rotation", createdAtMs: 1_000,
            sources: [PreparationSourceSelection(sourceID: "s-rot-1", expectedVersion: v1)],
            generation: gen1
        )
        XCTAssertEqual(try store.stored("local_preparation_plan", "plan-rot-1")?.keyVersion, 1)

        // Rotate active key to v2: v1 plan remains readable, new writes seal with v2.
        XCTAssertEqual(try store.rotateKey(), 2)
        XCTAssertEqual(try store.localPreparationPlans().map(\.id), ["plan-rot-1"])

        try store.createLocalPreparationPlan(
            id: "plan-rot-2", title: "Key v2 Plan", goal: "After rotation", createdAtMs: 2_000,
            sources: [], generation: gen1
        )
        try store.addLocalPreparationSources(
            [PreparationSourceSelection(sourceID: "s-rot-2", expectedVersion: v2)],
            to: "plan-rot-1", generation: gen1
        )
        XCTAssertEqual(try store.stored("local_preparation_plan", "plan-rot-1")?.keyVersion, 2)
        XCTAssertEqual(try store.stored("local_preparation_plan", "plan-rot-2")?.keyVersion, 2)
        XCTAssertEqual(try store.localPreparationPlans().first?.sourceIDs, ["s-rot-1", "s-rot-2"])

        // Tampering with ciphertext fails closed with .authentication.
        var tampered = try XCTUnwrap(store.stored("local_preparation_plan", "plan-rot-2"))
        let intact = tampered
        tampered.ciphertext[0] ^= 0xFF
        try store.write { try store.save(tampered) }
        XCTAssertThrowsError(try store.localPreparationPlans()) { XCTAssertEqual($0 as? StoreError, .authentication) }
        try store.write { try store.save(intact) }
        XCTAssertEqual(try store.localPreparationPlans().count, 2)

        // deleteAll erases all plans without creating synthetic plan tombstones and fences old generation.
        let gen2 = try store.deleteAll()
        XCTAssertEqual(gen2, gen1 + 1)
        let internalTag1 = "local_preparation_plan:" + MemoedStore.hash(Data("plan-rot-1".utf8))
        let internalTag2 = "local_preparation_plan:" + MemoedStore.hash(Data("plan-rot-2".utf8))
        XCTAssertNil(try store.tombstone("plan-rot-1"))
        XCTAssertNil(try store.tombstone("plan-rot-2"))
        XCTAssertNil(try store.tombstone(internalTag1))
        XCTAssertNil(try store.tombstone(internalTag2))
        XCTAssertEqual(try store.count("SELECT count(*) FROM records WHERE kind='local_preparation_plan'"), 0)

        try store.recover(authority: authority())
        XCTAssertEqual(try store.localPreparationPlans(), [])

        // Stale generation is fenced.
        XCTAssertThrowsError(try store.createLocalPreparationPlan(
            id: "plan-stale-gen", title: "Stale", goal: "", createdAtMs: 3_000, sources: [], generation: gen1
        )) { XCTAssertEqual($0 as? StoreError, .staleGeneration) }
        XCTAssertThrowsError(try store.addLocalPreparationSources(
            [], to: "plan-rot-1", generation: gen1
        )) { XCTAssertEqual($0 as? StoreError, .staleGeneration) }

        // New generation can cleanly create a plan reusing the old ID.
        try store.createLocalPreparationPlan(
            id: "plan-rot-1", title: "Fresh Generation Plan", goal: "", createdAtMs: 4_000, sources: [], generation: gen2
        )
        XCTAssertEqual(try store.localPreparationPlans(), [
            ProtectedStore.LocalPreparationPlan(
                id: "plan-rot-1", title: "Fresh Generation Plan", goal: "",
                createdAtMs: 4_000, sourceIDs: [], needsReviewCount: 0
            )
        ])
    }

    func testUpdateRemoveSourceAndDeletePlanPreserveRevisionSafetyAndIsolateSourcesAndSiblingPlans() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-prep-plan-mutate-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let keys = FixtureKeys()
        let updatedTitleCanary = "수정된 속초 주말 준비 TITLE-CANARY"
        let updatedGoalCanary = "체크리스트와 원본 음성만 확인 GOAL-CANARY"

        do {
            let store = try ProtectedStore(root: root, ownerID: owner, keys: keys)
            defer { try? store.close() }
            try store.recover(authority: authority())
            let gen = try store.generation()

            let vNote = try seedSource(in: store, id: "s-keep-note", kind: "note", body: "Important note body")
            let vPhoto = try seedSource(in: store, id: "s-keep-photo", kind: "photo",
                                        originalBytes: Data([0xFF, 0xD8, 0xFF, 0xE0, 0x11, 0x22]), body: nil)
            let vStale = try seedSource(in: store, id: "s-stale-voice", kind: "audio",
                                        originalBytes: Data("RIFFvoiceWAVE".utf8), body: nil)

            let beforeNote = try XCTUnwrap(store.source("s-keep-note"))
            let beforePhoto = try XCTUnwrap(store.source("s-keep-photo"))
            let beforePhotoBytes = try store.original(sourceID: "s-keep-photo")
            let beforeStaleBytes = try store.original(sourceID: "s-stale-voice")

            // Also keep an unrelated legacy local_preparation pin on s-keep-note.
            try store.recordLocalPreparation(sourceID: "s-keep-note", generation: gen, expectedVersion: vNote)

            try store.createLocalPreparationPlan(
                id: "plan-target",
                title: "원래 준비 이름",
                goal: "원래 목적",
                createdAtMs: 1_000,
                sources: [
                    PreparationSourceSelection(sourceID: "s-keep-note", expectedVersion: vNote),
                    PreparationSourceSelection(sourceID: "s-keep-photo", expectedVersion: vPhoto),
                    PreparationSourceSelection(sourceID: "s-stale-voice", expectedVersion: vStale),
                ],
                generation: gen
            )
            try store.createLocalPreparationPlan(
                id: "plan-sibling",
                title: "다른 준비 계획",
                goal: "영향 없어야 함",
                createdAtMs: 2_000,
                sources: [
                    PreparationSourceSelection(sourceID: "s-keep-note", expectedVersion: vNote),
                    PreparationSourceSelection(sourceID: "s-keep-photo", expectedVersion: vPhoto),
                ],
                generation: gen
            )

            // Make s-stale-voice stale (rowRevision 1 -> 2) so it counts toward needsReviewCount.
            _ = try seedSource(in: store, id: "s-stale-voice", kind: "audio", rowRevision: 2,
                               originalBytes: Data("RIFFvoiceWAVE".utf8), body: nil)
            XCTAssertEqual(try store.localPreparationPlans().first?.sourceIDs, ["s-keep-note", "s-keep-photo"])
            XCTAssertEqual(try store.localPreparationPlans().first?.needsReviewCount, 1)
            XCTAssertEqual(try store.stored("local_preparation_plan", "plan-target")?.revision, 1)

            // 1. Update title & goal after key rotation: advances revision 1 -> 2, re-seals under key v2, keeps sources & needsReviewCount.
            XCTAssertEqual(try store.rotateKey(), 2)
            let noncesBeforeUpdate = try nonceCount(store)
            try store.updateLocalPreparationPlan(
                id: "plan-target",
                title: "  \(updatedTitleCanary)  ",
                goal: "  \(updatedGoalCanary)  ",
                generation: gen
            )
            XCTAssertEqual(try nonceCount(store) - noncesBeforeUpdate, 1)
            let updatedRow = try XCTUnwrap(store.stored("local_preparation_plan", "plan-target"))
            XCTAssertEqual(updatedRow.revision, 2)
            XCTAssertEqual(updatedRow.keyVersion, 2)

            // Idempotent update retry consumes 0 nonces and keeps revision at 2.
            let noncesAfterUpdate = try nonceCount(store)
            try store.updateLocalPreparationPlan(
                id: "plan-target",
                title: updatedTitleCanary,
                goal: updatedGoalCanary,
                generation: gen
            )
            XCTAssertEqual(try nonceCount(store), noncesAfterUpdate)
            XCTAssertEqual(try store.stored("local_preparation_plan", "plan-target")?.revision, 2)

            let afterUpdate = try XCTUnwrap(store.localPreparationPlans().first)
            XCTAssertEqual(afterUpdate, ProtectedStore.LocalPreparationPlan(
                id: "plan-target",
                title: updatedTitleCanary,
                goal: updatedGoalCanary,
                createdAtMs: 1_000,
                sourceIDs: ["s-keep-note", "s-keep-photo"],
                needsReviewCount: 1
            ))

            // Invalid updates reject without mutating state or reserving nonces.
            XCTAssertThrowsError(try store.updateLocalPreparationPlan(
                id: "plan-target", title: "   ", goal: "ok", generation: gen
            )) { XCTAssertEqual($0 as? StoreError, .invalidInput) }
            XCTAssertThrowsError(try store.updateLocalPreparationPlan(
                id: "plan-missing", title: "ok", goal: "", generation: gen
            )) { XCTAssertEqual($0 as? StoreError, .conflict) }
            XCTAssertThrowsError(try store.updateLocalPreparationPlan(
                id: "plan-target", title: "ok", goal: "", generation: gen + 1
            )) { XCTAssertEqual($0 as? StoreError, .staleGeneration) }

            // 2. Remove active source AND stale source from plan-target: revision 2 -> 3 -> 4, sibling & Sources untouched.
            try store.removeLocalPreparationSource("s-keep-note", from: "plan-target", generation: gen)
            XCTAssertEqual(try store.stored("local_preparation_plan", "plan-target")?.revision, 3)
            let noncesAfterRemove1 = try nonceCount(store)
            // Idempotent retry of remove consumes 0 nonces and keeps revision 3.
            try store.removeLocalPreparationSource("s-keep-note", from: "plan-target", generation: gen)
            XCTAssertEqual(try nonceCount(store), noncesAfterRemove1)
            XCTAssertEqual(try store.stored("local_preparation_plan", "plan-target")?.revision, 3)

            // Removing stale entry clears its needsReviewCount contribution.
            try store.removeLocalPreparationSource("s-stale-voice", from: "plan-target", generation: gen)
            XCTAssertEqual(try store.stored("local_preparation_plan", "plan-target")?.revision, 4)

            let afterRemovals = try store.localPreparationPlans()
            XCTAssertEqual(afterRemovals, [
                ProtectedStore.LocalPreparationPlan(
                    id: "plan-target",
                    title: updatedTitleCanary,
                    goal: updatedGoalCanary,
                    createdAtMs: 1_000,
                    sourceIDs: ["s-keep-photo"],
                    needsReviewCount: 0
                ),
                ProtectedStore.LocalPreparationPlan(
                    id: "plan-sibling",
                    title: "다른 준비 계획",
                    goal: "영향 없어야 함",
                    createdAtMs: 2_000,
                    sourceIDs: ["s-keep-note", "s-keep-photo"],
                    needsReviewCount: 0
                ),
            ])

            // Remove missing plan or stale generation rejects cleanly.
            XCTAssertThrowsError(try store.removeLocalPreparationSource("s-keep-photo", from: "plan-missing", generation: gen)) {
                XCTAssertEqual($0 as? StoreError, .conflict)
            }
            XCTAssertThrowsError(try store.removeLocalPreparationSource("s-keep-photo", from: "plan-target", generation: gen + 1)) {
                XCTAssertEqual($0 as? StoreError, .staleGeneration)
            }

            // No plaintext title/goal leaked on disk after encrypted update.
            for case let url as URL in FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])! {
                if try url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile == true {
                    let data = try Data(contentsOf: url)
                    XCTAssertNil(data.range(of: Data(updatedTitleCanary.utf8)), "title leaked in \(url.lastPathComponent)")
                    XCTAssertNil(data.range(of: Data(updatedGoalCanary.utf8)), "goal leaked in \(url.lastPathComponent)")
                }
            }

            // 3. Delete plan-target: consumes 0 nonces, leaves no tombstone, isolates sibling & Sources.
            let noncesBeforeDelete = try nonceCount(store)
            try store.deleteLocalPreparationPlan(id: "plan-target", generation: gen)
            XCTAssertEqual(try nonceCount(store), noncesBeforeDelete)
            XCTAssertNil(try store.stored("local_preparation_plan", "plan-target"))
            XCTAssertNil(try store.tombstone("plan-target"))
            XCTAssertNil(try store.tombstone("local_preparation_plan:" + MemoedStore.hash(Data("plan-target".utf8))))

            // Idempotent delete retry succeeds cleanly with 0 nonces.
            try store.deleteLocalPreparationPlan(id: "plan-target", generation: gen)
            XCTAssertEqual(try nonceCount(store), noncesBeforeDelete)

            // Post-delete update/add/remove on plan-target fail with .conflict.
            XCTAssertThrowsError(try store.updateLocalPreparationPlan(id: "plan-target", title: "Again", goal: "", generation: gen)) {
                XCTAssertEqual($0 as? StoreError, .conflict)
            }
            XCTAssertThrowsError(try store.addLocalPreparationSources(
                [PreparationSourceSelection(sourceID: "s-keep-photo", expectedVersion: vPhoto)],
                to: "plan-target", generation: gen
            )) { XCTAssertEqual($0 as? StoreError, .conflict) }
            XCTAssertThrowsError(try store.removeLocalPreparationSource("s-keep-photo", from: "plan-target", generation: gen)) {
                XCTAssertEqual($0 as? StoreError, .conflict)
            }

            // Stale generation and invalid ID on delete fail closed.
            XCTAssertThrowsError(try store.deleteLocalPreparationPlan(id: "plan-sibling", generation: gen + 1)) {
                XCTAssertEqual($0 as? StoreError, .staleGeneration)
            }
            XCTAssertThrowsError(try store.deleteLocalPreparationPlan(id: "../bad", generation: gen)) {
                XCTAssertEqual($0 as? StoreError, .invalidInput)
            }

            // Sibling plan, all Sources, originals, and legacy local_preparation pin are untouched.
            XCTAssertEqual(try store.source("s-keep-note"), beforeNote)
            XCTAssertEqual(try store.source("s-keep-photo"), beforePhoto)
            XCTAssertEqual(try store.original(sourceID: "s-keep-photo"), beforePhotoBytes)
            XCTAssertEqual(try store.original(sourceID: "s-stale-voice"), beforeStaleBytes)
            XCTAssertEqual(try store.localPreparationSources().count, 1)
            XCTAssertEqual(try store.localPreparationPlans(), [
                ProtectedStore.LocalPreparationPlan(
                    id: "plan-sibling",
                    title: "다른 준비 계획",
                    goal: "영향 없어야 함",
                    createdAtMs: 2_000,
                    sourceIDs: ["s-keep-note", "s-keep-photo"],
                    needsReviewCount: 0
                ),
            ])
        }

        // Reopen store: deleted plan stays gone, sibling plan persists intact, mutations gated until recovery.
        let reopened = try ProtectedStore(root: root, ownerID: owner, keys: keys)
        defer { try? reopened.close() }
        XCTAssertThrowsError(try reopened.updateLocalPreparationPlan(id: "plan-sibling", title: "X", goal: "", generation: 1)) {
            XCTAssertEqual($0 as? StoreError, .notReady)
        }
        XCTAssertThrowsError(try reopened.removeLocalPreparationSource("s-keep-note", from: "plan-sibling", generation: 1)) {
            XCTAssertEqual($0 as? StoreError, .notReady)
        }
        XCTAssertThrowsError(try reopened.deleteLocalPreparationPlan(id: "plan-sibling", generation: 1)) {
            XCTAssertEqual($0 as? StoreError, .notReady)
        }

        try reopened.recover(authority: authority())
        XCTAssertEqual(try reopened.localPreparationPlans().map(\.id), ["plan-sibling"])
        XCTAssertEqual(try reopened.localPreparationPlans().first?.sourceIDs, ["s-keep-note", "s-keep-photo"])

        // Tampered row fails closed on deleteLocalPreparationPlan instead of silently removing tampered data.
        var tampered = try XCTUnwrap(reopened.stored("local_preparation_plan", "plan-sibling"))
        tampered.ciphertext[0] ^= 0xFF
        try reopened.write { try reopened.save(tampered) }
        XCTAssertThrowsError(try reopened.deleteLocalPreparationPlan(id: "plan-sibling", generation: 1)) {
            XCTAssertEqual($0 as? StoreError, .authentication)
        }
    }
}
