import AVFoundation
import CryptoKit
import Foundation
import MemoedStore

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
        fileprivate let version: Version
        fileprivate let generation: Int64
    }

    typealias LibraryCursor = ProtectedStore.LocalSourceCursor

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
        let sourceID: String
        let purpose: Purpose
        let excerpt: String
        let corrected: Bool
    }

    struct Presentation: Sendable {
        let library: LibraryPage
        let preparation: [Preparation]
    }

    private typealias Object = [String: Any]
    private static let ownerID = "device-local"
    private static let clockDomain = "ios-uptime-v1"
    private static let maximumTextBytes = 32_768
    private let store: ProtectedStore
    private var questionRequestInFlight = false

    init(root: URL) throws {
        let store = try ProtectedStore(root: root, ownerID: Self.ownerID)
        try store.recover(authority: Self.localAuthority())
        self.store = store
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
        try Presentation(library: library(), preparation: preparations())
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
            let source = try Self.object(data)
            guard source["status"] as? String == "active" || source["status"] as? String == "origin_missing",
                  source["origin"] as? String != "shared", source["isSample"] as? Bool == false,
                  let kind = Kind(rawValue: source["kind"] as? String ?? ""),
                  let time = source["recordedAtMs"] as? Double else { return nil }
            return Record(id: id, kind: kind, purpose: Self.purpose(source), body: Self.body(source),
                          recordedAt: Date(timeIntervalSince1970: time / 1_000), version: try Self.decode(Version.self, source),
                          generation: page.generation)
        }
        return LibraryPage(entries: records, next: page.next)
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

    func saveMedia(_ original: Data, kind: Kind, ownRecording: Bool = false, captureID: UUID = UUID(),
                   recordedAt: Date? = nil, stagedGeneration: Int64? = nil) async throws -> String {
        guard kind == .audio || kind == .photo || kind == .video, !original.isEmpty,
              original.count <= CaptureCoordinator.maxOriginalBytes, !ownRecording || kind == .audio else {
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
            "origin": ownRecording ? "own_capture" : "unknown_import",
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
        return id
    }

    func search(_ query: String) throws -> Lookup {
        guard query.utf8.count <= 1_024 else { throw Error.invalidInput }
        let scope = try store.localSourceWindow()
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
        return try store.localLibraryOriginal(sourceID: record.id, generation: record.generation,
                                               expectedVersion: Self.encode(record.version.wire),
                                               maximumBytes: text ? 4 * 1_024 * 1_024 : CaptureCoordinator.maxOriginalBytes)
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
        let item = try Self.preparation(source)
        try store.recordLocalPreparation(sourceID: evidence.sourceID, generation: evidence.generation,
                                         expectedVersion: Self.encode(evidence.version.wire))
        return item
    }

    func preparations() throws -> [Preparation] {
        try store.localPreparationSources().map { try Self.preparation(Self.object($0)) }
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

    private static func preparation(_ source: Object) throws -> Preparation {
        guard let id = source["id"] as? String, let body = body(source) else { throw Error.invalidInput }
        return Preparation(sourceID: id, purpose: purpose(source), excerpt: body,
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

    private static func wallTime() -> Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }
    private static func now() -> UInt64 { UInt64(ProcessInfo.processInfo.systemUptime * 1_000) }
}

#if DEBUG
extension AppServices {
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
    }

    private struct QuestionPointer: Codable {
        let latest: QuestionRequest
        let previous: QuestionRequest?
    }

    private struct LocalQuestionPorts: MemoedPorts {
        let store: ProtectedStore
        let generation: Int64
        let key: UUID

        func authority() async throws -> Data {
            guard try store.generation() == generation else { throw StoreError.staleGeneration }
            var value = AppServices.questionScope(key)
            value.removeValue(forKey: "sources")
            value["scopeDigest"] = value.removeValue(forKey: "digest")
            value["ownerId"] = AppServices.ownerID
            value["observedAtMs"] = AppServices.wallTime()
            value["leaseGeneration"] = generation
            value["deleted"] = false
            return try AppServices.encode(value)
        }

        func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
            throw Error.runtimeRejected
        }
    }

    func startQuestion(_ input: QuestionInput, locale: QuestionLocale,
                       expectedGeneration: Int64? = nil) async throws -> QuestionRun {
        guard !questionRequestInFlight else { throw MemoedRuntimeError.busy }
        questionRequestInFlight = true
        defer { questionRequestInFlight = false }

        let location = try store.recordingStaging()
        if let expectedGeneration, expectedGeneration != location.generation { throw StoreError.staleGeneration }
        let key = UUID()
        let runID = UUID().uuidString
        let now = Self.wallTime()
        var spec: Object = [
            "runId": runID, "requestKey": key.uuidString, "ownerId": Self.ownerID,
            "scope": Self.questionScope(key), "lease": ["generation": location.generation, "expiresAtMs": now + 90_000],
            "locale": locale.rawValue, "nowMs": now, "deadlineMs": now + 45_000, "stopAtMs": now + 90_000,
            "inputRef": key.uuidString, "records": [],
        ]
        let kind: QuestionKind
        switch input {
        case .text(let text):
            try Self.validateText(text)
            guard text.utf8.count <= Self.questionTextByteLimit else { throw Error.invalidInput }
            kind = .text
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
            spec["kind"] = "ptt_goal"
            spec["media"] = [
                "contextRef": key.uuidString, "clockDomain": "ios-question-samples",
                "acquisitionStartMs": 0, "acquisitionEndMs": duration, "frames": [],
                "audioSegments": [[
                    "id": key.uuidString, "sha256": SHA256.hash(data: audio).map { String(format: "%02x", $0) }.joined(),
                    "mimeType": "audio/wav", "startMs": 0, "endMs": duration, "serializedBytes": audio.count,
                ]],
            ] as Object
        }

        let request = QuestionRequest(id: key, kind: kind)
        let path = location.directory.appendingPathComponent("LatestQuestion.json")
        let previous = try? boundQuestion(at: path, generation: location.generation)?.request
        // Write the opaque pointer before starting Core. Recovery falls back to
        // the previous committed request if the process exits before the bind.
        try JSONEncoder().encode(QuestionPointer(latest: request, previous: previous))
            .write(to: path, options: [.atomic, .completeFileProtection])
        let runtime = try questionRuntime(key: key, runID: runID, generation: location.generation)
        _ = try await runtime.start(spec: Self.encode(spec), configuration: Self.questionConfiguration())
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
        let runtime = try questionRuntime(key: existing.request.id, runID: existing.runID,
                                          generation: location.generation)
        _ = try await runtime.restore(runID: existing.runID)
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

    private static func questionScope(_ key: UUID) -> Object {
        [
            "digest": key.uuidString, "epoch": 1, "sourceRevision": 1, "serverSequence": 1,
            "cloudAi": false, "sync": false, "share": false, "sourceVersions": [], "sources": [],
        ]
    }

    private func questionRuntime(key: UUID, runID: String, generation: Int64) throws -> MemoedRuntime {
        MemoedRuntime(core: MemoedNative.process,
                      ports: LocalQuestionPorts(store: store, generation: generation, key: key),
                      journal: try store.workflowJournal(runID: runID, generation: generation))
    }

    private func questionView(_ runtime: MemoedRuntime, kind: QuestionKind) async throws -> QuestionRun {
        guard let snapshot = await runtime.snapshot(),
              let state = try Self.object(snapshot)["state"] as? Object else { throw Error.runtimeRejected }
        let data: Data
        if let pending = state["pending"] as? Object {
            guard pending["kind"] as? String == "refresh_authority",
                  let id = pending["id"] as? String else { throw Error.runtimeRejected }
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

    private static func questionConfiguration() throws -> Data {
        try encode([
            "host": [
                "platform": "ios", "surface": "firebase_apple", "sdkVersion": "13.2.0",
                "localApi": false, "localReady": false, "secureContext": true, "userActivation": false,
                "noCloudGuardVerified": false, "cloudApi": false, "appCheckReady": false,
            ] as Object,
            "mode": "only_in_cloud", "localAllowed": false, "transportId": "ios-questions-unconfigured",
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
