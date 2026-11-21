import Foundation
import Testing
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
        try await app.correct(old, body: "새 표현")
        await #expect(throws: AppServices.Error.self) { try await app.prepare(old) }
        await #expect(throws: AppServices.Error.self) { try await app.correct(old, body: "늦은 정정") }
        try await app.close()
    }
}
