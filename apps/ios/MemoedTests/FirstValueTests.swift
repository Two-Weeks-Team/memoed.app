import AVFAudio
import CryptoKit
import Foundation
import MemoedStore
import Testing
import UIKit
@testable import Memoed

@Suite("Protected iOS first value")
struct FirstValueTests {
    @Test func testFirstValueJourneyPersistsAfterRelaunch() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let empty = try await app.search("등대")
        #expect(empty.cards.isEmpty)

        let originalText = "Café 등대 주차 안내"
        let sourceID = try await app.saveNote(originalText)
        let lookup = try await app.search("등대")
        let evidence = try #require(lookup.cards.first)
        #expect(evidence.sourceID == sourceID)
        #expect(try await app.openOriginalText(evidence) == "등대")

        let preparation = try await app.prepare(evidence)
        #expect(preparation.sourceID == sourceID)

        try await app.correct(evidence, body: "해변 셔틀 안내")
        #expect(try await app.preparations().isEmpty)
        #expect(try await app.search("등대").cards.isEmpty)
        try await app.close()

        let reopened = try AppServices(root: root)
        let corrected = try await reopened.search("셔틀")
        let newEvidence = try #require(corrected.cards.first)
        #expect(newEvidence.sourceID == sourceID)
        #expect(newEvidence.matchOrigin == "user_correction")
        #expect(try await reopened.openOriginalText(newEvidence) == originalText)
        try await reopened.close()
    }

    @Test func testShareApprovesOnlyThePreviewedUTF8Excerpt() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let outsideExcerpt = "SYNTHETIC-OUTSIDE-PREVIEW"
        let original = "Lighthouse cafe\u{301} 등대 🧭 " + String(repeating: "바다 ", count: 140) + outsideExcerpt
        let sourceID = try await app.saveNote(original)
        let lookup = try await app.search("lighthouse")
        let evidence = try #require(lookup.cards.first)
        let preview = try await app.previewShare(evidence)
        #expect(Data(preview.text.utf8) == Data(evidence.excerpt.utf8))
        #expect(preview.text.hasPrefix("Lighthouse cafe\u{301} 등대 🧭 "))
        #expect(preview.text.utf8.count <= 512)
        #expect(!preview.text.contains(outsideExcerpt))

        let approved = try await app.approveShare(preview)
        #expect(approved.activityItems.map { Data($0.utf8) } == [Data(preview.text.utf8)])
        let library = try await app.library()
        let record = try #require(library.entries.first { $0.id == sourceID })
        #expect(try await app.original(record) == Data(original.utf8))
        try await app.close()
    }

    @Test func testRevisionChangeRequiresANewSharePreview() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        _ = try await app.saveNote("Harbor opens at noon")
        let initial = try await app.search("harbor")
        let evidence = try #require(initial.cards.first)
        let preview = try await app.previewShare(evidence)
        try await app.correct(evidence, body: "Harbor opens in the evening")

        await #expect(throws: AppServices.Error.staleEvidence) { try await app.approveShare(preview) }
        let updated = try await app.search("harbor")
        let current = try #require(updated.cards.first)
        let currentPreview = try await app.previewShare(current)
        #expect(try await app.approveShare(currentPreview).activityItems == ["Harbor opens in the evening"])
        try await app.close()
    }

    @Test func testShareWaitsForProtectedStoreRecovery() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let files = FileManager.default
        defer { try? files.removeItem(at: root) }

        let app = try AppServices(root: root)
        let id = try await app.saveNote("Recovery lighthouse")
        let lookup = try await app.search("lighthouse")
        let evidence = try #require(lookup.cards.first)
        let preview = try await app.previewShare(evidence)

        let writer = try ProtectedStore(root: root, ownerID: "device-local")
        defer { try? writer.close() }
        let authority = try JSONSerialization.data(withJSONObject: [
            "schemaVersion": 1, "policyVersion": 1, "ownerId": writer.ownerID, "sequence": 0,
            "confirmed": true, "tombstones": [],
        ])
        let media = root.appendingPathComponent("Media", isDirectory: true)
        let parked = root.appendingPathComponent("ParkedMedia", isDirectory: true)
        try files.moveItem(at: media, to: parked)
        #expect(throws: CocoaError.self) { try writer.recover(authority: authority) }
        #expect(try writer.source(id) != nil)
        await #expect(throws: StoreError.notReady) { try await app.previewShare(evidence) }
        await #expect(throws: StoreError.notReady) { try await app.approveShare(preview) }

        try files.moveItem(at: parked, to: media)
        try writer.recover(authority: authority)
        #expect(try await app.approveShare(preview).activityItems == ["Recovery lighthouse"])
        try await app.close()
    }

    @Test func testShareDoesNotRequireTheOriginalFile() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let writer = try ProtectedStore(root: root, ownerID: "device-local")
        defer { try? writer.close() }
        try writer.recover(authority: JSONSerialization.data(withJSONObject: [
            "schemaVersion": 1, "policyVersion": 1, "ownerId": writer.ownerID, "sequence": 0,
            "confirmed": true, "tombstones": [],
        ]))
        let id = UUID().uuidString
        let body = "Synthetic lighthouse with a missing original"
        let digest = SHA256.hash(data: Data(body.utf8)).map { String(format: "%02x", $0) }.joined()
        let source: [String: Any] = [
            "schemaVersion": 1, "id": id, "ownerId": writer.ownerID, "kind": "note",
            "origin": "own_capture", "isSample": false, "status": "origin_missing", "uploadStatus": "pending",
            "rowRevision": 1, "contentRevision": 1, "sourceEpoch": 1, "firstObservedAtMs": 10, "recordedAtMs": 10,
            "original": ["sha256": digest, "bytes": body.utf8.count, "availability": "missing"],
            "content": [
                "schemaVersion": 1, "contentRevision": 1, "purpose": "own_record", "originalSha256": digest,
                "body": body, "method": "original_text", "methodVersion": "utf8-v1",
                "anchor": ["kind": "text", "startByte": 0, "endByte": body.utf8.count],
            ],
        ]
        let run = UUID().uuidString
        let generation = try writer.generation()
        let clock: @Sendable () -> UInt64 = { 25 }
        let runtime = MemoedRuntime(core: MemoedNative.process,
            ports: MemoedSourceStorePorts(store: writer, sourceID: id, generation: generation, missingSourceEpoch: 1,
                                         clock: clock, original: { _ in nil }),
            journal: try writer.journal(runID: run, sourceID: id, generation: generation),
            engine: .source, clockDomain: "fixture-clock", clock: clock)
        _ = try await runtime.start(spec: JSONSerialization.data(withJSONObject: [
            "runId": run, "clockDomain": "fixture-clock", "startedAtMs": 20, "stopAtMs": 1_000,
            "mutation": ["type": "ingest", "source": source],
        ]))
        _ = try await runtime.run()

        let lookup = try await app.search("lighthouse")
        let evidence = try #require(lookup.cards.first)
        let preview = try await app.previewShare(evidence)
        #expect(try await app.approveShare(preview).activityItems == [body])
        try await app.close()
    }

    @Test func testCorrectionOnlyInvalidatesPreparationForTheCorrectedSource() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-preparation-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let firstID = try await app.saveNote("등대 주차 안내")
        let secondID = try await app.saveNote("숲길 안전 안내", purpose: .reference)
        let lighthouse = try await app.search("등대")
        let trail = try await app.search("숲길")
        let first = try #require(lighthouse.cards.first)
        let second = try #require(trail.cards.first)
        #expect(first.sourceID == firstID)
        #expect(second.sourceID == secondID)
        _ = try await app.prepare(first)
        _ = try await app.prepare(second)
        #expect(Set(try await app.preparations().map(\.sourceID)) == Set([firstID, secondID]))

        try await app.correct(first, body: "해변 셔틀 안내")
        #expect(try await app.preparations().map(\.sourceID) == [secondID])
        try await app.close()

        let reopened = try AppServices(root: root)
        let remaining = try await reopened.preparations()
        #expect(remaining.map(\.sourceID) == [secondID])
        let library = try await reopened.library()
        for (id, original) in [(firstID, "등대 주차 안내"), (secondID, "숲길 안전 안내")] {
            let record = try #require(library.entries.first { $0.id == id })
            #expect(try await reopened.original(record) == Data(original.utf8))
        }
        try await reopened.close()
    }

    @Test func testTextQuestionKeepsItsRunAndBudgetAcrossReopen() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let started = try await app.startQuestion(.text("What should I bring to the lighthouse?"), locale: .en)
        #expect(started.kind == .text)
        #expect(started.status == "deferred")
        #expect(started.ledger.limit == 2)
        #expect(started.ledger.logicalCalls == 0)
        #expect(started.ledger.reserved == 0 && started.ledger.committed == 0 && started.ledger.observedCloud == 0)
        try await app.close()

        let reopened = try AppServices(root: root)
        let restored = try #require(try await reopened.restoreQuestion())
        #expect(restored.runID == started.runID)
        #expect(restored.ledger == started.ledger)
        try await reopened.close()
    }

    @Test func testVoiceQuestionKeepsItsBudgetWithoutCreatingAMemory() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let started = try await app.startQuestion(.voice(Self.waveFixture()), locale: .ko)
        #expect(started.kind == .voice)
        #expect(started.status == "deferred")
        #expect(started.ledger.limit == 3)
        #expect(started.ledger.logicalCalls == 0)
        #expect(started.ledger.reserved == 0 && started.ledger.committed == 0 && started.ledger.observedCloud == 0)
        #expect(try await app.library().entries.isEmpty)
        try await app.close()

        let reopened = try AppServices(root: root)
        let restored = try #require(try await reopened.restoreQuestion())
        #expect(restored.kind == .voice)
        #expect(restored.runID == started.runID)
        #expect(restored.ledger == started.ledger)
        #expect(try await reopened.library().entries.isEmpty)
        try await reopened.close()
    }

    @Test func testVoiceQuestionStagingReopensWithTheStore() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let voice = try await app.voiceQuestionStaging()
        try await app.close()

        let reopened = try AppServices(root: root)
        let recovered = try await reopened.voiceQuestionStaging()
        #expect(recovered.directory == voice.directory && recovered.generation == voice.generation)
        try await reopened.close()
    }

    @Test func testQuestionRestoresAfterARefreshClaimWithoutAnOutcome() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let store = try ProtectedStore(root: root, ownerID: "device-local")
        try store.recover(authority: JSONSerialization.data(withJSONObject: [
            "schemaVersion": 1, "policyVersion": 1, "ownerId": "device-local", "sequence": 0,
            "confirmed": true, "tombstones": [],
        ]))
        let staging = try store.recordingStaging()
        let key = UUID().uuidString
        let runID = UUID().uuidString
        let now = Int64(Date().timeIntervalSince1970 * 1_000)
        let scope: [String: Any] = [
            "digest": key, "epoch": 1, "sourceRevision": 1, "serverSequence": 1,
            "cloudAi": false, "sync": false, "share": false, "sourceVersions": [], "sources": [],
        ]
        let spec = try JSONSerialization.data(withJSONObject: [
            "runId": runID, "requestKey": key, "ownerId": "device-local", "kind": "text_goal",
            "scope": scope, "lease": ["generation": staging.generation, "expiresAtMs": now + 90_000],
            "locale": "en", "nowMs": now, "deadlineMs": now + 45_000, "stopAtMs": now + 90_000,
            "inputRef": key, "inputText": "Find the saved lighthouse notes.", "records": [],
        ])
        let configuration = try JSONSerialization.data(withJSONObject: [
            "host": ["platform": "ios", "surface": "firebase_apple", "sdkVersion": "13.2.0",
                     "localApi": false, "localReady": false, "secureContext": true, "userActivation": false,
                     "noCloudGuardVerified": false, "cloudApi": false, "appCheckReady": false],
            "mode": "only_in_cloud", "localAllowed": false, "transportId": "synthetic-ios-no-dispatch",
            "modelProfile": ["id": "synthetic-text-profile", "cloudModel": "gemini-3.5-flash-lite",
                             "localModel": NSNull(), "configDigest": "synthetic-ios-v1",
                             "evidenceId": "synthetic-scope", "inputTokenLimit": 4_096, "outputTokenLimit": 1_024,
                             "modalities": ["text"], "features": [], "thinkingLevel": "MINIMAL", "languages": ["en"]],
            "bounds": [],
        ])
        let authority = try JSONSerialization.data(withJSONObject: [
            "ownerId": "device-local", "scopeDigest": key, "epoch": 1, "sourceRevision": 1,
            "cloudAi": false, "sync": false, "share": false, "deleted": false, "observedAtMs": now,
            "leaseGeneration": staging.generation, "serverSequence": 1, "sourceVersions": [],
        ])
        let journal = try store.workflowJournal(runID: runID, generation: staging.generation)
        let runtime = MemoedRuntime(core: MemoedNative.process,
                                    ports: InactiveWorkflowPorts(authoritySnapshot: authority), journal: journal)
        _ = try await runtime.start(spec: spec, configuration: configuration)
        let snapshot = try #require(await runtime.snapshot())
        let result = try JSONSerialization.jsonObject(with: snapshot) as? [String: Any]
        let state = try #require(result?["state"] as? [String: Any])
        let effect = try #require(state["pending"] as? [String: Any])
        #expect(effect["kind"] as? String == "refresh_authority")
        let effectID = try #require(effect["id"] as? String)
        let revision = try #require(state["revision"] as? UInt64)
        #expect(try await journal.claim(effectID: effectID, expectedRevision: revision))
        #expect(try await journal.loadOutcome(effectID: effectID, kind: "refresh_authority") == nil)
        let stalled = try #require(try await runtime.run())
        let stalledView = try JSONSerialization.jsonObject(with: stalled) as? [String: Any]
        #expect(stalledView?["status"] as? String == "awaiting_authority")
        try JSONSerialization.data(withJSONObject: ["latest": ["id": key, "kind": "text"]])
            .write(to: staging.directory.appendingPathComponent("LatestQuestion.json"))
        try store.close()

        let reopened = try AppServices(root: root)
        let restored = try #require(try await reopened.restoreQuestion())
        #expect(restored.runID == runID)
        #expect(restored.status == "deferred")
        #expect(restored.ledger.limit == 2)
        #expect(restored.ledger.logicalCalls == 0 && restored.ledger.observedCloud == 0 &&
                restored.ledger.reserved == 0 && restored.ledger.committed == 0)
        try await reopened.close()
    }

    @Test func testOverlongVoiceQuestionLeavesNoSavedRequest() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        await #expect(throws: AppServices.Error.self) {
            try await app.startQuestion(.voice(Self.waveFixture(payloadSize: 32_000 * 31)), locale: .en)
        }
        #expect(try await app.restoreQuestion() == nil)
        #expect(try await app.library().entries.isEmpty)
        try await app.close()
    }

    @Test func testNativeWorkflowRetriesRestoreTheOriginalRun() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-native-workflow-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let owner = "device-local"
        let key = "synthetic-ios-request"
        let runID = "original-ios-goal"
        let first = try ProtectedStore(root: root, ownerID: owner)
        let generation = try first.generation()
        let journal = try first.workflowJournal(runID: runID, generation: generation)
        let authority = try JSONSerialization.data(withJSONObject: [
            "ownerId": owner, "scopeDigest": "local-synthetic-scope", "epoch": 1, "sourceRevision": 1,
            "cloudAi": false, "sync": false, "share": false, "deleted": false, "observedAtMs": 1_000,
            "leaseGeneration": generation, "serverSequence": 1, "sourceVersions": [],
        ])
        let ports = InactiveWorkflowPorts(authoritySnapshot: authority)
        let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal, clock: { 1_001 })
        let configuration = try JSONSerialization.data(withJSONObject: [
            "host": ["platform": "ios", "surface": "firebase_apple", "sdkVersion": "13.2.0",
                     "localApi": false, "localReady": false, "secureContext": true, "userActivation": false,
                     "noCloudGuardVerified": false, "cloudApi": false, "appCheckReady": false],
            "mode": "only_in_cloud", "localAllowed": false, "transportId": "synthetic-ios-no-dispatch",
            "modelProfile": ["id": "synthetic-text-profile", "cloudModel": "gemini-3.5-flash-lite",
                             "localModel": NSNull(), "configDigest": "synthetic-ios-v1",
                             "evidenceId": "synthetic-scope", "inputTokenLimit": 4096, "outputTokenLimit": 1024,
                             "modalities": ["text"], "features": [], "thinkingLevel": "MINIMAL", "languages": ["en"]],
            "bounds": [["mode": "only_in_cloud", "maximum": 1, "cloudMaximum": 1,
                        "evidenceId": "synthetic-no-dispatch", "configDigest": "synthetic-ios-v1"]],
        ])
        func spec(_ run: String) throws -> Data {
            try JSONSerialization.data(withJSONObject: [
                "runId": run, "requestKey": key, "ownerId": owner, "kind": "text_goal",
                "lease": ["generation": generation, "expiresAtMs": 60_000],
                "scope": ["digest": "local-synthetic-scope", "epoch": 1, "sourceRevision": 1,
                          "cloudAi": false, "sync": false, "share": false, "serverSequence": 1,
                          "sourceVersions": [], "sources": []],
                "nowMs": 1000, "deadlineMs": 46_000, "stopAtMs": 90_000,
                "inputRef": "synthetic-query", "inputText": "Find the saved lighthouse notes.", "records": [],
            ])
        }
        let original = try await runtime.start(spec: spec(runID), configuration: configuration)
        let firstValue = try JSONSerialization.jsonObject(with: original)
        let firstView = try #require(firstValue as? [String: Any])
        let firstLedger = try #require(firstView["ledger"] as? [String: Int])
        try first.close()

        let reopened = try ProtectedStore(root: root, ownerID: owner)
        defer { try? reopened.close() }
        let binding = try reopened.workflowRun(requestKey: key, generation: generation)
        #expect(binding == runID)
        let replayJournal = try reopened.workflowJournal(runID: "another-ios-goal", generation: generation)
        let replay = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: replayJournal, clock: { 1_001 })
        await #expect(throws: MemoedRuntimeError.stateConflict) {
            try await replay.start(spec: spec("another-ios-goal"), configuration: configuration)
        }
        let restoreJournal = try reopened.workflowJournal(runID: runID, generation: generation)
        let restored = MemoedRuntime(core: MemoedNative.process, ports: ports, journal: restoreJournal, clock: { 1_001 })
        let restoredValue = try await restored.restore(runID: runID)
        let restoredObject = try JSONSerialization.jsonObject(with: restoredValue)
        let restoredView = try #require(restoredObject as? [String: Any])
        #expect(restoredView["runId"] as? String == runID)
        #expect(restoredView["ledger"] as? [String: Int] == firstLedger)
    }

    @Test func testLateResultCannotOverwriteNewRevision() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        _ = try await app.saveNote("첫 합성 기록")
        let lookup = try await app.search("합성")
        let old = try #require(lookup.cards.first)
        let library = try await app.library()
        let selected = try #require(library.entries.first)
        #expect(try await app.original(selected) == Data("첫 합성 기록".utf8))
        try await app.correct(old, body: "새 표현")
        await #expect(throws: StoreError.conflict) { try await app.original(selected) }
        let fresh = try await app.library()
        let current = try #require(fresh.entries.first)
        #expect(try await app.original(current) == Data("첫 합성 기록".utf8))
        await #expect(throws: AppServices.Error.self) { try await app.prepare(old) }
        await #expect(throws: AppServices.Error.self) { try await app.correct(old, body: "늦은 정정") }
        try await app.close()
    }

    @Test func testHiddenRecordCannotBeOpenedOrSharedAfterSelection() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let id = try await app.saveNote("synthetic lighthouse")
        let page = try await app.library()
        let selected = try #require(page.entries.first)
        let lookup = try await app.search("lighthouse")
        let evidence = try #require(lookup.cards.first)
        let preview = try await app.previewShare(evidence)

        let writer = try ProtectedStore(root: root, ownerID: "device-local")
        defer { try? writer.close() }
        try writer.recover(authority: JSONSerialization.data(withJSONObject: [
            "schemaVersion": 1, "policyVersion": 1, "ownerId": writer.ownerID, "sequence": 0,
            "confirmed": true, "tombstones": [],
        ]))
        let stored = try writer.source(id)
        let descriptor = try #require(stored)
        let decoded = try JSONSerialization.jsonObject(with: descriptor)
        let source = try #require(decoded as? [String: Any])
        let generation = try writer.generation()
        let run = UUID().uuidString
        let clock: @Sendable () -> UInt64 = { 25 }
        let runtime = MemoedRuntime(core: MemoedNative.process,
            ports: MemoedSourceStorePorts(store: writer, sourceID: id, generation: generation, missingSourceEpoch: 1,
                                         clock: clock, original: { _ in nil }),
            journal: try writer.journal(runID: run, sourceID: id, generation: generation),
            engine: .source, clockDomain: "fixture-clock", clock: clock)
        _ = try await runtime.start(spec: JSONSerialization.data(withJSONObject: [
            "runId": run, "clockDomain": "fixture-clock", "startedAtMs": 20, "stopAtMs": 1_000,
            "mutation": ["type": "set_hidden", "source": source, "hidden": true,
                         "recordedAtMs": try #require(source["recordedAtMs"] as? Int64)],
        ]))
        _ = try await runtime.run()
        #expect(try await app.library().entries.isEmpty)
        await #expect(throws: StoreError.conflict) { try await app.original(selected) }
        await #expect(throws: AppServices.Error.staleEvidence) { try await app.approveShare(preview) }
        try await app.close()
    }

    @Test func testOlderMemoriesRemainReachableAfterSearchLimit() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let oldest = try await app.saveNote("oldest lighthouse")
        for index in 1...128 {
            _ = try await app.saveNote("synthetic memory \(index)")
        }
        let recent = try await app.library()
        #expect(recent.entries.count == 128)
        #expect(!recent.entries.contains { $0.id == oldest })
        let cursor = try #require(recent.next)
        let previous = try await app.library(after: cursor)
        #expect(previous.entries.map(\.id) == [oldest])
        #expect(previous.next == nil)
        let row = try #require(previous.entries.first)
        #expect(try await app.original(row) == Data("oldest lighthouse".utf8))
        let lookup = try await app.search("lighthouse")
        #expect(lookup.truncated && lookup.cards.isEmpty)
        try await app.close()
    }

    @Test func testEditedDraftCanCommitAfterStagingWithoutASource() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let draft = UUID()
        let id = draft.uuidString
        let old = Data("draft before the edit".utf8)
        let digest = SHA256.hash(data: old).map { String(format: "%02x", $0) }.joined()
        let store = try ProtectedStore(root: root, ownerID: "device-local")
        let effect = try JSONSerialization.data(withJSONObject: [
            "kind": "stage_original", "id": "interrupted:stage", "idempotencyKey": "interrupted-stage",
            "original": ["sha256": digest, "bytes": old.count, "handle": id, "availability": "local"],
        ])
        _ = try store.execute(effect: effect, sourceID: id, generation: store.generation(), originalBytes: old)
        #expect(try store.stagedOriginal(handle: id) == old)
        #expect(try store.source(id) == nil)
        try store.close()

        let app = try AppServices(root: root)
        let edited = "edited lighthouse draft"
        #expect(try await app.saveNote(edited, draftID: draft) == id)
        let library = try await app.library()
        let row = try #require(library.entries.first)
        #expect(library.entries.count == 1)
        #expect(try await app.original(row) == Data(edited.utf8))
        try await app.close()
    }

    @Test func testSaveRetryReusesDraftAfterReopening() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let draft = UUID()
        let first = try AppServices(root: root)
        let recorded = try await first.saveNote("lighthouse route", draftID: draft)
        try await first.close()

        let reopened = try AppServices(root: root)
        let retry = try await reopened.saveNote("lighthouse route", draftID: draft)
        #expect(retry == recorded)
        let library = try await reopened.library()
        #expect(library.entries.map(\.id) == [recorded])
        await #expect(throws: AppServices.Error.staleEvidence) {
            try await reopened.saveNote("different text", draftID: draft)
        }
        try await reopened.close()
    }

    @Test func testCapturePersistsBeforeAnalysis() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-audio-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let audio = Self.waveFixture()
        #expect(try AVAudioPlayer(data: audio).duration == 0.01)
        let capture = UUID()
        let recorder = try AppServices(root: root)
        let saved = try await recorder.saveMedia(audio, kind: .audio, ownRecording: true, captureID: capture)
        try await recorder.close()

        let reopened = try AppServices(root: root)
        let read = try await reopened.library()
        let row = try #require(read.entries.first)
        #expect(row.id == saved && row.kind == .audio && row.body == nil)
        #expect(try await reopened.original(row) == audio)
        #expect(try await reopened.saveMedia(audio, kind: .audio, ownRecording: true, captureID: capture) == saved)
        let afterRetry = try await reopened.library()
        #expect(afterRetry.entries.count == 1)
        try await reopened.close()
    }

    @Test @MainActor func testPhotoImportKeepsSelectedBytes() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-photo-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let size = CGSize(width: 10, height: 4)
        let fixture = UIGraphicsImageRenderer(size: size).pngData { renderer in
            UIColor.gray.setFill()
            renderer.fill(CGRect(origin: .zero, size: size))
        }
        let app = try AppServices(root: root)
        let id = try await app.saveMedia(fixture, kind: .photo)
        let page = try await app.library()
        let row = try #require(page.entries.first)
        #expect(row.id == id && row.kind == .photo && row.body == nil)
        #expect(try await app.original(row) == fixture)
        #expect(try await app.search("gray").withoutText == 1)
        try await app.close()
    }

    @Test func testRecordingStagingIsExcludedAndErasedAcrossStoreReopen() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-staging-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let recorder = try AppServices(root: root)
        let staging = try await recorder.recordingStaging()
        let capture = UUID()
        let raw = staging.directory.appendingPathComponent(capture.uuidString + ".wav")
        let bytes = Self.waveFixture()
        try bytes.write(to: raw)
        try await recorder.close()

        let writer = try ProtectedStore(root: root, ownerID: "device-local")
        let stagingRoot = staging.directory.deletingLastPathComponent()
        let rootProtection = try stagingRoot.resourceValues(forKeys: [.isExcludedFromBackupKey])
        let generationProtection = try staging.directory.resourceValues(forKeys: [.isExcludedFromBackupKey])
        #expect(rootProtection.isExcludedFromBackup == true)
        #expect(generationProtection.isExcludedFromBackup == true)
        #expect(try CaptureCoordinator.readMedia(raw) == bytes)
        let freshGeneration = try writer.deleteAll()
        #expect(freshGeneration > staging.generation)
        #expect(!FileManager.default.fileExists(atPath: raw.path))
        try writer.close()

        let reopened = try AppServices(root: root)
        let freshStaging = try await reopened.recordingStaging()
        #expect(freshStaging.generation == freshGeneration)
        #expect(freshStaging.directory != staging.directory)
        await #expect(throws: StoreError.staleGeneration) {
            try await reopened.saveMedia(bytes, kind: .audio, ownRecording: true, captureID: capture,
                                         stagedGeneration: staging.generation)
        }
        #expect(try await reopened.library().entries.isEmpty)
        try await reopened.close()
    }

    @Test func testStaleMediaSelectionCannotReadOriginalBytes() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-media-stale-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let bytes = Self.waveFixture()
        let id = try await app.saveMedia(bytes, kind: .audio)
        let page = try await app.library()
        let selected = try #require(page.entries.first)
        #expect(try await app.original(selected) == bytes)
        try await app.close()

        let writer = try ProtectedStore(root: root, ownerID: "device-local")
        try writer.recover(authority: JSONSerialization.data(withJSONObject: [
            "schemaVersion": 1, "policyVersion": 1, "ownerId": writer.ownerID, "sequence": 0,
            "confirmed": true, "tombstones": [],
        ]))
        let generation = try writer.generation()
        let stored = try writer.source(id)
        let canonical = try #require(stored)
        let value = try JSONSerialization.jsonObject(with: canonical)
        let source = try #require(value as? [String: Any])
        let keys = ["rowRevision", "contentRevision", "sourceEpoch"]
        let version = try JSONSerialization.data(withJSONObject: source.filter { keys.contains($0.key) })
        #expect(throws: StoreError.missingOriginal) {
            try writer.localLibraryOriginal(sourceID: id, generation: generation, expectedVersion: version, maximumBytes: 1)
        }
        _ = try writer.deleteAll()
        try writer.close()

        let reopened = try AppServices(root: root)
        await #expect(throws: StoreError.staleGeneration) { try await reopened.original(selected) }
        try await reopened.close()
    }

    @Test func testMediaReadRejectsOverflow() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("memoed-media-limit-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: url) }
        try Data([42]).write(to: url)
        #expect(try CaptureCoordinator.readMedia(url) == Data([42]))
        let link = url.appendingPathExtension("link")
        defer { try? FileManager.default.removeItem(at: link) }
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: url)
        #expect(throws: CaptureCoordinator.CaptureError.unsupportedMedia) { try CaptureCoordinator.readMedia(link) }
        let file = try FileHandle(forWritingTo: url)
        try file.truncate(atOffset: UInt64(CaptureCoordinator.maxOriginalBytes) + 1)
        try file.close()
        #expect(throws: CaptureCoordinator.CaptureError.tooLarge) { try CaptureCoordinator.readMedia(url) }
    }

    private static func waveFixture(payloadSize: UInt32 = 320) -> Data {
        var bytes = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ number: T) {
            var value = number.littleEndian
            Swift.withUnsafeBytes(of: &value) { bytes.append(contentsOf: $0) }
        }
        append(36 + payloadSize)
        bytes.append(contentsOf: "WAVEfmt ".utf8)
        append(UInt32(16))
        append(UInt16(1))
        append(UInt16(1))
        append(UInt32(16_000))
        append(UInt32(32_000))
        append(UInt16(2))
        append(UInt16(16))
        bytes.append(contentsOf: "data".utf8)
        append(payloadSize)
        bytes.append(Data(repeating: 0, count: Int(payloadSize)))
        return bytes
    }
}

/// Start and restore use local fixture authority and expose no provider.
private struct InactiveWorkflowPorts: MemoedPorts {
    let authoritySnapshot: Data
    func authority() async throws -> Data { authoritySnapshot }
    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        throw AppServices.Error.invalidInput
    }
}
