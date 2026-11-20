import Foundation

/// The protected manifest saved by `storeCollectionContext` is at most 4 MiB.
private let maxContextManifestBytes = 4 * 1024 * 1024
/// The Core `audio_gate` transport limit for one complete RIFF/PCM member.
let maxContextWavBytes = 1024 * 1024
private let inspectWav = Data(#"{"schemaVersion":1,"operation":"audio_gate","wav":[]}"#.utf8)

/// The anchor, Core target, MIME type and byte limit of an acquired ContextSet member.
struct ContextMemberFormat: Sendable {
    let anchorKind: String
    let targetKind: String
    let mimeType: String
    let byteLimit: Int

    static let wav = ContextMemberFormat(anchorKind: "audio", targetKind: "context_audio", mimeType: "audio/wav",
                                         byteLimit: maxContextWavBytes)
    /// Acquired images keep the Store's captured-image limit; ImageIO validation applies the photo raster limits.
    static let png = ContextMemberFormat(anchorKind: "frame", targetKind: "context_screen", mimeType: "image/png",
                                         byteLimit: StorePayloadLimit.capturedImage.bytes)
}

/// The member selected by Core in the first Store snapshot and the identities the final snapshot must still see.
struct SelectedContextMember {
    let manifest: ContextOriginalIdentity
    let member: ContextOriginalIdentity
    let descriptor: Object
    let target: Object
    let bytes: Data
}

/// Overwrites the storage of an unreturned original, including copies that share it.
func wipe(_ data: Data) {
    data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress, !raw.isEmpty else { return }
        _ = memset_s(UnsafeMutableRawPointer(mutating: base), raw.count, 0, raw.count)
    }
}

/// The authenticated Media row of a ContextSet manifest or member.
struct ContextOriginalIdentity: Equatable {
    let handle: String
    let bytes: Int
    let sha256: String
    let revision: Int64
    let generation: Int64
    let keyVersion: Int
    let nonce: Data
}

extension ProtectedStore {
    /// The `context_manifest` marker of a capture whose Core preflight requires the ContextSet manifest.
    /// Ordinary staging has no marker. A marker that differs from the current Source original is a binding failure.
    func contextManifestLocked(_ current: CurrentOriginal, anchorKind: String) throws -> Object? {
        guard current.decision == "verification_required", current.source["kind"] as? String == "capture",
              let content = current.source["content"] as? Object, let anchor = content["anchor"] as? Object,
              anchor["kind"] as? String == anchorKind,
              let marker = try contextOriginalLocked(current.sourceID, generation: current.generation) else { return nil }
        guard same(marker, current.source["original"]) else { throw StoreError.authentication }
        return marker
    }

    /// Authenticates the Media descriptor of `descriptor` within the ContextSet Source and generation.
    func contextMediaLocked(_ sourceID: String, _ descriptor: Object, generation: Int64) throws -> ContextOriginalIdentity {
        let handle = try text(descriptor["handle"]), sha256 = try text(descriptor["sha256"])
        try opaque(handle)
        let count = try integer(descriptor["bytes"])
        guard let row = try stored("media", handle), row.source == sourceID, row.generation == generation else {
            throw StoreError.authentication
        }
        let metadata = try json(unseal(row))
        guard metadata["sha256"] as? String == sha256, (try? integer(metadata["bytes"])) == count else {
            throw StoreError.authentication
        }
        return ContextOriginalIdentity(handle: handle, bytes: Int(count), sha256: sha256, revision: row.revision,
                                       generation: row.generation, keyVersion: row.keyVersion, nonce: row.nonce)
    }

    func contextMediaExists(_ identity: ContextOriginalIdentity) -> Bool {
        FileManager.default.fileExists(atPath: mediaURL(identity.handle).path)
    }

    /// Reads an authenticated original no larger than `limit` and checks its length and digest.
    func contextBytesLocked(_ identity: ContextOriginalIdentity, limit: Int) throws -> Data {
        guard (1...limit).contains(identity.bytes),
              let raw = try originalLocked(identity.handle, generation: identity.generation, boundedBytes: identity.bytes)
        else { throw StoreError.authentication }
        guard raw.count == identity.bytes, hash(raw) == identity.sha256 else {
            wipe(raw)
            throw StoreError.authentication
        }
        return raw
    }

    /// Passes the exact protected manifest to Core with the current preflight request.
    func resolveContextManifestLocked(_ current: CurrentOriginal, _ manifest: ContextOriginalIdentity,
                                      processOriginal: (Data, Data) throws -> Data) throws -> Data {
        let raw = try contextBytesLocked(manifest, limit: maxContextManifestBytes)
        defer { wipe(raw) }
        return try processOriginal(current.request, raw)
    }

    /// Return the observed input event that Core admits from the current protected ContextSet manifest.
    /// The manifest is read in the same Store snapshot as the preflight and is never returned.
    public func resolveContextEventOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                            processOriginal: (Data, Data) throws -> Data) throws -> Data {
        try withCurrentOriginal(access: access, card: card, processCore: processCore, unavailable: { $0 }) { current in
            guard let root = try contextManifestLocked(current, anchorKind: "context_event") else {
                return try originalStatus("unverified_anchor").response
            }
            let manifest = try contextMediaLocked(current.sourceID, root, generation: current.generation)
            guard contextMediaExists(manifest) else { return try originalStatus("missing").response }
            let response = try resolveContextManifestLocked(current, manifest, processOriginal: processOriginal)
            let envelope = try json(response)
            guard envelope["ok"] as? Bool == true else { return response }
            guard let result = envelope["result"] as? Object, result["status"] as? String == "local",
                  (result["target"] as? Object)?["kind"] as? String == "context_event" else {
                return try originalStatus("unverified_anchor").response
            }
            return response
        }
    }

    /// Open the acquired WAV that Core selects from the current protected manifest and its half-open ContextSet
    /// interval. `audio_gate` checks the PCM sample count outside the Store snapshot; a second snapshot must
    /// still see the same Source revision, manifest and member before the bytes are returned.
    public func resolveContextWavOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                          processOriginal: (Data, Data) throws -> Data) throws -> MediaOriginalResolution {
        try resolveContextMemberOriginal(access: access, card: card, processCore: processCore, processOriginal: processOriginal,
                                         format: .wav) { raw, target in
            let audio = try json(processOriginal(inspectWav, raw))
            let start = try integer(target["startMs"], zero: true), end = try integer(target["endMs"], zero: true)
            guard audio["ok"] as? Bool == true, let result = audio["result"] as? Object,
                  let samples = try? integer(result["sampleCount"], zero: true), end > start,
                  samples == (end - start) * 16 else { return nil }
            return target
        }
    }

    /// Open the acquired PNG that Core selects for a frame anchor, with its capture-coordinate `selection` and the
    /// whole raster as `pixelRange`. The zlib raster pass and ImageIO sample run outside the Store snapshot.
    public func resolveContextPngOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                          processOriginal: (Data, Data) throws -> Data) throws -> MediaOriginalResolution {
        try resolveContextPngOriginal(access: access, card: card, processCore: processCore, processOriginal: processOriginal,
                                      verify: contextPngTarget)
    }

    func resolveContextPngOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                   processOriginal: (Data, Data) throws -> Data,
                                   verify: (Data, Object) throws -> Object?) throws -> MediaOriginalResolution {
        try resolveContextMemberOriginal(access: access, card: card, processCore: processCore, processOriginal: processOriginal,
                                         format: .png, verify: verify)
    }

    func resolveContextMemberOriginal(access: Data, card: Data, processCore: (Data) throws -> Data,
                                      processOriginal: (Data, Data) throws -> Data, format: ContextMemberFormat,
                                      verify: (Data, Object) throws -> Object?) throws -> MediaOriginalResolution {
        var pending: Data?
        let first: (MediaOriginalResolution, SelectedContextMember?)
        do {
            first = try withCurrentOriginal(access: access, card: card, processCore: processCore,
                                            unavailable: { (MediaOriginalResolution(response: $0, original: nil), nil) }) { current in
                let chosen = try selectContextMemberLocked(current, format: format, processOriginal: processOriginal)
                pending = chosen.1?.bytes
                return chosen
            }
        } catch {
            if let pending { wipe(pending) }
            throw error
        }
        guard let selected = first.1 else { return first.0 }

        var returned = false
        defer { if !returned { wipe(selected.bytes) } }
        // A peer can commit while the media is validated without the Store writer lock.
        let target = try verify(selected.bytes, selected.target)
        let opened = try withCurrentOriginal(access: access, card: card, processCore: processCore,
                                             unavailable: { MediaOriginalResolution(response: $0, original: nil) }) { current in
            guard let root = try contextManifestLocked(current, anchorKind: format.anchorKind) else {
                return try originalStatus("unverified_anchor")
            }
            let manifest = try contextMediaLocked(current.sourceID, root, generation: current.generation)
            let member = try contextMediaLocked(current.sourceID, selected.descriptor, generation: current.generation)
            guard manifest == selected.manifest, member == selected.member else { return try originalStatus("stale") }
            guard contextMediaExists(manifest), contextMediaExists(member) else { return try originalStatus("missing") }
            guard let target else { return try originalStatus("unverified_anchor") }
            let response = try bytes(["schemaVersion": 1, "ok": true, "result": ["status": "local", "target": target]])
            return MediaOriginalResolution(response: response, original: selected.bytes)
        }
        returned = opened.original != nil
        return opened
    }

    /// Core selects one member of the authenticated manifest; the Store opens only that member's own bytes.
    private func selectContextMemberLocked(_ current: CurrentOriginal, format: ContextMemberFormat,
                                           processOriginal: (Data, Data) throws -> Data) throws
        -> (MediaOriginalResolution, SelectedContextMember?) {
        guard let root = try contextManifestLocked(current, anchorKind: format.anchorKind) else {
            return (try originalStatus("unverified_anchor"), nil)
        }
        let manifest = try contextMediaLocked(current.sourceID, root, generation: current.generation)
        guard contextMediaExists(manifest) else { return (try originalStatus("missing"), nil) }
        let response = try resolveContextManifestLocked(current, manifest, processOriginal: processOriginal)
        let envelope = try json(response)
        guard envelope["ok"] as? Bool == true else { return (MediaOriginalResolution(response: response, original: nil), nil) }
        guard let result = envelope["result"] as? Object, result["status"] as? String == "context_member_required",
              result["mimeType"] as? String == format.mimeType, let target = result["pendingTarget"] as? Object,
              target["kind"] as? String == format.targetKind, let count = try? integer(result["bytes"]), count <= format.byteLimit,
              let handle = result["handle"] as? String, let digest = result["sha256"] as? String else {
            return (try originalStatus("unverified_anchor"), nil)
        }
        // Core returns the lowercase digest that Store Media records.
        let descriptor: Object = ["handle": handle, "bytes": count, "sha256": digest.lowercased()]
        let member = try contextMediaLocked(current.sourceID, descriptor, generation: current.generation)
        guard contextMediaExists(member) else { return (try originalStatus("missing"), nil) }
        let raw = try contextBytesLocked(member, limit: format.byteLimit)
        let selected = SelectedContextMember(manifest: manifest, member: member, descriptor: descriptor, target: target, bytes: raw)
        return (MediaOriginalResolution(response: current.preflight, original: nil), selected)
    }
}
