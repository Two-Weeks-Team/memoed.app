import Foundation

private struct ContextOriginalFile: Equatable, Sendable {
    let handle: String
    let digest: String
    let byteCount: Int
    let limit: StorePayloadLimit

    init(_ asset: Object, limit: StorePayloadLimit = .standard) throws {
        self.limit = limit
        handle = try text(asset["handle"])
        digest = try text(asset["sha256"])
        let count = try integer(asset["bytes"])
        guard count <= limit.bytes else { throw StoreError.invalidInput }
        byteCount = Int(count)
        try opaque(handle)
    }

    var descriptor: Object {
        ["handle":handle,"sha256":digest,"bytes":byteCount,"availability":"local"]
    }

    func check(_ data: Data) throws {
        guard data.count == byteCount, hash(data) == digest else { throw StoreError.authentication }
    }
}

private struct ContextSave: Sendable {
    let effectID: String
    let manifest: Data
    let root: ContextOriginalFile
    let members: [ContextOriginalFile]

    init(effect: Object, contextID: String, owner: String) throws {
        effectID = try text(effect["id"])
        try opaque(effectID)
        guard effect["kind"] as? String == "store_context", effectID.hasPrefix(contextID + ":"),
              let value = effect["manifest"] as? Object, value["contextId"] as? String == contextID,
              value["ownerId"] as? String == owner, let audio = value["audio"] as? [Object],
              let images = value["images"] as? [Object] else { throw StoreError.invalidInput }
        manifest = Data(try text(effect["manifestJson"]).utf8)
        let digest = hash(manifest)
        guard manifest.count <= 4 * 1024 * 1024, effect["manifestSha256"] as? String == digest,
              same(try json(manifest), value) else { throw StoreError.authentication }
        root = try ContextOriginalFile(["handle":"context-" + digest,"sha256":digest,"bytes":manifest.count])
        var files: [ContextOriginalFile] = []
        var seen = [root.handle:root]
        let capturedImages = try images.map { image in
            guard let asset = image["asset"] as? Object, let mime = asset["mimeType"] as? String,
                  ["image/png","image/jpeg","image/webp"].contains(mime) else { throw StoreError.invalidInput }
            return try ContextOriginalFile(asset,limit:.capturedImage)
        }
        guard capturedImages.reduce(0, { $0 + $1.byteCount }) <= StorePayloadLimit.capturedImage.bytes
        else { throw StoreError.invalidInput }
        for file in try audio.map({ try ContextOriginalFile($0) }) + capturedImages {
            if let existing = seen[file.handle] {
                guard existing == file else { throw StoreError.conflict }
            } else {
                seen[file.handle] = file
                files.append(file)
            }
        }
        members = files
    }
}

extension ProtectedStore {
    public func collectionJournal(contextID: String, generation: Int64) throws -> SourceJournal {
        try opaque(contextID)
        return SourceJournal(store:self,runID:contextID,sourceID:contextID,generation:generation,scope:.collection)
    }

    func contextOriginalLocked(_ contextID: String, generation: Int64) throws -> Object? {
        guard let row = try stored("context_manifest", contextID) else { return nil }
        guard row.source == contextID, row.revision == 1, row.generation == generation else { throw StoreError.authentication }
        return try json(unseal(row))
    }

    /// Metadata for an exact manifest saved by the claimed Collection effect.
    public func contextOriginal(contextID: String) throws -> Data? {
        try opaque(contextID)
        return try snapshot(checkingActiveKey:true) {
            try requireProjectionReady()
            guard try tombstoneLocked(contextID) == nil else { return nil }
            return try contextOriginalLocked(contextID,generation:generationLocked()).map(bytes)
        }
    }

    private func checkContextClaim(_ contextID: String, generation: Int64, effect: Object, save: ContextSave,
                                   processCore: (Data) throws -> Data) throws -> Bool {
        try requireProjectionReady()
        try checkGeneration(generation)
        guard try tombstoneLocked(contextID) == nil else { throw StoreError.removed }
        guard let journal = try stored("journal", contextID), journal.source == contextID, journal.generation == generation,
              let claim = try stored("claim", save.effectID), claim.source == contextID, claim.generation == generation,
              let state = try json(unseal(journal))["state"] as? Object,
              JournalScope.collection.owns(state,owner:ownerID,run:contextID,source:contextID),
              try integer(state["revision"]) == journal.revision, claim.revision <= journal.revision,
              same(state["pending"],effect) else { throw StoreError.conflict }
        let claimed = try json(unseal(claim))
        guard claimed["runId"] as? String == contextID, same(claimed["effect"],effect) else { throw StoreError.conflict }
        let validation = try processCore(bytes(["schemaVersion":1,"operation":"collection_withhold_view","state":state]))
        guard try json(validation)["ok"] as? Bool == true else { throw StoreError.invalidInput }
        if let previous = try contextOriginalLocked(contextID,generation:generation) {
            guard same(previous,save.root.descriptor) else { throw StoreError.conflict }
            return true
        }
        guard try sourceMetadataLocked(contextID) == nil else { throw StoreError.conflict }
        return false
    }

    /// Original files must come from the acquisition port of the claimed effect.
    public func storeCollectionContext(effect: Data, contextID: String, generation: Int64,
                                      processCore: @Sendable (Data) throws -> Data,
                                      original: @Sendable (String) async throws -> Data?) async throws -> Data {
        try Task.checkCancellation()
        try opaque(contextID)
        guard effect.count <= 4 * 1024 * 1024 else { throw StoreError.invalidInput }
        let effect = try json(effect), save = try ContextSave(effect:effect,contextID:contextID,owner:ownerID)
        let alreadySaved = try snapshot(checkingActiveKey:true) {
            try checkContextClaim(contextID,generation:generation,effect:effect,save:save,processCore:processCore)
        }
        var files: [(ContextOriginalFile, Data)] = []
        if !alreadySaved {
            for member in save.members {
                try Task.checkCancellation()
                guard let data = try await original(member.handle) else { throw StoreError.missingOriginal }
                try member.check(data)
                files.append((member,data))
            }
            files.append((save.root,save.manifest))
        }
        try Task.checkCancellation()
        let event: Object = ["type":"command_completed","effectId":save.effectID,"success":true,"receiptId":save.root.handle]
        return try write(reserving:2 * files.count + 2) {
            let exists = try checkContextClaim(contextID,generation:generation,effect:effect,save:save,processCore:processCore)
            if !exists {
                guard !alreadySaved else { throw StoreError.conflict }
                for (member,data) in files {
                    try Task.checkCancellation()
                    if let row = try stored("media",member.handle) {
                        guard row.source == contextID,
                              let existing = try originalLocked(member.handle,generation:generation,boundedBytes:member.byteCount),
                              existing == data else { throw StoreError.conflict }
                    } else {
                        try stage(contextID,member.handle,data,limit:member.limit)
                    }
                }
                try put("context_manifest",contextID,source:contextID,revision:1,payload:bytes(save.root.descriptor))
            }
            // File renames are recoverable orphans until this SQLite commit publishes their records and the outcome.
            try Task.checkCancellation()
            try putJournalOutcomeLocked(save.effectID,sourceID:contextID,generation:generation,effect:effect,event:event)
            return try bytes(event)
        }
    }
}
