import CryptoKit
import Foundation
import MemoedStore

typealias WireObject = [String: Any]

func wire(_ data: Data) throws -> WireObject {
    guard let object = try JSONSerialization.jsonObject(with: data) as? WireObject else {
        throw CaptureError.invalidData
    }
    return object
}

func encode(_ object: WireObject) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
}

func digest(_ bytes: Data) -> String {
    SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}

struct MemoryEntry: Identifiable, Sendable {
    struct SearchProof: Sendable {
        let access: Data
        let card: Data
    }

    let id: String
    let kind: String
    let text: String?
    let isCorrected: Bool
    let recordedAt: Date
    let generation: Int64
    let version: Data
    let proof: SearchProof?

    var title: String {
        text ?? String(localized: "Screen and voice record")
    }
}

struct MemoryOriginal: Identifiable, Sendable {
    let id: String
    let mime: String
    let bytes: Data
}

final class LocalLibrary: Sendable {
    static let owner = "device-local"
    let store: ProtectedStore
    let clock: CaptureClock
    private let marker: URL
    private let recognizer: ScreenTextRecognizer
    private let onRecognitionFailure: @Sendable (ScreenTextFailure) -> Void

    struct Pending: Codable, Equatable {
        let id: UUID
        let generation: Int64
        let recordedAtMs: Int64
    }

    init(root: URL, keys: (any StoreKeyProvider)? = nil, clock: CaptureClock = .live,
         recognizer: ScreenTextRecognizer = .vision,
         onRecognitionFailure: @escaping @Sendable (ScreenTextFailure) -> Void = ScreenTextFailure.diagnose) throws {
        self.clock = clock
        self.recognizer = recognizer
        self.onRecognitionFailure = onRecognitionFailure
        marker = root.appendingPathComponent("PendingCapture.json")
        let store = try ProtectedStore(root: root, ownerID: Self.owner, keys: keys)
        try store.recover(authority: encode([
            "schemaVersion": 1, "policyVersion": 1, "ownerId": Self.owner,
            "sequence": 0, "confirmed": true, "tombstones": [],
        ]))
        self.store = store
    }

    static func wallTime() -> Int64 { Int64(Date().timeIntervalSince1970 * 1_000) }

    // This pointer contains only a random run ID, local generation and date.
    // The Core state, original bytes and outcomes live in the encrypted Store.
    func pending() throws -> Pending? {
        do { return try JSONDecoder().decode(Pending.self, from: Data(contentsOf: marker)) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return nil }
    }

    func remember(_ item: Pending) throws {
        let files = FileManager.default
        let temporary = marker.deletingLastPathComponent().appendingPathComponent(item.id.uuidString + ".pending")
        defer { try? files.removeItem(at: temporary) }
        try JSONEncoder().encode(item).write(to: temporary, options: .atomic)
        // Publish the complete pointer only if there is no current capture.
        do { try files.linkItem(at: temporary, to: marker) }
        catch let error as CocoaError where error.code == .fileWriteFileExists { throw StoreError.conflict }
    }

    func clear(_ item: Pending) throws {
        guard try pending() == item else { return }
        try FileManager.default.removeItem(at: marker)
    }

    func entries() throws -> [MemoryEntry] {
        try page(after: nil).entries
    }

    func page(after cursor: ProtectedStore.LocalSourceCursor?) throws
        -> (entries: [MemoryEntry], next: ProtectedStore.LocalSourceCursor?) {
        let page = try store.localSourceWindow(after: cursor)
        let entries = try page.ids.compactMap { id -> MemoryEntry? in
            guard let source = try store.source(id) else { return nil }
            return try Self.entry(wire(source), generation: page.generation)
        }
        return (entries, page.next)
    }

    func entry(id: String) throws -> MemoryEntry? {
        let generation = try store.generation()
        guard let data = try store.source(id), try store.generation() == generation else { return nil }
        let source = try wire(data)
        guard source["status"] as? String == "active", source["isSample"] as? Bool == false,
              source["origin"] as? String != "shared" else { return nil }
        return try Self.entry(source, generation: generation)
    }

    func search(_ query: String) throws -> [MemoryEntry] {
        if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return try entries() }
        guard query.utf8.count <= 1_024 else { throw CaptureError.invalidData }
        let page = try store.localSourceWindow()
        let response = try wire(store.searchSources(spec: encode([
            "ownerId": Self.owner, "sourceIds": page.ids, "query": query, "limit": 8,
        ])))
        guard response["ok"] as? Bool == true, let result = response["result"] as? WireObject,
              let cards = result["cards"] as? [WireObject],
              let access = response["originalAccess"] as? WireObject,
              let generation = access["generation"] as? Int64, page.generation == generation else {
            throw CaptureError.invalidData
        }
        let accessBytes = try encode(access)
        return try cards.compactMap { card in
            guard let id = card["sourceId"] as? String, let source = try store.source(id),
                  let cardVersion = card["version"] as? WireObject else { return nil }
            let proof = MemoryEntry.SearchProof(access: accessBytes, card: try encode(card))
            let entry = try Self.entry(wire(source), generation: generation, proof: proof)
            return try entry.version == encode(cardVersion) ? entry : nil
        }
    }

    func open(_ entry: MemoryEntry) throws -> [MemoryOriginal] {
        let raw = try store.localLibraryOriginal(sourceID: entry.id, generation: entry.generation,
                                                 expectedVersion: entry.version, maximumBytes: 4 * 1_024 * 1_024)
        if entry.kind == "note" {
            if let proof = entry.proof {
                let result = try wire(store.openTextOriginal(access: proof.access, card: proof.card))
                guard Self.originalResult(result)?["status"] as? String == "local" else {
                    throw StoreError.authentication
                }
            }
            return [MemoryOriginal(id: entry.id, mime: "text/plain", bytes: raw)]
        }
        guard let marker = try store.contextOriginal(contextID: entry.id),
              try wire(marker)["sha256"] as? String == digest(raw) else { throw StoreError.authentication }
        let manifest = try wire(raw)
        let originals = try Self.members(manifest)
        var items = try originals.map { member in
            guard let handle = member["handle"] as? String, handle.hasPrefix(entry.id + ":"),
                  let mime = member["mimeType"] as? String, ["audio/wav", "image/png"].contains(mime),
                  let bytes = try store.stagedOriginal(handle: handle),
                  bytes.count == member["bytes"] as? Int, digest(bytes) == member["sha256"] as? String else {
                throw StoreError.authentication
            }
            return MemoryOriginal(id: handle, mime: mime, bytes: bytes)
        }
        if let proof = entry.proof {
            let verified = try store.openContextPngOriginal(access: proof.access, card: proof.card)
            guard let result = Self.originalResult(try wire(verified.response)), result["status"] as? String == "local",
                  let selected = result["target"] as? WireObject, let assetID = selected["assetId"] as? String,
                  let member = originals.first(where: { $0["assetId"] as? String == assetID }),
                  let index = items.firstIndex(where: { $0.id == member["handle"] as? String }),
                  items[index].bytes == verified.original else {
                throw StoreError.authentication
            }
            let anchored = items.remove(at: index)
            items.insert(anchored, at: 0)
        }
        _ = try current(entry)
        return items
    }

    func saveNote(_ body: String) async throws -> String {
        try Self.validate(body)
        let id = UUID().uuidString
        let bytes = Data(body.utf8)
        let sha = digest(bytes)
        let original: WireObject = ["handle": id, "sha256": sha, "bytes": bytes.count, "availability": "local"]
        let content = Self.content(body, sha: sha, method: "original_text", version: "utf8-v1",
                                   anchor: ["kind": "text", "startByte": 0, "endByte": bytes.count])
        let source = Self.source(id, kind: "note", original: original, content: content, at: Self.wallTime())
        try await mutate(source, type: "ingest", generation: store.generation(), original: bytes)
        return id
    }

    /// Publish a browseable Source only after the claimed ContextSet has a durable manifest.
    /// Missing OCR stays absent. It is valid to keep a capture with no searchable text.
    func publishCapture(_ item: Pending) async throws {
        let id = item.id.uuidString
        guard try item.generation == store.generation() else { throw StoreError.staleGeneration }
        if try store.source(id) != nil { return }
        guard let descriptor = try store.contextOriginal(contextID: id) else { throw StoreError.missingOriginal }
        let original = try wire(descriptor)
        guard let handle = original["handle"] as? String, let raw = try store.stagedOriginal(handle: handle),
              digest(raw) == original["sha256"] as? String else { throw StoreError.authentication }
        let manifest = try wire(raw)
        guard try !Self.members(manifest).isEmpty else { return }
        let content = await recognize(manifest, sha: digest(raw))
        let source = Self.source(id, kind: "capture", original: original, content: content, at: item.recordedAtMs)
        try await mutate(source, type: "ingest", generation: item.generation, original: raw)
    }

    func correct(_ entry: MemoryEntry, body: String) async throws {
        try Self.validate(body)
        let source = try current(entry)
        try await mutate(source, type: "correct_text", generation: entry.generation,
                         fields: ["body": body, "recordedAtMs": max(Self.wallTime(), source["recordedAtMs"] as? Int64 ?? 0)])
    }

    func delete(_ entry: MemoryEntry) async throws {
        let source = try current(entry)
        try await mutate(source, type: "delete", generation: entry.generation,
                         fields: ["recordedAtMs": max(Self.wallTime(), source["recordedAtMs"] as? Int64 ?? 0)])
    }

    func prepare(_ entry: MemoryEntry, title: String, planID: String? = nil) throws {
        guard try !open(entry).isEmpty else { throw StoreError.missingOriginal }
        let selection = PreparationSourceSelection(sourceID: entry.id, expectedVersion: entry.version)
        if let planID {
            try store.addLocalPreparationSources([selection], to: planID, generation: entry.generation)
            return
        }
        try store.createLocalPreparationPlan(id: UUID().uuidString, title: title, goal: "",
                                             createdAtMs: Self.wallTime(), sources: [selection],
                                             generation: entry.generation)
    }

    func plans() throws -> [ProtectedStore.LocalPreparationPlan] { try store.localPreparationPlans() }

    private func current(_ entry: MemoryEntry) throws -> WireObject {
        try store.withLocalShareSource(sourceID: entry.id, generation: entry.generation,
                                       expectedVersion: entry.version, wire)
    }

    private func mutate(_ source: WireObject, type: String, generation: Int64, original: Data? = nil,
                        fields: WireObject = [:]) async throws {
        guard let id = source["id"] as? String, let epoch = source["sourceEpoch"] as? UInt64 else {
            throw CaptureError.invalidData
        }
        let run = UUID().uuidString
        let handle = (source["original"] as? WireObject)?["handle"] as? String
        let ports = MemoedSourceStorePorts(store: store, sourceID: id, generation: generation,
                                          missingSourceEpoch: epoch, clock: clock.now,
                                          original: { $0 == handle ? original : nil })
        let runtime = MemoedRuntime(core: MemoedNative.process, ports: ports,
                                    journal: try store.journal(runID: run, sourceID: id, generation: generation),
                                    engine: .source, clockDomain: clock.domain, clock: clock.now)
        var mutation = fields
        mutation["type"] = type
        mutation["source"] = source
        let now = clock.now()
        _ = try await runtime.start(spec: encode(["runId": run, "clockDomain": clock.domain, "startedAtMs": now,
                                                  "stopAtMs": now + 120_000, "mutation": mutation]))
        guard let view = try await runtime.run(), try wire(view)["saved"] as? Bool == true else {
            throw CaptureError.storeFailed
        }
    }

    private static func originalResult(_ response: WireObject) -> WireObject? {
        guard response["ok"] as? Bool == true else { return nil }
        return response["result"] as? WireObject
    }

    private static func entry(_ source: WireObject, generation: Int64,
                              proof: MemoryEntry.SearchProof? = nil) throws -> MemoryEntry {
        guard let id = source["id"] as? String, let kind = source["kind"] as? String,
              let ms = source["firstObservedAtMs"] as? Int64 else { throw CaptureError.invalidData }
        var version: WireObject = [:]
        for field in ["rowRevision", "contentRevision", "sourceEpoch"] { version[field] = source[field] }
        let correction = (source["correction"] as? WireObject)?["body"] as? String
        let original = (source["content"] as? WireObject)?["body"] as? String
        return try MemoryEntry(id: id, kind: kind, text: correction ?? original, isCorrected: correction != nil,
                               recordedAt: Date(timeIntervalSince1970: Double(ms) / 1_000),
                               generation: generation, version: encode(version), proof: proof)
    }

    private static func validate(_ body: String) throws {
        guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, body.utf8.count <= 32_768 else {
            throw CaptureError.invalidData
        }
    }

    private static func members(_ manifest: WireObject) throws -> [WireObject] {
        guard let audio = manifest["audio"] as? [WireObject], let images = manifest["images"] as? [WireObject] else {
            throw CaptureError.invalidData
        }
        return try images.map {
            guard let asset = $0["asset"] as? WireObject else { throw CaptureError.invalidData }
            return asset
        } + audio
    }

    private func recognize(_ manifest: WireObject, sha: String) async -> WireObject? {
        guard let images = manifest["images"] as? [WireObject],
              let active = manifest["activeAtMs"] as? UInt64 else { return nil }
        // A Source has one text anchor. Keep the earliest image with recognized text.
        for image in images {
            // Core only resolves a screen text anchor for a recorded selection.
            guard image["selection"] is WireObject,
                  let asset = image["asset"] as? WireObject, let timing = asset["timing"] as? WireObject,
                  let acquired = timing["lowerMs"] as? UInt64, acquired >= active,
                  let handle = asset["handle"] as? String, let shaImage = asset["sha256"] as? String else { continue }
            guard let png = try? store.stagedOriginal(handle: handle), digest(png) == shaImage else {
                onRecognitionFailure(.originalUnavailable)
                continue
            }
            do {
                guard let text = try await recognizer.read(png) else { continue }
                guard (try? Self.validate(text)) != nil else { throw ScreenTextFailure.invalidText }
                return Self.content(text, sha: sha, method: "ocr", version: recognizer.methodVersion,
                                    anchor: ["kind": "frame", "atMs": acquired - active, "frameSha256": shaImage])
            } catch {
                let failure = error as? ScreenTextFailure ?? .recognitionFailed
                onRecognitionFailure(failure)
                switch failure {
                case .unsupportedRevision, .unsupportedLanguages, .capabilityQueryFailed, .deadlineExceeded,
                     .recognitionBusy: return nil
                default: continue
                }
            }
        }
        return nil
    }

    private static func source(_ id: String, kind: String, original: WireObject, content: WireObject?,
                               at: Int64) -> WireObject {
        ["schemaVersion": 1, "id": id, "ownerId": owner, "kind": kind, "origin": "own_capture",
         "isSample": false, "status": "active", "uploadStatus": "pending", "rowRevision": 1,
         "contentRevision": 1, "sourceEpoch": UInt64(1), "original": original, "content": content as Any? ?? NSNull(),
         "correction": NSNull(), "sourceDeclaredAt": NSNull(), "firstObservedAtMs": at, "recordedAtMs": at]
    }

    private static func content(_ body: String, sha: String, method: String, version: String,
                                anchor: WireObject) -> WireObject {
        ["schemaVersion": 1, "contentRevision": 1, "purpose": "own_record", "originalSha256": sha,
         "body": body, "method": method, "methodVersion": version, "anchor": anchor]
    }
}
