import Foundation
import MemoedStore

extension SourceJournal: MemoedJournal {}

extension ProtectedStore {
    /// Query the current protected Source projections through the native Core.
    public func searchSources(spec: Data) throws -> Data {
        try projectionIndex().search(spec: spec, includeOriginalAccess: true, processCore: MemoedNative.process)
    }

    public func openTextOriginal(access: Data, card: Data) throws -> Data {
        try resolveTextOriginal(access: access, card: card, processCore: MemoedNative.process,
                                processOriginal: MemoedNative.processOriginal)
    }

    public func openPhotoOriginal(access: Data, card: Data) throws -> PhotoOriginalResolution {
        try resolvePhotoOriginal(access: access, card: card, processCore: MemoedNative.process)
    }

    public func openVideoOriginal(access: Data, card: Data) async throws -> MediaOriginalResolution {
        try await resolveVideoOriginal(access: access, card: card, processCore: MemoedNative.process)
    }
}

/// Local Source I/O port. Core decides admission, retries and recovery; this
/// adapter supplies only the Store snapshot and the exact selected bytes.
public struct MemoedSourceStorePorts: MemoedPorts {
    public let store: ProtectedStore
    public let sourceID: String
    public let generation: Int64
    public let missingSourceEpoch: UInt64
    public let clock: @Sendable () -> UInt64
    public let original: @Sendable (String) async throws -> Data?
    public init(store: ProtectedStore,sourceID: String,generation: Int64,missingSourceEpoch: UInt64,
                clock: @escaping @Sendable () -> UInt64,original: @escaping @Sendable (String) async throws -> Data?) {
        self.store=store;self.sourceID=sourceID;self.generation=generation;self.missingSourceEpoch=missingSourceEpoch;self.clock=clock;self.original=original
    }
    public func authority() async throws -> Data {
        try store.authority(sourceID:sourceID,missingEpoch:missingSourceEpoch,nowMs:clock())
    }
    public func execute(effect: Data,context: MemoedExecutionContext) async throws -> Data {
        try Task.checkCancellation()
        let value = try JSONSerialization.jsonObject(with:effect) as! [String:Any]
        let data: Data?
        if value["kind"] as? String == "stage_original", let o = value["original"] as? [String:Any], let handle = o["handle"] as? String { data = try await original(handle) }
        else { data = nil }
        try Task.checkCancellation()
        return try store.execute(effect:effect,sourceID:sourceID,generation:generation,originalBytes:data)
    }
}
