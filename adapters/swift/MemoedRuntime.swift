import Foundation

/// Store implementations atomically CAS state and enqueue its effect. A claim
/// survives crashes; an uncertain claimed operation requires reconciliation.
public protocol MemoedJournal: Sendable {
    func commit(expectedRevision: UInt64, result: Data) async throws -> Bool
    func claim(effectID: String, expectedRevision: UInt64) async throws -> Bool
    func recordOutcome(effect: Data, event: Data) async throws
    func load(runID: String) async throws -> Data?
    func loadOutcome(effectID: String, kind: String) async throws -> Data?
}
public struct MemoedExecutionContext: Sendable {
    public let checkInput: @Sendable (Data) async throws -> Data
    public let confirmWorkflowEffect: @Sendable () async throws -> Void
}
public protocol MemoedPorts: Sendable {
    func authority() async throws -> Data
    /// Official SDK/OS/Store effects only. Task decisions remain in Rust.
    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data
}
public enum MemoedRuntimeError: Error {
    case invalidJSON, invalidCoreResponse, alreadyStarted, notStarted, busy
    case stateConflict, missingRun, pumpLimit, monotonicClockRequired
}

/// Identical JSON protocol on iOS/macOS. Inject memoed_process_v1 as `core`;
/// no model parsing, routing, workflow selection or retry is implemented here.
public enum MemoedEngine: Sendable { case workflow, collection, source, sourceTransfer }

public actor MemoedRuntime {
    public typealias Core = @Sendable (Data) throws -> Data
    private let effectClockDomain: String?
    private let engine: MemoedEngine
    private let core: Core
    private let ports: any MemoedPorts
    private let journal: any MemoedJournal
    private let hasRequiredClock: Bool
    private let clock: @Sendable () -> UInt64
    private let onView: @Sendable (Data) -> Void
    private var current: Data?
    private var mutating = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var operations: [String: Task<Data, Error>] = [:]

    public init(core: @escaping Core, ports: any MemoedPorts,
                journal: any MemoedJournal,
                engine: MemoedEngine = .workflow,
                clockDomain: String? = nil,
                clock: (@Sendable () -> UInt64)? = nil,
                onView: @escaping @Sendable (Data) -> Void = { _ in }) {
        self.effectClockDomain = clockDomain
        self.engine = engine
        self.core = core; self.ports = ports; self.journal = journal
        self.hasRequiredClock = engine == .workflow || (clock != nil && clockDomain?.isEmpty == false)
        self.clock = clock ?? { UInt64(Date().timeIntervalSince1970 * 1000) }
        self.onView = onView
    }
    private func object(_ data: Data) throws -> [String: Any] {
        guard let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw MemoedRuntimeError.invalidJSON
        }
        return value
    }
    private func bytes(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    }
    private func invoke(_ request: Data) throws -> Data {
        guard engine != .workflow else { return try core(request) }
        var value=try object(request)
        let prefix = engine == .collection ? "collection_" : engine == .source ? "source_" : "source_transfer_"
        let operation=(value["operation"] as! String).replacingOccurrences(of:"runtime_",with:prefix)
        value["operation"]=operation;value.removeValue(forKey:"configuration")
        if !operation.hasSuffix("_withhold_view") && (engine == .collection || !operation.hasSuffix("_begin")) {value["clockDomain"]=effectClockDomain}
        return try core(bytes(value))
    }
    private func revision() throws -> UInt64 {
        guard let current, let state = try object(current)["state"] as? [String: Any],
              let revision = state["revision"] as? UInt64 else { throw MemoedRuntimeError.notStarted }
        return revision
    }
    private func lock() async {
        if mutating {
            await withCheckedContinuation { waiters.append($0) }
        } else { mutating = true }
    }
    private func unlock() {
        if waiters.isEmpty { mutating = false }
        else { waiters.removeFirst().resume() }
    }
    private func accept(_ response: Data, expected: UInt64, allowUnchanged: Bool = false) async throws -> Data {
        let root = try object(response)
        guard root["ok"] as? Bool == true, let result = root["result"] as? [String: Any] else {
            throw MemoedRuntimeError.invalidCoreResponse
        }
        let next = try bytes(result)
        if !(allowUnchanged && (result["state"] as? [String: Any])?["revision"] as? UInt64 == expected) {
            guard try await journal.commit(expectedRevision: expected, result: next) else {
                throw MemoedRuntimeError.stateConflict
            }
        }
        current = next
        let view = try bytes(result["view"] as Any)
        onView(view)
        return view
    }
    public func start(spec: Data, configuration: Data = Data("{}".utf8)) async throws -> Data {
        await lock(); defer { unlock() }
        guard hasRequiredClock else {throw MemoedRuntimeError.monotonicClockRequired}
        guard current == nil else { throw MemoedRuntimeError.alreadyStarted }
        return try await accept(invoke(bytes(["schemaVersion": 1, "operation": "runtime_begin",
                                           "spec": object(spec), "configuration": object(configuration)])), expected: 0)
    }
    @discardableResult public func restore(runID: String) async throws -> Data {
        await lock(); defer { unlock() }
        guard hasRequiredClock else {throw MemoedRuntimeError.monotonicClockRequired}
        guard current == nil else { throw MemoedRuntimeError.alreadyStarted }
        guard let saved = try await journal.load(runID: runID) else { throw MemoedRuntimeError.missingRun }
        guard let state = try object(saved)["state"] as? [String: Any],
              let spec = state["spec"] as? [String: Any], spec["runId"] as? String == runID else {
            throw MemoedRuntimeError.invalidCoreResponse
        }
        let expected = state["revision"] as? UInt64
        guard let expected else { throw MemoedRuntimeError.invalidCoreResponse }
        let authority = try await freshAuthority()
        return try await accept(invoke(bytes(["schemaVersion": 1, "operation": "runtime_restore",
                                         "state": state, "expectedRevision": expected,
                                         "nowMs": clock(), "authority": object(authority)])), expected: expected, allowUnchanged: true)
    }
    public func refresh() async throws -> Data {
        let view = try await refreshState()
        return try await run() ?? view
    }
    private func refreshState() async throws -> Data {
        await lock(); defer { unlock() }
        guard let current else { throw MemoedRuntimeError.notStarted }
        var hiddenResult = try object(current)
        let hiddenResponse = try object(invoke(bytes(["schemaVersion":1,"operation":"runtime_withhold_view","state":hiddenResult["state"] as Any])))
        guard hiddenResponse["ok"] as? Bool == true, let hidden = hiddenResponse["result"] as? [String:Any] else { throw MemoedRuntimeError.invalidCoreResponse }
        hiddenResult["view"]=hidden;self.current=try bytes(hiddenResult);onView(try bytes(hidden))
        let previous = try object(current)["state"] as! [String: Any], identity = previous["spec"] as! [String: Any]
        guard let runID = identity["runId"] as? String, let saved = try await journal.load(runID: runID),
              let state = try object(saved)["state"] as? [String: Any], let spec = state["spec"] as? [String: Any],
              spec["runId"] as? String == runID, spec["ownerId"] as? String == identity["ownerId"] as? String,
              let expected = state["revision"] as? UInt64, expected >= (previous["revision"] as! UInt64) else { throw MemoedRuntimeError.stateConflict }
        let authority = try await freshAuthority()
        let active = engine == .collection || (state["pending"] as? [String: Any])?["id"].flatMap { $0 as? String }.flatMap { operations[$0] } != nil
        var request: [String: Any] = ["schemaVersion": 1, "operation": active ? "runtime_advance" : "runtime_restore",
                                      "state": state, "expectedRevision": expected,
                                      "nowMs": clock(), "authority": try object(authority)]
        if active { request["event"] = ["type": "tick"] }
        return try await accept(invoke(bytes(request)), expected: expected, allowUnchanged: true)
    }
    public func checkInput(measurement: Data) async throws -> Data {
        await lock(); defer { unlock() }
        guard let current, let state = try object(current)["state"] as? [String: Any],
              state["pending"] is [String: Any] else { throw MemoedRuntimeError.notStarted }
        let authority = try await freshAuthority()
        let root = try object(invoke(bytes(["schemaVersion": 1, "operation": "runtime_input_admission", "state": state,
                                          "expectedRevision": revision(), "nowMs": clock(), "authority": object(authority), "measurements": JSONSerialization.jsonObject(with: measurement)])))
        guard root["ok"] as? Bool == true, let admission = root["result"] else { throw MemoedRuntimeError.invalidCoreResponse }
        return try bytes(admission)
    }
    public func snapshot() -> Data? { current }
    public func view() throws -> Data? {
        try current.map { try bytes(object($0)["view"] as Any) }
    }
    public func send(event: Data) async throws -> Data {
        await lock(); defer { unlock() }
        return try await advance(event)
    }
    private func advance(_ event: Data) async throws -> Data {
        let expected = try revision()
        let authority = try await freshAuthority()
        guard let current else { throw MemoedRuntimeError.notStarted }
        let request: [String: Any] = ["schemaVersion": 1, "operation": "runtime_advance",
                                     "state": try object(current)["state"] as Any,
                                     "expectedRevision": expected, "nowMs": clock(),
                                     "authority": try object(authority), "event": try object(event)]
        return try await accept(invoke(bytes(request)), expected: expected, allowUnchanged: true)
    }
    private func freshAuthority() async throws -> Data {
        do { return try await ports.authority() }
        catch {
            if engine == .source {return try bytes(["ownerId":"","sourceId":"","rowRevision":0,"contentRevision":0,"sourceEpoch":0,"deleted":true,"observedAtMs":clock()] as [String:Any])}
            if engine == .sourceTransfer {return try bytes(["ownerId":"","scopeDigest":"","consentEpoch":0,"sourceVersions":[],"sync":false,"share":false,"cloudAi":false,"revoked":true,"observedAtMs":clock(),"serverSequence":0] as [String:Any])}
            if engine == .collection {return try bytes(["ownerId":"","scopeDigest":"","permissionEpoch":0,"targets":[],"audioAllowed":false,"imagesAllowed":false,"eventsAllowed":false,"observedAtMs":clock(),"revoked":true] as [String:Any])}
            return try bytes(["ownerId": "", "scopeDigest": "", "epoch": 0, "sourceRevision": 0,
                                   "cloudAi": false, "sync": false, "share": false, "deleted": true,
                                   "observedAtMs": clock(), "leaseGeneration": 0, "serverSequence": 0,
                                   "sourceVersions": []] as [String: Any])
        }
    }
    private func beginEffect() async throws -> (String, Data, Task<Data, Error>)? {
        await lock(); defer { unlock() }
        guard let current else { return nil }
        if let state = try object(current)["state"] as? [String: Any],
           let pending = state["pending"] as? [String: Any],
           let id = pending["id"] as? String, operations[id] != nil { return nil }
        let expected = try revision()
        let response = try await prepareEffect(current: current, expected: expected)
        let checked = try object(response)
        guard checked["ok"] as? Bool == true, let result = checked["result"] as? [String: Any],
              let state = result["state"] as? [String: Any] else { throw MemoedRuntimeError.invalidCoreResponse }
        if state["revision"] as? UInt64 != expected { _ = try await accept(response, expected: expected) }
        guard let effect = result["effect"] as? [String: Any],
              let id = effect["id"] as? String else { return nil }
        guard let claimRevision = state["revision"] as? UInt64,
              operations[id] == nil, try await journal.claim(effectID: id, expectedRevision: claimRevision) else { return nil }
        if effect["kind"] as? String == "cancel_operation", let target = effect["targetEffectId"] as? String {
            operations[target]?.cancel()
        }
        let data = try bytes(effect), ports = self.ports
        let context = MemoedExecutionContext(
            checkInput: { [self] measurements in try await self.checkInput(measurement: measurements) },
            confirmWorkflowEffect: { [self] in try await self.confirmWorkflowEffect(id) }
        )
        let task = Task { try await ports.execute(effect: data, context: context) }
        operations[id] = task
        return (id, data, task)
    }

    private func prepareEffect(current: Data, expected: UInt64) async throws -> Data {
        let authority = try await freshAuthority()
        return try invoke(bytes(["schemaVersion": 1, "operation": "runtime_prepare_effect",
                                 "state": object(current)["state"] as Any,
                                 "expectedRevision": expected, "nowMs": clock(),
                                 "authority": object(authority)]))
    }

    private func confirmWorkflowEffect(_ id: String) async throws {
        await lock(); defer { unlock() }
        guard engine == .workflow, let current, operations[id] != nil else { throw MemoedRuntimeError.stateConflict }
        let response = try await prepareEffect(current: current, expected: revision())
        let checked = try object(response)
        guard checked["ok"] as? Bool == true, let result = checked["result"] as? [String: Any],
              let effect = result["effect"] as? [String: Any], effect["id"] as? String == id else {
            throw MemoedRuntimeError.stateConflict
        }
    }
    @discardableResult public func step() async throws -> Bool {
        if try await recoverOutcome() { return true }
        guard let (id, effect, task) = try await beginEffect() else { return false }
        let event: Data
        do { event = try await task.value }
        catch { event = try bytes(["type": "effect_failed", "effectId": id, "error": "unknown"]) }
        let recordingError: (any Error)?
        do {
            try await journal.recordOutcome(effect: effect, event: event)
            recordingError = nil
        } catch { recordingError = error }
        // Persist late outcomes without publishing them into a newer/cancelled state.
        await lock(); defer { unlock() }
        operations.removeValue(forKey: id)
        // A completed effect may already have committed a durable outcome with
        // its Store write. Let the next run reconcile it even after this error.
        if let recordingError { throw recordingError }
        let pending = try current.flatMap { try object($0)["state"] as? [String: Any] }?["pending"] as? [String: Any]
        let eventType = try object(event)["type"] as? String
        let state = try current.flatMap { try object($0)["state"] as? [String: Any] }
        if engine != .workflow || pending?["id"] as? String == id || eventType == "reservation_committed" || (eventType == "host_completed" && state?["interruptedHostEffectId"] as? String == id) {
            _ = try await advance(event)
        }
        return true
    }
    private func recoverOutcome() async throws -> Bool {
        await lock(); defer { unlock() }
        if let current, let references = try object(current)["recoveryEffects"] as? [[String:Any]] {
            for reference in references {
                guard let id=reference["effectId"] as? String, let kind=reference["kind"] as? String,
                      let accepted=reference["acceptedEventTypes"] as? [String],operations[id]==nil,
                      let event=try await journal.loadOutcome(effectID:id,kind:kind),
                      let type=try object(event)["type"] as? String,accepted.contains(type) else {continue}
                _ = try await advance(event);return true
            }
        }
        guard let current, let state = try object(current)["state"] as? [String: Any],
              let effect = state["pending"] as? [String: Any], let id = effect["id"] as? String,
              let kind = effect["kind"] as? String, operations[id] == nil,
              let event = try await journal.loadOutcome(effectID: id, kind: kind) else { return false }
        _ = try await advance(event)
        return true
    }

    public func reconcileRecordedOutcomes() async throws {
        for _ in 0..<64 {
            if try await !recoverOutcome() { return }
        }
        throw MemoedRuntimeError.pumpLimit
    }

    public func run() async throws -> Data? {
        for _ in 0..<64 { if try await !step() { return try view() } }
        throw MemoedRuntimeError.pumpLimit
    }
    @discardableResult public func cancel() async throws -> Data? {
        _ = try await send(event: bytes(["type": "cancel"]))
        return try await run()
    }
}
