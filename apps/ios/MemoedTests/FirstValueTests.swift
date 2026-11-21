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

    @Test func testLibraryCannotOpenARecordHiddenAfterSelection() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-ios-test-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }

        let app = try AppServices(root: root)
        let id = try await app.saveNote("synthetic lighthouse")
        let page = try await app.library()
        let selected = try #require(page.entries.first)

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

    private static func waveFixture() -> Data {
        let payloadSize: UInt32 = 320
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
