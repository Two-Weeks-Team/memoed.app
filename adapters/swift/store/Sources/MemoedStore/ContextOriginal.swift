import Foundation

/// The protected manifest saved by `storeCollectionContext` is at most 4 MiB.
private let maxContextManifestBytes = 4 * 1024 * 1024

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
}
