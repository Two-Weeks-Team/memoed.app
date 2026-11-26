import AVFoundation
import CryptoKit
import Foundation
import MemoedFirebase
import MemoedStore
import os

actor AppServices {
    enum Error: Swift.Error {
        case invalidInput, staleEvidence, missingOriginal, runtimeRejected
    }

    enum Purpose: String, Sendable {
        case record = "own_record"
        case reference
        case plan
    }

    enum Kind: String, Sendable {
        case audio, note, photo, video, web
    }

    struct Version: Decodable, Equatable, Sendable {
        let rowRevision: Int64
        let contentRevision: Int64
        let sourceEpoch: Int64

        var wire: [String: Any] {
            ["rowRevision": rowRevision, "contentRevision": contentRevision, "sourceEpoch": sourceEpoch]
        }
    }

    struct Record: Identifiable, Sendable {
        let id: String
        let kind: Kind
        let purpose: Purpose
        let body: String?
        let recordedAt: Date
        let isOwnCapture: Bool
        fileprivate let version: Version
        fileprivate let generation: Int64

        var mediaVersionKey: String {
            "\(id):\(generation):\(version.sourceEpoch):\(version.contentRevision):\(version.rowRevision)"
        }
    }

    typealias LibraryCursor = ProtectedStore.LocalSourceCursor
    typealias SearchScope = ProtectedStore.LocalSourceScope

    struct LibraryPage: Sendable {
        let entries: [Record]
        let next: LibraryCursor?
    }

    struct Evidence: Identifiable, Sendable {
        var id: String { sourceID }
        let sourceID: String
        let kind: Kind
        let purpose: Purpose
        let excerpt: String
        let matchOrigin: String
        fileprivate let version: Version
        fileprivate let card: Data
        fileprivate let access: Data
        fileprivate let generation: Int64
    }

    struct Lookup: Sendable {
        let cards: [Evidence]
        let checked: Int
        let withoutText: Int
        let truncated: Bool
    }

    struct Preparation: Identifiable, Sendable {
        var id: String { sourceID }
        let record: Record
        var sourceID: String { record.id }
        var purpose: Purpose { record.purpose }
        let excerpt: String
        let corrected: Bool
    }

    struct Plan: Identifiable, Sendable {
        let id: String
        let title: String
        let goal: String
        let createdAt: Date
        let records: [Record]
        let needsReviewCount: Int
    }

    struct SharePreview: Identifiable, Sendable {
        let id = UUID()
        let text: String
        fileprivate let evidence: Evidence
        fileprivate let digest: String
    }

    struct ApprovedShare: Identifiable, Sendable {
        let id = UUID()
        fileprivate let text: String

        var activityItems: [String] { [text] }
    }

    struct Presentation: Sendable {
        let library: LibraryPage
        let preparation: [Preparation]
        let plans: [Plan]
    }

    private typealias Object = [String: Any]
    private static let ownerID = "device-local"
    private static let clockDomain = "ios-uptime-v1"
    private static let maximumTextBytes = 32_768
    private let store: ProtectedStore
    private let questionRoute: QuestionRouteProvider?
    private let localQuestionRoute: QuestionRouteProvider?
    private let questionMode: @Sendable () -> QuestionMode
    private var questionRequestInFlight = false
    /// The question in flight and whether its cloud consent was withdrawn in the app (D-18).
    private let cloudQuestion = OSAllocatedUnfairLock(initialState: CloudQuestionState())

    private struct CloudQuestionState: Sendable {
        var runID: String?
        var withdrawal: Task<Void, Never>?
    }

    init(root: URL, questionRoute: QuestionRouteProvider? = nil,
         localQuestionRoute: QuestionRouteProvider? = nil,
         questionMode: @escaping @Sendable () -> QuestionMode = { QuestionMode.current }) throws {
        let store = try ProtectedStore(root: root, ownerID: Self.ownerID)
        try store.recover(authority: Self.localAuthority())
        self.store = store
        self.questionRoute = questionRoute
        self.localQuestionRoute = localQuestionRoute
        self.questionMode = questionMode
    }

    private static func localAuthority() throws -> Data {
        try encode([
            "schemaVersion": 1, "policyVersion": 1, "ownerId": Self.ownerID, "sequence": 0,
            "confirmed": true, "tombstones": [],
        ])
    }

    func revalidateLocalStore() throws {
        try store.recover(authority: Self.localAuthority())
    }

    func presentation() throws -> Presentation {
        try Presentation(library: library(), preparation: preparations(), plans: plans())
    }

    func canEdit(_ evidence: Evidence) -> Bool {
        (try? current(evidence)) != nil
    }

    func close() throws {
        try store.close()
    }

    func library(after cursor: LibraryCursor? = nil) throws -> LibraryPage {
        let page = try store.localSourceWindow(after: cursor)
        let records = try page.ids.compactMap { id -> Record? in
            guard let data = try store.source(id) else { return nil }
            return try Self.libraryRecord(Self.object(data), generation: page.generation)
        }
        return LibraryPage(entries: records, next: page.next)
    }

    private static func libraryRecord(_ source: Object, generation: Int64) throws -> Record? {
        guard source["status"] as? String == "active" || source["status"] as? String == "origin_missing",
              source["origin"] as? String != "shared", source["isSample"] as? Bool == false,
              let id = source["id"] as? String, let kind = Kind(rawValue: source["kind"] as? String ?? ""),
              let time = source["recordedAtMs"] as? Double else { return nil }
        return Record(id: id, kind: kind, purpose: purpose(source), body: body(source),
                      recordedAt: Date(timeIntervalSince1970: time / 1_000),
                      isOwnCapture: source["origin"] as? String == "own_capture",
                      version: try decode(Version.self, source), generation: generation)
    }

    func saveNote(_ body: String, purpose: Purpose = .record, draftID: UUID = UUID()) async throws -> String {
        try Self.validateText(body)
        let id = draftID.uuidString
        let kind: Kind = purpose == .reference ? .web : .note
        let original = Data(body.utf8)
        let sha = SHA256.hash(data: original).map { String(format: "%02x", $0) }.joined()
        if try noteSaved(id: id, kind: kind, purpose: purpose, sha: sha) { return id }

        // A previous attempt can leave an encrypted stage without committing
        // the Source. An edited retry uses a new handle and the same Source CAS.
        let originalHandle = UUID().uuidString
        let timestamp = Self.wallTime()
        let content: Object = [
            "schemaVersion": 1, "contentRevision": 1, "purpose": purpose.rawValue,
            "originalSha256": sha, "body": body, "method": "original_text", "methodVersion": "utf8-v1",
            "anchor": ["kind": "text", "startByte": 0, "endByte": original.count],
        ]
        let source: Object = [
            "schemaVersion": 1, "id": id, "ownerId": Self.ownerID, "kind": kind.rawValue,
            "origin": purpose == .reference ? "unknown_import" : "own_capture",
            "isSample": false, "status": "active", "uploadStatus": "pending",
            "rowRevision": 1, "contentRevision": 1, "sourceEpoch": UInt64(1),
            "original": ["sha256": sha, "bytes": original.count, "availability": "local", "handle": originalHandle],
            "content": content, "correction": NSNull(), "sourceDeclaredAt": NSNull(),
            "firstObservedAtMs": timestamp, "recordedAtMs": timestamp,
        ]
        do {
            try await mutate(source, type: "ingest", original: original)
        } catch {
            // The Source transaction may commit before the runtime sees its receipt.
            guard (try? noteSaved(id: id, kind: kind, purpose: purpose, sha: sha)) == true else { throw error }
        }
        return id
    }

    private func noteSaved(id: String, kind: Kind, purpose: Purpose, sha: String) throws -> Bool {
        guard let data = try store.source(id) else { return false }
        let saved = try Self.object(data)
        guard saved["status"] as? String == "active", saved["kind"] as? String == kind.rawValue,
              Self.purpose(saved) == purpose, let original = saved["original"] as? Object,
              original["sha256"] as? String == sha else { throw Error.staleEvidence }
        return true
    }

    func currentGeneration() throws -> Int64 { try store.generation() }

    func recordingStaging() throws -> (directory: URL, generation: Int64) {
        try store.recordingStaging()
    }

    func saveMedia(_ original: Data, kind: Kind, ownRecording: Bool = false, cameraCapture: Bool = false, captureID: UUID = UUID(),
                   recordedAt: Date? = nil, stagedGeneration: Int64? = nil) async throws -> String {
        guard kind == .audio || kind == .photo || kind == .video, !original.isEmpty,
              original.count <= CaptureCoordinator.maxOriginalBytes, !ownRecording || kind == .audio,
              !cameraCapture || kind == .photo || kind == .video else {
            throw Error.invalidInput
        }
        let generation = try store.generation()
        if let stagedGeneration, stagedGeneration != generation { throw StoreError.staleGeneration }
        let id = captureID.uuidString
        let digest = SHA256.hash(data: original).map { String(format: "%02x", $0) }.joined()
        if try noteSaved(id: id, kind: kind, purpose: .record, sha: digest) { return id }

        let timestamp = recordedAt.map { Int64($0.timeIntervalSince1970 * 1_000) } ?? Self.wallTime()
        let source: Object = [
            "schemaVersion": 1, "id": id, "ownerId": Self.ownerID, "kind": kind.rawValue,
            "origin": ownRecording || cameraCapture ? "own_capture" : "unknown_import",
            "isSample": false, "status": "active", "uploadStatus": "pending",
            "rowRevision": 1, "contentRevision": 1, "sourceEpoch": UInt64(1),
            "original": ["sha256": digest, "bytes": original.count, "availability": "local", "handle": id],
            "content": NSNull(), "correction": NSNull(), "sourceDeclaredAt": NSNull(),
            "firstObservedAtMs": timestamp, "recordedAtMs": timestamp,
        ]
        do {
            try await mutate(source, type: "ingest", original: original, generation: generation)
        } catch {
            guard (try? store.generation()) == generation,
                  (try? noteSaved(id: id, kind: kind, purpose: .record, sha: digest)) == true else { throw error }
        }
        #if DEBUG
        if ownRecording || cameraCapture {
            RouteEvidence.captured(sourceID: id, kind: kind.rawValue, sha256: digest, bytes: original.count)
        }
        #endif
        return id
    }

    func search(_ query: String, scope requestedScope: SearchScope = .all) throws -> Lookup {
        guard query.utf8.count <= 1_024 else { throw Error.invalidInput }
        let scope = try store.localSourceWindow(scope: requestedScope)
        let raw = try store.searchSources(spec: Self.encode([
            "ownerId": Self.ownerID, "sourceIds": scope.ids, "query": query, "limit": 8,
        ]))
        let body = try Self.coreResult(raw)
        guard let access = try Self.object(raw)["originalAccess"] as? Object,
              let generation = access["generation"] as? Int64,
              let cards = body["cards"] as? [Object],
              let withoutText = body["sourcesWithoutText"] as? Int else { throw Error.runtimeRejected }
        let accessBytes = try Self.encode(access)
        let evidence = try cards.map { card in
            guard let id = card["sourceId"] as? String, let kind = Kind(rawValue: card["sourceKind"] as? String ?? ""),
                  let purpose = Purpose(rawValue: card["purpose"] as? String ?? ""),
                  let excerpt = card["excerpt"] as? String, let origin = card["matchOrigin"] as? String,
                  let version = card["version"] else { throw Error.runtimeRejected }
            return Evidence(sourceID: id, kind: kind, purpose: purpose, excerpt: excerpt, matchOrigin: origin,
                            version: try Self.decode(Version.self, version), card: try Self.encode(card),
                            access: accessBytes, generation: generation)
        }
        return Lookup(cards: evidence, checked: scope.ids.count, withoutText: withoutText,
                      truncated: scope.next != nil || body["truncated"] as? Bool == true)
    }

    func openOriginalText(_ evidence: Evidence) throws -> String {
        let selected = try Self.coreResult(store.openTextOriginal(access: evidence.access, card: evidence.card))
        guard selected["status"] as? String == "local",
              let target = selected["target"] as? Object, let quote = target["quote"] as? String else {
            throw Error.missingOriginal
        }
        return quote
    }

    func original(_ record: Record) throws -> Data {
        let text = record.kind == .note || record.kind == .web
        let data = try store.localLibraryOriginal(sourceID: record.id, generation: record.generation,
                                                  expectedVersion: Self.encode(record.version.wire),
                                                  maximumBytes: text ? 4 * 1_024 * 1_024 : CaptureCoordinator.maxOriginalBytes)
        #if DEBUG
        if !text { RouteEvidence.reopened(sourceID: record.id, original: data) }
        #endif
        return data
    }

    func correct(_ evidence: Evidence, body: String) async throws {
        try Self.validateText(body)
        let source = try current(evidence)
        let timestamp = max(Self.wallTime(), source["recordedAtMs"] as? Int64 ?? 0)
        do {
            try await mutate(source, type: "correct_text", changes: ["body": body, "recordedAtMs": timestamp])
        } catch {
            guard (try? correctionSaved(evidence, body: body)) == true else { throw error }
        }
    }

    private func correctionSaved(_ evidence: Evidence, body: String) throws -> Bool {
        guard evidence.generation == (try store.generation()), let data = try store.source(evidence.sourceID) else {
            return false
        }
        let current = try Self.object(data)
        let version = try Self.decode(Version.self, current)
        return current["status"] as? String == "active" && version.rowRevision == evidence.version.rowRevision + 1 &&
            version.contentRevision == evidence.version.contentRevision && version.sourceEpoch == evidence.version.sourceEpoch &&
            (current["correction"] as? Object)?["body"] as? String == body
    }

    func prepare(_ evidence: Evidence) throws -> Preparation {
        let source = try current(evidence)
        _ = try openOriginalText(evidence)
        let item = try Self.preparation(source, generation: evidence.generation)
        try store.recordLocalPreparation(sourceID: evidence.sourceID, generation: evidence.generation,
                                         expectedVersion: Self.encode(evidence.version.wire))
        return item
    }

    func prepare(_ record: Record) throws {
        _ = try original(record)
        try store.recordLocalPreparation(sourceID: record.id, generation: record.generation,
                                         expectedVersion: Self.encode(record.version.wire))
    }

    func preparations() throws -> [Preparation] {
        let generation = try store.generation()
        return try store.localPreparationSources().map { try Self.preparation(Self.object($0), generation: generation) }
    }

    func plans() throws -> [Plan] {
        let generation = try store.generation()
        return try store.localPreparationPlans().map { plan in
            let records = try plan.sourceIDs.compactMap { id -> Record? in
                guard let data = try store.source(id) else { return nil }
                return try Self.libraryRecord(Self.object(data), generation: generation)
            }
            return Plan(id: plan.id, title: plan.title, goal: plan.goal,
                        createdAt: Date(timeIntervalSince1970: Double(plan.createdAtMs) / 1_000),
                        records: records, needsReviewCount: plan.needsReviewCount + plan.sourceIDs.count - records.count)
        }
    }

    private func planSelections(_ records: [Record], generation: Int64) throws -> [ProtectedStore.PreparationSourceSelection] {
        try records.map { record in
            guard record.generation == generation else { throw Error.staleEvidence }
            return try ProtectedStore.PreparationSourceSelection(sourceID: record.id, expectedVersion: Self.encode(record.version.wire))
        }
    }

    func createPlan(id: UUID, title: String, goal: String, records: [Record]) throws {
        let generation = try store.generation()
        try store.createLocalPreparationPlan(id: id.uuidString, title: title, goal: goal, createdAtMs: Self.wallTime(),
                                             sources: planSelections(records, generation: generation), generation: generation)
    }

    func addSources(_ records: [Record], toPlanID id: String) throws {
        let generation = try store.generation()
        try store.addLocalPreparationSources(planSelections(records, generation: generation), to: id, generation: generation)
    }

    func updatePlan(id: String, title: String, goal: String) throws {
        try store.updateLocalPreparationPlan(id: id, title: title, goal: goal, generation: store.generation())
    }

    func removeSource(_ sourceID: String, fromPlanID id: String) throws {
        try store.removeLocalPreparationSource(sourceID, from: id, generation: store.generation())
    }

    func deletePlan(id: String) throws {
        try store.deleteLocalPreparationPlan(id: id, generation: store.generation())
    }

    func previewShare(_ evidence: Evidence) throws -> SharePreview {
        try withShareSelection(evidence) { selection in
            SharePreview(text: selection.text, evidence: evidence, digest: selection.digest)
        }
    }

    func approveShare(_ preview: SharePreview) throws -> ApprovedShare {
        try withShareSelection(preview.evidence) { selection in
            try Self.approveShare(preview, selection: selection)
        }
    }

    private static func approveShare(_ preview: SharePreview, selection: ShareSelection) throws -> ApprovedShare {
        guard selection.digest == preview.digest, selection.text.utf8.elementsEqual(preview.text.utf8) else {
            throw Error.staleEvidence
        }

        let started = Self.now()
        let consentEpoch = 1
        let run = try Self.coreCommand("source_transfer_begin", ["spec": [
            "runId": UUID().uuidString, "clockDomain": Self.clockDomain, "startedAtMs": started,
            "stopAtMs": started + 30_000, "consentEpoch": consentEpoch, "intent": selection.intent,
            "sources": [selection.source], "reviewedSha256": preview.digest,
        ] as Object])
        guard let state = run["state"] as? Object, let revision = state["revision"] else {
            throw Error.runtimeRejected
        }
        let now = Self.now()
        let result = try Self.coreCommand("source_transfer_prepare_effect", [
            "state": state, "expectedRevision": revision, "nowMs": now, "clockDomain": Self.clockDomain,
            "authority": [
                "ownerId": Self.ownerID, "scopeDigest": preview.digest, "consentEpoch": consentEpoch,
                "sourceVersions": selection.versions, "sync": false, "cloudAi": false, "share": true,
                "revoked": false, "observedAtMs": now, "serverSequence": 0,
            ] as Object,
        ])
        guard let effect = result["effect"] as? Object, effect["kind"] as? String == "dispatch_transfer",
              effect["purpose"] as? String == "share", effect["payloadSha256"] as? String == preview.digest,
              let approvedJSON = effect["payloadJson"] as? String,
              approvedJSON.utf8.elementsEqual(selection.payloadJSON.utf8),
              let attachments = effect["attachments"] as? [Object], attachments.isEmpty else {
            throw Error.runtimeRejected
        }
        return ApprovedShare(text: selection.text)
    }

    private struct ShareSelection {
        let intent: Object
        let source: Object
        let text: String
        let versions: [Object]
        let payloadJSON: String
        let digest: String
    }

    private func withShareSelection<T>(_ evidence: Evidence, _ evaluate: (ShareSelection) throws -> T) throws -> T {
        do {
            return try store.withLocalShareSource(sourceID: evidence.sourceID, generation: evidence.generation,
                                                 expectedVersion: Self.encode(evidence.version.wire)) { data in
                try evaluate(Self.shareSelection(evidence, source: Self.object(data)))
            }
        } catch StoreError.conflict, StoreError.staleGeneration {
            throw Error.staleEvidence
        }
    }

    private static func shareSelection(_ evidence: Evidence, source: Object) throws -> ShareSelection {
        let excerpt = Data(evidence.excerpt.utf8)
        guard !excerpt.isEmpty, let body = Self.body(source),
              let range = Data(body.utf8).range(of: excerpt) else { throw Error.staleEvidence }
        let intent: Object = [
            "ownerId": Self.ownerID, "purpose": "share", "collections": [],
            "selections": [[
                "sourceId": evidence.sourceID, "version": evidence.version.wire, "includeOriginal": false,
                "excerpt": [
                    "range": ["startByte": range.lowerBound, "endByte": range.upperBound], "redactions": [],
                ] as Object,
            ] as Object],
        ]
        let preview = try Self.coreCommand("source_transfer_preview", ["intent": intent, "sources": [source]])
        guard preview["ready"] as? Bool == true, preview["requiresReview"] as? Bool == true,
              let digest = preview["payloadSha256"] as? String,
              let payloadJSON = preview["payloadJson"] as? String else { throw Error.runtimeRejected }
        let payload = try Self.object(Data(payloadJSON.utf8))
        guard payload["purpose"] as? String == "share",
              let originals = payload["originals"] as? [Object], originals.isEmpty,
              let collections = payload["collections"] as? [Object], collections.isEmpty,
              let versions = payload["sources"] as? [Object], versions.count == 1,
              let excerpts = payload["excerpts"] as? [Object], excerpts.count == 1,
              let text = excerpts.first?["body"] as? String, text.utf8.elementsEqual(evidence.excerpt.utf8) else {
            throw Error.runtimeRejected
        }
        return ShareSelection(intent: intent, source: source, text: text, versions: versions,
                              payloadJSON: payloadJSON, digest: digest)
    }

    private func current(_ evidence: Evidence) throws -> Object {
        guard evidence.generation == (try store.generation()), let data = try store.source(evidence.sourceID) else {
            throw Error.staleEvidence
        }
        let source = try Self.object(data)
        guard source["status"] as? String == "active",
              try Self.decode(Version.self, source) == evidence.version else { throw Error.staleEvidence }
        return source
    }

    private func mutate(_ source: Object, type: String, original: Data? = nil, changes: Object = [:],
                        generation stagedGeneration: Int64? = nil) async throws {
        guard let id = source["id"] as? String, let epoch = source["sourceEpoch"] as? UInt64 else {
            throw Error.runtimeRejected
        }
        let run = UUID().uuidString
        let originalHandle = (source["original"] as? Object)?["handle"] as? String
        let generation = try stagedGeneration ?? store.generation()
        let runtime = MemoedRuntime(
            core: MemoedNative.process,
            ports: MemoedSourceStorePorts(store: store, sourceID: id, generation: generation, missingSourceEpoch: epoch,
                                         clock: Self.now, original: { handle in handle == originalHandle ? original : nil }),
            journal: try store.journal(runID: run, sourceID: id, generation: generation),
            engine: .source, clockDomain: Self.clockDomain, clock: Self.now
        )
        let start = Self.now()
        var mutation = changes
        mutation["type"] = type
        mutation["source"] = source
        _ = try await runtime.start(spec: Self.encode([
            "runId": run, "clockDomain": Self.clockDomain, "startedAtMs": start, "stopAtMs": start + 120_000,
            "mutation": mutation,
        ]))
        guard let bytes = try await runtime.run(), try Self.object(bytes)["saved"] as? Bool == true else {
            throw Error.runtimeRejected
        }
    }

    private static func preparation(_ source: Object, generation: Int64) throws -> Preparation {
        guard let record = try libraryRecord(source, generation: generation) else { throw Error.invalidInput }
        return Preparation(record: record, excerpt: record.body ?? "",
                           corrected: source["correction"] is Object)
    }

    private static func purpose(_ source: Object) -> Purpose {
        Purpose(rawValue: (source["content"] as? Object)?["purpose"] as? String ?? "") ?? .record
    }

    private static func body(_ source: Object) -> String? {
        ((source["correction"] as? Object) ?? (source["content"] as? Object))?["body"] as? String
    }

    private static func validateText(_ body: String) throws {
        guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              body.utf8.count <= maximumTextBytes,
              !body.unicodeScalars.contains(where: {
                  CharacterSet.controlCharacters.contains($0) && ![9, 10, 13].contains($0.value)
              }) else { throw Error.invalidInput }
    }

    private static func object(_ bytes: Data) throws -> Object {
        guard let data = try JSONSerialization.jsonObject(with: bytes) as? Object else { throw Error.runtimeRejected }
        return data
    }

    private static func encode(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    }

    private static func decode<T: Decodable>(_ type: T.Type, _ value: Any) throws -> T {
        try JSONDecoder().decode(type, from: encode(value))
    }

    private static func coreResult(_ raw: Data) throws -> Object {
        let root = try object(raw)
        guard root["ok"] as? Bool == true, let body = root["result"] as? Object else { throw Error.runtimeRejected }
        return body
    }

    private static func coreCommand(_ operation: String, _ fields: Object) throws -> Object {
        var body = fields
        body["schemaVersion"] = 1
        body["operation"] = operation
        return try coreResult(MemoedNative.process(encode(body)))
    }

    private static func wallTime() -> Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }
    private static func now() -> UInt64 { UInt64(ProcessInfo.processInfo.systemUptime * 1_000) }
}

#if DEBUG
extension AppServices {
    func seedAudioPlaybackFixture() async throws {
        guard try library().entries.isEmpty else { return }
        let payloadSize: UInt32 = 96_000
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
        _ = try await saveMedia(bytes, kind: .audio, ownRecording: true)
    }

    // Each scenario uses a fresh UI test Store and applies one confirmed response.
    func seedReconnectFixture() async throws {
        for (word, body) in [
            ("harbor", "Harbor closes at noon"),
            ("marina", "Marina gate code reference"),
            ("forest", "Forest trail remains open"),
        ] {
            _ = try await saveNote(body, purpose: .reference)
            guard let card = try search(word).cards.first else { throw Error.missingOriginal }
            _ = try prepare(card)
        }
    }

    func applyReconnectFixture(confirmed: Bool) async throws {
        guard let correction = try search("harbor").cards.first,
              let revoked = try search("marina").cards.first else { throw Error.missingOriginal }
        try store.recover(authority: Self.encode([
            "schemaVersion": 1, "policyVersion": 1, "ownerId": Self.ownerID, "sequence": 1,
            "confirmed": confirmed,
            "tombstones": [["sourceId": revoked.sourceID, "sourceEpoch": 2, "rowRevision": 2]],
        ]))
        try await correct(correction, body: "Harbor closes in the evening")
    }
}
#endif


// The app can journal a local request before a provider is configured. The
// runtime still owns admission, expiration and the attempt ledger.
extension AppServices {
    static let questionTextByteLimit = 1_024

    private struct PurposePermissions: Sendable {
        let sync: Bool
        let cloudAi: Bool
        let share: Bool

        static let localOnly = Self(sync: false, cloudAi: false, share: false)
        var fields: Object { ["sync": sync, "cloudAi": cloudAi, "share": share] }
    }

    enum QuestionLocale: String, Sendable {
        case en, ko

        static var current: Self {
            Bundle.main.preferredLocalizations.first?.hasPrefix("ko") == true ? .ko : .en
        }
    }

    enum QuestionInput: Sendable {
        case text(String)
        case voice(Data)
    }

    enum QuestionKind: String, Codable, Sendable {
        case text, voice
    }

    struct QuestionIdentity: Sendable {
        let key: UUID
        let ownerID: String
        let generation: Int64
        let kind: QuestionKind
        let inputSHA256: String?
        let inputBytes: Int?
        /// Core `spec.runId`. A server authority uses it as its run and scope ID.
        var runID: String? = nil
        /// Restore never opens a new server run; a provider returns no route.
        var restoring = false
        /// The PTT media manifest bound into the spec (voice questions only).
        var media: Data? = nil
        var locale: QuestionLocale = .en

        var cloudScopeDigest: String? {
            guard let inputSHA256, let inputBytes else { return nil }
            let binding = [ownerID, String(generation), key.uuidString, kind.rawValue,
                           inputSHA256, String(inputBytes)].joined(separator: ":")
            return SHA256.hash(data: Data(binding.utf8)).map { String(format: "%02x", $0) }.joined()
        }
    }

    /// Server authority values Core binds into the spec: lease and run deadline. The
    /// spec owner stays the local store owner; the host checks the server owner.
    struct QuestionCloudAuthority: Sendable {
        let leaseGeneration: Int64
        let leaseExpiresAtMs: Int64
        let deadlineMs: Int64
    }

    /// Which questions the user allows. Read from the system Settings bundle.
    enum QuestionMode: String, Sendable {
        /// Prefer supported Apple-local text; cloud may run with Cloud AI consent.
        case cloudWithConsent
        /// Remote AI is forbidden. Unavailable Apple-local requests remain held.
        case onDeviceOnly

        static let onDeviceOnlyKey = "memoed.onDeviceOnlyQuestions"
        static var current: Self {
            UserDefaults.standard.bool(forKey: onDeviceOnlyKey) ? .onDeviceOnly : .cloudWithConsent
        }
    }

    struct QuestionCloudRoute: Sendable {
        let scope: Data
        let configuration: Data
        let host: any MemoedPorts
        let sdk: MemoedAppleSdkPort
        /// Server-issued lease and deadline. Absent for fixture hosts.
        var authority: QuestionCloudAuthority? = nil
        /// Runs before each model request (server claim). Throwing stops the request.
        var admit: (@Sendable (Data) async throws -> Void)? = nil
        /// Runs after each model outcome (signed receipt to the server).
        var verify: (@Sendable (Data, Data) async throws -> Void)? = nil
    }

    typealias QuestionRouteProvider = @Sendable (QuestionIdentity) async throws -> QuestionCloudRoute?

    struct QuestionRun: Sendable {
        struct Ledger: Decodable, Equatable, Sendable {
            let limit: Int
            let reserved: Int
            let committed: Int
            let observedCloud: Int
            let logicalCalls: Int
        }

        let kind: QuestionKind
        let runID: String
        let status: String
        let ledger: Ledger
    }

    private struct QuestionView: Decodable {
        let runId: String
        let status: String
        let ledger: QuestionRun.Ledger
    }

    private struct QuestionRequest: Codable {
        let id: UUID
        let kind: QuestionKind
        let inputSHA256: String?
        let inputBytes: Int?
    }

    private struct QuestionPointer: Codable {
        let latest: QuestionRequest
        let previous: QuestionRequest?
    }

    private struct QuestionPorts: MemoedPorts {
        let store: ProtectedStore
        let identity: QuestionIdentity
        let runID: String
        let journal: any MemoedJournal
        let route: QuestionCloudRoute?
        let audio: Data?
        let checkCancellation: @Sendable () throws -> Void

        func authority() async throws -> Data {
            guard try store.generation() == identity.generation else { throw StoreError.staleGeneration }
            if let route {
                let authority = try await route.host.authority()
                guard try store.generation() == identity.generation else { throw StoreError.staleGeneration }
                return authority
            }
            return try AppServices.encode(AppServices.questionAuthority(
                key: identity.key, generation: identity.generation,
                observedAt: AppServices.wallTime(), permissions: .localOnly
            ))
        }

        func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
            let command = try AppServices.object(effect)
            guard let id = command["id"] as? String, let kind = command["kind"] as? String else {
                throw Error.runtimeRejected
            }
            if kind == "refresh_authority" {
                return try AppServices.encode(["type": "authority_refreshed", "effectId": id])
            }
            guard let route else { throw Error.runtimeRejected }
            let resolveMedia: MemoedAppleSdkPort.MediaResolver = { handle in
                let descriptor = try AppServices.object(handle)
                guard let audio, descriptor["id"] as? String == identity.key.uuidString,
                      descriptor["mimeType"] as? String == "audio/wav" else { throw Error.invalidInput }
                return audio
            }
            let confirm: MemoedAppleSdkPort.EffectConfirmation = {
                try checkCancellation()
                try await context.confirmWorkflowEffect()
                try checkCancellation()
            }
            switch kind {
            case "measure_input":
                try checkCancellation()
                try await route.admit?(effect)
                try checkCancellation()
                let outcome = try await route.sdk.measure(effect: effect, mediaResolver: resolveMedia,
                                                          confirmEffect: confirm)
                await recordLocalOutcome(effect, outcome, route: route)
                try await route.verify?(effect, outcome)
                return outcome
            case "invoke_sdk":
                try checkCancellation()
                try await route.admit?(effect)
                try checkCancellation()
                let outcome = try await route.sdk.invoke(effect: effect, mediaResolver: resolveMedia,
                                                         confirmEffect: confirm)
                await recordLocalOutcome(effect, outcome, route: route)
                try await route.verify?(effect, outcome)
                return outcome
            case "reserve_attempts":
                try checkCancellation()
                return try await route.host.execute(effect: effect, context: context)
            case "release_reservation", "cancel_operation":
                return try await route.host.execute(effect: effect, context: context)
            case "commit_artifact":
                // The protected journal already stored the artifact with its
                // outbox effect. Acknowledge that local copy after checking it.
                guard let saved = try await journal.load(runID: runID),
                      let state = try AppServices.object(saved)["state"] as? Object,
                      let pending = state["pending"] as? Object,
                      try AppServices.encode(pending) == effect else { throw Error.runtimeRejected }
                let digest = SHA256.hash(data: effect).map { String(format: "%02x", $0) }.joined()
                return try AppServices.encode(["type": "host_completed", "effectId": id, "success": true,
                                               "receiptId": "ios-artifact-" + digest, "records": []])
            default:
                throw Error.runtimeRejected
            }
        }

        private func recordLocalOutcome(_ effect: Data, _ outcome: Data, route: QuestionCloudRoute) async {
            #if DEBUG
            if (try? AppServices.object(route.configuration)["mode"] as? String) == "only_on_device",
               let result = try? AppServices.object(outcome), let command = try? AppServices.object(effect) {
                await RouteEvidence.shared.event(runID: runID, "sdk_outcome", IOSQuestionRun.observation(result, effect: command))
            }
            #endif
        }
    }

    func startQuestion(_ input: QuestionInput, locale: QuestionLocale,
                       expectedGeneration: Int64? = nil) async throws -> QuestionRun {
        guard !questionRequestInFlight else { throw MemoedRuntimeError.busy }
        questionRequestInFlight = true
        defer { questionRequestInFlight = false }
        let runID = UUID().uuidString
        cloudQuestion.withLock { $0 = CloudQuestionState(runID: runID) }
        #if DEBUG
        let mode = questionMode()
        await RouteEvidence.shared.begin(runID: runID, input: input, mode: mode)
        #endif
        var outcome: Result<QuestionRun, any Swift.Error>
        do {
            outcome = .success(try await runQuestion(input, locale: locale, expectedGeneration: expectedGeneration, runID: runID))
        } catch {
            outcome = .failure(error)
        }
        // A withdrawn run ends as withdrawn: a late answer or the cancellation that stopped
        // the SDK call is never the result. The revoke request finishes before the ledger closes.
        let withdrawal = cloudQuestion.withLock { state -> Task<Void, Never>? in
            defer { state = CloudQuestionState() }
            return state.withdrawal
        }
        if let withdrawal {
            await withdrawal.value
            outcome = .failure(IOSAuthorityError.client("consent_withdrawn"))
        }
        await IOSQuestionWithdrawals.finish(runID: runID)
        #if DEBUG
        switch outcome {
        case .success(let run): await RouteEvidence.shared.finish(runID: runID, run: run, error: nil)
        case .failure(let error): await RouteEvidence.shared.finish(runID: runID, run: nil, error: error)
        }
        #endif
        return try outcome.get()
    }

    /// The Core run ID of the question in flight, if any.
    nonisolated var questionRunID: String? { cloudQuestion.withLock { $0.runID } }

    /// In-app cloud consent withdrawal (D-18) for the question in flight: marks it withdrawn
    /// at once and revokes its server scope. The caller turns consent off first and then
    /// cancels the question task to stop the SDK call. Returns false without a question.
    @discardableResult
    nonisolated func withdrawCloudQuestion() -> Bool {
        cloudQuestion.withLock { state in
            guard let runID = state.runID, state.withdrawal == nil else { return false }
            state.withdrawal = Task {
                #if DEBUG
                await RouteEvidence.shared.event(runID: runID, "consent_withdrawn", ["source": "in_app"])
                #endif
                await IOSQuestionWithdrawals.withdraw(runID: runID)
            }
            return true
        }
    }

    private func runQuestion(_ input: QuestionInput, locale: QuestionLocale,
                             expectedGeneration: Int64?, runID: String) async throws -> QuestionRun {
        let location = try store.recordingStaging()
        if let expectedGeneration, expectedGeneration != location.generation { throw StoreError.staleGeneration }
        let key = UUID()
        let now = Self.wallTime()
        let onDeviceOnly = questionMode() == .onDeviceOnly
        var spec = Self.questionSpec(key: key, runID: runID, generation: location.generation,
                                     locale: locale, now: now, permissions: .localOnly)
        let kind: QuestionKind
        let audioForEffect: Data?
        let inputSHA256: String
        let inputBytes: Int
        switch input {
        case .text(let text):
            try Self.validateText(text)
            guard text.utf8.count <= Self.questionTextByteLimit else { throw Error.invalidInput }
            kind = .text
            audioForEffect = nil
            inputSHA256 = SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
            inputBytes = text.utf8.count
            spec["kind"] = "text_goal"
            spec["inputText"] = text
        case .voice(let audio):
            guard audio.count <= 10 * 1_024 * 1_024,
                  audio.prefix(4).elementsEqual("RIFF".utf8), audio.dropFirst(8).prefix(4).elementsEqual("WAVE".utf8),
                  let player = try? AVAudioPlayer(data: audio), player.duration > 0,
                  player.duration <= CaptureCoordinator.voiceQuestionDuration else { throw Error.invalidInput }
            let duration = Int((player.duration * 1_000).rounded(.up))
            guard duration > 0, duration <= 30_000 else { throw Error.invalidInput }
            kind = .voice
            audioForEffect = audio
            inputSHA256 = SHA256.hash(data: audio).map { String(format: "%02x", $0) }.joined()
            inputBytes = audio.count
            spec["kind"] = "ptt_goal"
            spec["media"] = [
                "contextRef": key.uuidString, "clockDomain": "ios-question-samples",
                "acquisitionStartMs": 0, "acquisitionEndMs": duration, "frames": [],
                "audioSegments": [[
                    "id": key.uuidString, "sha256": inputSHA256,
                    "mimeType": "audio/wav", "startMs": 0, "endMs": duration, "serializedBytes": audio.count,
                ]],
            ] as Object
        }

        let request = QuestionRequest(id: key, kind: kind, inputSHA256: inputSHA256, inputBytes: inputBytes)
        var identity = questionIdentity(request, generation: location.generation)
        identity.runID = runID
        identity.locale = locale
        if let media = spec["media"] { identity.media = try Self.encode(media) }
        // Local preparation never resolves Firebase credentials or opens a server
        // scope. If it is unavailable, ONLY stays held; consent gates cloud as before.
        var route = await validatedQuestionRoute(localQuestionRoute, for: identity, local: true)
        if route == nil && !onDeviceOnly {
            route = await validatedQuestionRoute(questionRoute, for: identity, local: false)
        }
        try Task.checkCancellation()
        guard try store.generation() == identity.generation else { throw StoreError.staleGeneration }
        if let route {
            spec["scope"] = try Self.object(route.scope)
            if let authority = route.authority {
                spec["lease"] = ["generation": authority.leaseGeneration, "expiresAtMs": authority.leaseExpiresAtMs] as Object
                spec["deadlineMs"] = authority.deadlineMs
            }
        }
        let path = location.directory.appendingPathComponent("LatestQuestion.json")
        let previous = try? boundQuestion(at: path, generation: location.generation)?.request
        // Write the opaque pointer before starting Core. Recovery falls back to
        // the previous committed request if the process exits before the bind.
        try JSONEncoder().encode(QuestionPointer(latest: request, previous: previous))
            .write(to: path, options: [.atomic, .completeFileProtection])
        let cancellation = OSAllocatedUnfairLock(initialState: nil as Task<Data?, any Swift.Error>?)
        let runtime = try questionRuntime(identity: identity, runID: runID, route: route, audio: audioForEffect) {
            if cancellation.withLock({ $0 != nil }) { throw CancellationError() }
            try Task.checkCancellation()
        }
        _ = try await runtime.start(spec: Self.encode(spec),
                                    configuration: route?.configuration ?? Self.questionConfiguration(onDeviceOnly: onDeviceOnly))
        if route != nil {
            let result = await withTaskCancellationHandler {
                do { return Result<Data?, any Swift.Error>.success(try await runtime.run()) }
                catch { return .failure(error) }
            } onCancel: {
                cancellation.withLock { $0 = Task { try await runtime.cancel() } }
            }
            if let cancelled = cancellation.withLock({ $0 }) {
                do {
                    _ = try await cancelled.value
                } catch MemoedRuntimeError.invalidCoreResponse {
                    let settled = try await questionView(runtime, kind: kind)
                    switch settled.status {
                    case "completed", "partial", "cancelling", "cleanup_failed", "privacy_violation":
                        return settled
                    case "deferred", "failed", "expired", "invalidated", "cancelled":
                        break
                    default:
                        throw MemoedRuntimeError.invalidCoreResponse
                    }
                }
                throw CancellationError()
            }
            _ = try result.get()
        }
        try Task.checkCancellation()
        return try await questionView(runtime, kind: kind)
    }

    func voiceQuestionStaging() throws -> (directory: URL, generation: Int64) {
        let location = try store.recordingStaging()
        let directory = location.directory.appendingPathComponent("VoiceQuestions", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.completeUnlessOpen])
        return (directory, location.generation)
    }

    func restoreQuestion() async throws -> QuestionRun? {
        guard !questionRequestInFlight else { throw MemoedRuntimeError.busy }
        questionRequestInFlight = true
        defer { questionRequestInFlight = false }

        let location = try store.recordingStaging()
        let path = location.directory.appendingPathComponent("LatestQuestion.json")
        guard let existing = try boundQuestion(at: path, generation: location.generation) else { return nil }
        var identity = questionIdentity(existing.request, generation: location.generation)
        identity.runID = existing.runID
        identity.restoring = true
        var route = await validatedQuestionRoute(localQuestionRoute, for: identity, local: true)
        if route == nil { route = await validatedQuestionRoute(questionRoute, for: identity, local: false) }
        let runtime = try questionRuntime(identity: identity, runID: existing.runID, route: route, audio: nil)
        _ = try await runtime.restore(runID: existing.runID)
        try await runtime.reconcileRecordedOutcomes()
        return try await questionView(runtime, kind: existing.request.kind)
    }

    private func boundQuestion(at path: URL, generation: Int64) throws
        -> (request: QuestionRequest, runID: String)? {
        guard FileManager.default.fileExists(atPath: path.path) else { return nil }
        let pointer = try JSONDecoder().decode(QuestionPointer.self, from: Data(contentsOf: path))
        for request in [pointer.latest, pointer.previous].compactMap({ $0 }) {
            if let runID = try store.workflowRun(requestKey: request.id.uuidString, generation: generation) {
                return (request, runID)
            }
        }
        return nil
    }

    private static func questionSpec(key: UUID, runID: String, generation: Int64, locale: QuestionLocale,
                                     now: Int64, permissions: PurposePermissions) -> Object {
        [
            "runId": runID, "requestKey": key.uuidString, "ownerId": ownerID,
            "scope": questionScope(key, permissions: permissions),
            // 90-second question window: a cloud question makes two model calls and, per server command,
            // a device challenge round trip (measured on a real iPhone: about 60-70 s end to end).
            "lease": ["generation": generation, "expiresAtMs": now + 120_000],
            "locale": locale.rawValue, "nowMs": now, "deadlineMs": now + 90_000, "stopAtMs": now + 120_000,
            "inputRef": key.uuidString, "records": [],
        ]
    }

    private static func questionScope(_ key: UUID, permissions: PurposePermissions) -> Object {
        var scope: Object = [
            "digest": key.uuidString, "epoch": 1, "sourceRevision": 1, "serverSequence": 1,
            "sourceVersions": [], "sources": [],
        ]
        for (purpose, allowed) in permissions.fields { scope[purpose] = allowed }
        return scope
    }

    private static func questionAuthority(key: UUID, generation: Int64, observedAt: Int64,
                                          permissions: PurposePermissions) -> Object {
        var value = questionScope(key, permissions: permissions)
        value.removeValue(forKey: "sources")
        value["scopeDigest"] = value.removeValue(forKey: "digest")
        value["ownerId"] = ownerID
        value["observedAtMs"] = observedAt
        value["leaseGeneration"] = generation
        value["deleted"] = false
        return value
    }

    private func validatedQuestionRoute(_ provider: QuestionRouteProvider?, for identity: QuestionIdentity,
                                        local: Bool) async -> QuestionCloudRoute? {
        guard let provider, let digest = identity.cloudScopeDigest,
              let route = try? await provider(identity),
              let configuration = try? Self.object(route.configuration),
              let host = configuration["host"] as? Object,
              host["platform"] as? String == "ios", host["surface"] as? String == "firebase_apple",
              host["sdkVersion"] as? String == "13.2.0",
              configuration["mode"] as? String == (local ? "only_on_device" : "only_in_cloud"),
              configuration["localAllowed"] as? Bool == local,
              let scope = try? Self.object(route.scope), scope["digest"] as? String == digest,
              let sources = scope["sources"] as? [Object], sources.isEmpty,
              let versions = scope["sourceVersions"] as? [Object], versions.isEmpty else { return nil }
        if local {
            guard configuration["transportId"] as? String == "ios-question-native-v1",
                  host["cloudApi"] as? Bool == false, host["noCloudGuardVerified"] as? Bool == true,
                  scope["cloudAi"] as? Bool == false, route.authority == nil,
                  route.admit == nil, route.verify == nil else { return nil }
        }
        if let authority = route.authority {
            let now = Self.wallTime()
            guard authority.deadlineMs > now, authority.leaseExpiresAtMs > now,
                  authority.deadlineMs <= authority.leaseExpiresAtMs else { return nil }
        }
        return route
    }

    private func questionIdentity(_ request: QuestionRequest, generation: Int64) -> QuestionIdentity {
        QuestionIdentity(key: request.id, ownerID: Self.ownerID, generation: generation, kind: request.kind,
                         inputSHA256: request.inputSHA256, inputBytes: request.inputBytes)
    }

    private func questionRuntime(identity: QuestionIdentity, runID: String, route: QuestionCloudRoute?,
                                 audio: Data?, checkCancellation: @escaping @Sendable () throws -> Void = {}) throws -> MemoedRuntime {
        let journal = try store.workflowJournal(runID: runID, generation: identity.generation)
        let ports = QuestionPorts(store: store, identity: identity, runID: runID, journal: journal,
                                  route: route, audio: audio, checkCancellation: checkCancellation)
        return MemoedRuntime(core: MemoedNative.process, ports: ports, journal: journal)
    }

    private func questionView(_ runtime: MemoedRuntime, kind: QuestionKind) async throws -> QuestionRun {
        guard let snapshot = await runtime.snapshot(),
              let state = try Self.object(snapshot)["state"] as? Object else { throw Error.runtimeRejected }
        let data: Data
        if let pending = state["pending"] as? Object,
           pending["kind"] as? String == "refresh_authority", let id = pending["id"] as? String {
            // This local refresh has no external effect. Sending the event reads
            // current authority and can finish a refresh claimed before a crash.
            data = try await runtime.send(event: Self.encode(["type": "authority_refreshed", "effectId": id]))
        } else {
            guard let view = try await runtime.view() else { throw Error.runtimeRejected }
            data = view
        }
        let view = try JSONDecoder().decode(QuestionView.self, from: data)
        return QuestionRun(kind: kind, runID: view.runId, status: view.status, ledger: view.ledger)
    }

    /// The configuration without a cloud route. On-device-only requests ask Core for
    /// `only_on_device`; unavailable or unsupported local requests stay held.
    private static func questionConfiguration(onDeviceOnly: Bool = false) throws -> Data {
        try encode([
            "host": [
                "platform": "ios", "surface": "firebase_apple", "sdkVersion": "13.2.0",
                "localApi": false, "localReady": false, "secureContext": true, "userActivation": false,
                "noCloudGuardVerified": false, "cloudApi": false, "appCheckReady": false,
            ] as Object,
            "mode": onDeviceOnly ? "only_on_device" : "only_in_cloud", "localAllowed": onDeviceOnly,
            "transportId": "ios-questions-unconfigured",
            "modelProfile": [
                "id": "unconfigured", "cloudModel": "gemini-3.5-flash-lite", "localModel": NSNull(),
                "configDigest": "ios-questions-unconfigured", "evidenceId": "ios-questions-unconfigured",
                "inputTokenLimit": 4_096, "outputTokenLimit": 1_024,
                "modalities": ["text", "audio"], "features": [], "thinkingLevel": "MINIMAL",
                "languages": ["en", "ko"],
            ] as Object,
            "bounds": [],
        ] as Object)
    }
}

#if DEBUG
extension AppServices {
    struct PurposeFixtureReport: Sendable {
        let matrix: String
        let protection: String
    }

    private enum TransferPurpose: String {
        case sync, share
    }

    private struct PlannedEffect {
        let before: Object
        let after: Object
        let authority: Object

        var effect: Object? { after["effect"] as? Object }
    }

    func runPurposeFixture() async throws -> PurposeFixtureReport {
        let id = try await saveNote("Synthetic ferry boarding reference", purpose: .reference)
        guard let evidence = try search("ferry").cards.first(where: { $0.sourceID == id }) else {
            throw Error.missingOriginal
        }
        let source = try current(evidence)
        let generation = try store.generation()
        var rows: [String] = []
        var revocations = 0
        for mask in 0..<8 {
            let permissions = PurposePermissions(sync: mask & 4 != 0, cloudAi: mask & 2 != 0, share: mask & 1 != 0)
            let sync = try Self.planFixtureTransfer(.sync, source: source, permissions: permissions)
            let measurement = try Self.planFixtureCloud(generation: generation, permissions: permissions)
            let inference = try Self.planFixtureInference(measurement)
            let share = try Self.planFixtureTransfer(.share, source: source, permissions: permissions)
            let input = [permissions.sync, permissions.cloudAi, permissions.share]
            let effects = [
                sync.effect?["kind"] as? String == "dispatch_transfer",
                Self.isModelPayload(measurement.after) || inference != nil,
                share.effect?["kind"] as? String == "dispatch_transfer",
            ]
            rows.append("\(input.map { $0 ? "1" : "0" }.joined()) → \(effects.map { $0 ? "1" : "0" }.joined())")
            let withheld: Bool
            switch mask {
            case 1: withheld = try Self.transferRevocationWithholds(share, purpose: .share)
            case 2:
                if let inference {
                    withheld = try Self.cloudRevocationWithholds(measurement: measurement, inference: inference)
                } else {
                    withheld = false
                }
            case 4: withheld = try Self.transferRevocationWithholds(sync, purpose: .sync)
            default: withheld = false
            }
            if withheld { revocations += 1 }
        }
        let unreviewed = try Self.planFixtureTransfer(.share, source: source,
            permissions: PurposePermissions(sync: true, cloudAi: true, share: true), reviewed: false)
        let reviewBlocked = unreviewed.effect == nil &&
            (unreviewed.after["view"] as? Object)?["phase"] as? String == "awaiting_review"
        return PurposeFixtureReport(matrix: rows.joined(separator: "\n"),
            protection: "Revocations: \(revocations)/3\nUnreviewed Share: \(reviewBlocked ? "blocked" : "unexpected")")
    }

    private static func planFixtureTransfer(_ purpose: TransferPurpose, source: Object,
                                            permissions: PurposePermissions, reviewed: Bool = true) throws -> PlannedEffect {
        guard let id = source["id"] as? String else { throw Error.runtimeRejected }
        let version = source.filter { ["rowRevision", "contentRevision", "sourceEpoch"].contains($0.key) }
        let reference: Object = ["sourceId": id, "version": version]
        var selection = reference
        selection["excerpt"] = NSNull()
        selection["includeOriginal"] = false
        let intent: Object = [
            "ownerId": ownerID, "purpose": purpose.rawValue, "selections": [selection],
            "collections": [["id": "purpose-fixture", "body": "Synthetic ferry selection", "sources": [reference]]],
        ]
        let preview = try coreCommand("source_transfer_preview", ["intent": intent, "sources": [source]])
        guard let digest = preview["payloadSha256"] as? String,
              let payload = preview["payload"] as? Object, let sources = payload["sources"] else {
            throw Error.runtimeRejected
        }
        var authority: Object = [
            "ownerId": ownerID, "scopeDigest": digest, "consentEpoch": 1, "sourceVersions": sources,
            "revoked": false, "observedAtMs": 1_100, "serverSequence": 0,
        ]
        for (purpose, allowed) in permissions.fields { authority[purpose] = allowed }
        let before = try coreCommand("source_transfer_begin", ["spec": [
            "runId": UUID().uuidString, "clockDomain": "ios-purpose-fixture", "startedAtMs": 1_000,
            "stopAtMs": 2_000, "consentEpoch": 1, "intent": intent, "sources": [source],
            "reviewedSha256": reviewed ? digest as Any : NSNull(),
        ] as Object])
        let after = try fixtureStep("source_transfer_prepare_effect", before, authority: authority,
                                    clock: "ios-purpose-fixture")
        if let effect = after["effect"] as? Object {
            guard effect["kind"] as? String == "dispatch_transfer",
                  effect["purpose"] as? String == purpose.rawValue,
                  effect["payloadSha256"] as? String == digest,
                  let payloadJSON = effect["payloadJson"] as? String,
                  payloadJSON.utf8.count == preview["payloadBytes"] as? Int,
                  SHA256.hash(data: Data(payloadJSON.utf8)).map({ String(format: "%02x", $0) }).joined() == digest,
                  let attachments = effect["attachments"] as? [Object], attachments.isEmpty else {
                throw Error.runtimeRejected
            }
        }
        return PlannedEffect(before: before, after: after, authority: authority)
    }

    private static func planFixtureCloud(generation: Int64, permissions: PurposePermissions) throws -> PlannedEffect {
        let key = UUID()
        var spec = questionSpec(key: key, runID: UUID().uuidString, generation: generation, locale: .en,
                                now: 1_000, permissions: permissions)
        spec["kind"] = "text_goal"
        spec["inputText"] = "What time is the ferry?"
        let authority = questionAuthority(key: key, generation: generation, observedAt: 1_100, permissions: permissions)
        var config = try object(questionConfiguration())
        guard var host = config["host"] as? Object, let profile = config["modelProfile"] as? Object,
              let digest = profile["configDigest"] as? String else { throw Error.runtimeRejected }
        // Simulated prerequisites exercise Core's policy without attaching a provider.
        host["cloudApi"] = true
        host["appCheckReady"] = true
        config["host"] = host
        config["bounds"] = [["mode": "only_in_cloud", "maximum": 1, "cloudMaximum": 1,
                             "evidenceId": "ios-synthetic-purpose-bound", "configDigest": digest]]
        let started = try coreCommand("runtime_begin", ["spec": spec, "configuration": config])
        guard let effect = started["effect"] as? Object, let id = effect["id"] as? String else {
            throw Error.runtimeRejected
        }
        let before = try fixtureStep("runtime_advance", started, authority: authority,
                                     event: ["type": "authority_refreshed", "effectId": id])
        let after = try fixtureStep("runtime_prepare_effect", before, authority: authority)
        return PlannedEffect(before: before, after: after, authority: authority)
    }

    private static func planFixtureInference(_ measurement: PlannedEffect) throws -> PlannedEffect? {
        guard let effect = measurement.effect else { return nil }
        guard effect["kind"] as? String == "measure_input", let id = effect["id"],
              let request = effect["request"] as? Object, let sdkVersion = request["sdkVersion"],
              let profile = request["modelProfile"] as? Object, let modelID = profile["cloudModel"],
              let configDigest = profile["configDigest"], let payload = request["payload"] as? Object,
              let payloadSHA256 = payload["sha256"] else { throw Error.runtimeRejected }
        let observed: Object = [
            "method": "firebase_cloud_count_tokens", "sdkVersion": sdkVersion, "modelId": modelID,
            "modelConfigDigest": configDigest, "payloadSha256": payloadSHA256, "mediaSha256": NSNull(),
            "totalTokens": 1, "startedAtMs": 1_100, "finishedAtMs": 1_100, "completeEnvelope": true,
            "responseSha256": String(repeating: "a", count: 64),
        ]
        let measured = try fixtureStep("runtime_advance", measurement.after, authority: measurement.authority,
            event: ["type": "input_measured", "effectId": id, "measurements": [observed]])
        let reservation = try fixtureStep("runtime_prepare_effect", measured, authority: measurement.authority)
        guard let command = reservation["effect"] as? Object, command["kind"] as? String == "reserve_attempts",
              let reservationID = command["id"] else { throw Error.runtimeRejected }
        let before = try fixtureStep("runtime_advance", reservation, authority: measurement.authority,
            event: ["type": "reservation_committed", "effectId": reservationID, "receiptId": "synthetic-budget"])
        let after = try fixtureStep("runtime_prepare_effect", before, authority: measurement.authority)
        guard (after["effect"] as? Object)?["kind"] as? String == "invoke_sdk" else { throw Error.runtimeRejected }
        return PlannedEffect(before: before, after: after, authority: measurement.authority)
    }

    private static func transferRevocationWithholds(_ plan: PlannedEffect, purpose: TransferPurpose) throws -> Bool {
        guard let effect = plan.effect, effect["kind"] as? String == "dispatch_transfer",
              let id = effect["id"], let digest = effect["payloadSha256"] else { return false }
        var authority = plan.authority
        authority[purpose.rawValue] = false
        let beforeDispatch = try fixtureStep("source_transfer_prepare_effect", plan.before, authority: authority,
                                              clock: "ios-purpose-fixture")
        let receiptID = "synthetic-late-receipt"
        var response: Object = ["type": purpose == .sync ? "sync_committed" : "handoff_accepted",
                                "effectId": id, "payloadSha256": digest, "receiptId": receiptID]
        if purpose == .sync { response["serverSequence"] = 1 }
        let control = try fixtureStep("source_transfer_advance", plan.after, authority: plan.authority,
                                      clock: "ios-purpose-fixture", event: response)
        let late = try fixtureStep("source_transfer_advance", plan.after, authority: authority,
                                   clock: "ios-purpose-fixture", event: response)
        let view = late["view"] as? Object
        let state = late["state"] as? Object
        return beforeDispatch["effect"] is NSNull &&
            (late["effect"] as? Object)?["kind"] as? String != "dispatch_transfer" &&
            (control["view"] as? Object)?["current"] as? Bool == true &&
            view?["current"] as? Bool == false && state?["receiptId"] as? String == receiptID &&
            view?["phase"] as? String == (purpose == .sync ? "synced" : "handed_off") &&
            (purpose != .sync || state?["syncCommitSequence"] as? Int == 1)
    }

    private static func cloudRevocationWithholds(measurement: PlannedEffect, inference: PlannedEffect) throws -> Bool {
        guard let effect = inference.effect, effect["kind"] as? String == "invoke_sdk",
              let id = effect["id"], let request = effect["request"] as? Object,
              let sdkVersion = request["sdkVersion"], let dispatchedAt = request["dispatchedAtMs"],
              let profile = request["modelProfile"] as? Object, let modelID = profile["cloudModel"] else {
            return false
        }
        var authority = inference.authority
        authority["cloudAi"] = false
        let beforeMeasurement = try fixtureStep("runtime_prepare_effect", measurement.before, authority: authority)
        let beforeSDK = try fixtureStep("runtime_prepare_effect", inference.before, authority: authority)
        let observation: Object = [
            "sdkVersion": sdkVersion, "modelId": modelID, "startedAtMs": dispatchedAt,
            "finishedAtMs": 1_100, "traceId": id, "usage": NSNull(),
        ]
        let response: Object = [
            "type": "sdk_completed", "effectId": id, "request": request, "provenance": "in_cloud",
            "observedLocal": 0, "observedCloud": 1, "verifiedUnused": 0, "finishReason": "stop",
            "output": ["type": "plan", "steps": []] as Object, "observation": observation,
        ]
        let control = try fixtureStep("runtime_advance", inference.after, authority: inference.authority, event: response)
        let late = try fixtureStep("runtime_advance", inference.after, authority: authority, event: response)
        let view = late["view"] as? Object
        let ledger = view?["ledger"] as? Object
        return !isModelPayload(beforeMeasurement) && !isModelPayload(beforeSDK) &&
            (beforeSDK["effect"] as? Object)?["kind"] as? String == "cancel_operation" &&
            (control["effect"] as? Object)?["kind"] as? String == "refresh_authority" &&
            late["effect"] is NSNull && view?["status"] as? String == "invalidated" &&
            view?["artifact"] is NSNull && ledger?["observedCloud"] as? Int == 1
    }

    private static func isModelPayload(_ result: Object) -> Bool {
        guard let kind = (result["effect"] as? Object)?["kind"] as? String else { return false }
        return kind == "measure_input" || kind == "invoke_sdk"
    }

    private static func fixtureStep(_ operation: String, _ previous: Object, authority: Object,
                                    clock: String? = nil, event: Object? = nil) throws -> Object {
        guard let state = previous["state"] as? Object, let revision = state["revision"] else {
            throw Error.runtimeRejected
        }
        var body: Object = ["state": state, "expectedRevision": revision, "nowMs": 1_100, "authority": authority]
        body["clockDomain"] = clock
        body["event"] = event
        return try coreCommand(operation, body)
    }
}
#endif
