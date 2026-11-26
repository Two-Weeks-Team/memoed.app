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

    public func openAudioOriginal(access: Data, card: Data) throws -> MediaOriginalResolution {
        try resolveAudioOriginal(access: access, card: card, processCore: MemoedNative.process)
    }

    public func questionSource(access: Data, card: Data) throws -> Data? {
        try questionSource(access: access, card: card, processCore: MemoedNative.process,
                           processOriginal: MemoedNative.processOriginal)
    }

    public func openVideoOriginal(access: Data, card: Data) async throws -> MediaOriginalResolution {
        try await resolveVideoOriginal(access: access, card: card, processCore: MemoedNative.process)
    }

    public func openContextEventOriginal(access: Data, card: Data) throws -> Data {
        try resolveContextEventOriginal(access: access, card: card, processCore: MemoedNative.process,
                                        processOriginal: MemoedNative.processOriginal)
    }

    public func openContextWavOriginal(access: Data, card: Data) throws -> MediaOriginalResolution {
        try resolveContextWavOriginal(access: access, card: card, processCore: MemoedNative.process,
                                      processOriginal: MemoedNative.processOriginal)
    }

    public func openContextPngOriginal(access: Data, card: Data) throws -> MediaOriginalResolution {
        try resolveContextPngOriginal(access: access, card: card, processCore: MemoedNative.process,
                                      processOriginal: MemoedNative.processOriginal)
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
    public let authorize: @Sendable () throws -> Void
    public init(store: ProtectedStore,sourceID: String,generation: Int64,missingSourceEpoch: UInt64,
                clock: @escaping @Sendable () -> UInt64,original: @escaping @Sendable (String) async throws -> Data?,
                authorize: @escaping @Sendable () throws -> Void = {}) {
        self.store=store;self.sourceID=sourceID;self.generation=generation;self.missingSourceEpoch=missingSourceEpoch;self.clock=clock;self.original=original;self.authorize=authorize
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
        return try store.execute(effect:effect,sourceID:sourceID,generation:generation,originalBytes:data,authorize:authorize)
    }
}

/// Connects only the Collection's protected save to SQLite. Capture commands
/// and fresh capture authority remain the responsibility of the acquisition port.
public struct MemoedCollectionStorePorts: MemoedPorts {
    private let store: ProtectedStore
    private let contextID: String
    private let generation: Int64
    private let acquisition: any MemoedPorts
    private let original: @Sendable (String) async throws -> Data?

    public init(store: ProtectedStore, contextID: String, generation: Int64, acquisition: any MemoedPorts,
                original: @escaping @Sendable (String) async throws -> Data?) {
        self.store = store; self.contextID = contextID; self.generation = generation
        self.acquisition = acquisition; self.original = original
    }

    public func authority() async throws -> Data { try await acquisition.authority() }

    public func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        let command = try JSONSerialization.jsonObject(with:effect) as? [String:Any]
        if command?["kind"] as? String == "store_context" {
            return try await store.storeCollectionContext(effect:effect,contextID:contextID,generation:generation,
                                                         processCore:MemoedNative.process,original:original)
        }
        return try await acquisition.execute(effect:effect,context:context)
    }
}
