import AVFoundation
import Darwin
import Foundation
import MemoedStore

enum CaptureError: Error {
    case permissionDenied, unavailable, invalidData, storeFailed
}

struct CaptureClock: Sendable {
    let domain: String
    let now: @Sendable () -> UInt64

    // A fresh process ID forces closed recovery after a restart. Live samples
    // and the Core clock both map from mach_absolute_time during this process.
    static let live = CaptureClock(domain: UUID().uuidString, now: {
        UInt64(AVAudioTime.seconds(forHostTime: mach_absolute_time()) * 1_000)
    })
}

struct CaptureTarget: Identifiable, Hashable, Sendable {
    let windowID: UInt32
    let pid: Int32
    let label: String

    var id: String { "window:\(pid):\(windowID)" }
}

struct CaptureRegion: Decodable, Sendable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    let coordinateSpace: String
}

struct CaptureSample: Sendable {
    let bytes: Data
    let mime: String
    let rawTicks: UInt64
    let lowerMs: UInt64
    let upperMs: UInt64
    let mapping: String
    var rawClockDomain = "mac-mach-absolute"
    var rawUnit = "ticks"

    func descriptor(id: String, handle: String, clock: CaptureClock) -> WireObject {
        ["assetId": id, "handle": handle, "sha256": digest(bytes), "bytes": bytes.count, "mimeType": mime,
         "timing": ["rawClockDomain": rawClockDomain,
                    "rawTicks": String(rawTicks), "rawUnit": rawUnit,
                    "mappingId": mapping, "mappedClockDomain": clock.domain,
                    "verified": true, "lowerMs": lowerMs, "upperMs": upperMs]]
    }
}

@MainActor
protocol CaptureDevices: AnyObject, Sendable {
    var micAllowed: Bool { get }
    var screenAllowed: Bool { get }
    func startMicrophone() throws
    func stopMicrophone()
    func audioSamples(before: UInt64, flush: Bool) -> [CaptureSample]
    func capture(_ target: CaptureTarget, region: CaptureRegion?,
                 canStart: @escaping @MainActor @Sendable () -> Bool) async throws -> CaptureSample
}

struct CollectionView: Decodable {
    let phase: String
    let collecting: Bool
    let partial: Bool
    let saved: Bool
    let reason: String?
    let imageCount: Int
    let audioChunks: Int
    let wakeAtMs: UInt64?
    let missingInputs: [String]
    let omissions: [Omission]
    let canRetrySave: Bool
    let canRetryStop: Bool
    let elapsedMs: UInt64
    let nearLimit: Bool

    struct Omission: Decodable { let reason: String }
}

@MainActor
private final class AcquisitionPorts: MemoedPorts {
    let item: LocalLibrary.Pending
    let library: LocalLibrary
    let devices: any CaptureDevices
    let target: CaptureTarget?
    let audio: Bool
    let scope: String
    var startEffect: String?
    private(set) var microphoneRunning = false
    var cutoff: UInt64?
    var deadline: UInt64?
    var preview: Data?
    private var stopTimer: Task<Void, Never>?

    init(item: LocalLibrary.Pending, library: LocalLibrary, devices: any CaptureDevices,
         target: CaptureTarget?, audio: Bool) {
        self.item = item
        self.library = library
        self.devices = devices
        self.target = target
        self.audio = audio
        scope = digest(Data("\(item.id.uuidString):\(target?.id ?? "none"):\(audio)".utf8))
    }

    func authority() async throws -> Data {
        let targets = devices.screenAllowed ? target.map { [$0.id] } ?? [] : []
        let screen = !targets.isEmpty
        return try encode(["ownerId": LocalLibrary.owner, "scopeDigest": scope, "permissionEpoch": 1,
                           "targets": targets, "audioAllowed": audio && devices.micAllowed,
                           "imagesAllowed": screen, "eventsAllowed": screen, "revoked": false,
                           "observedAtMs": library.clock.now()])
    }

    func closeGate(at now: UInt64) {
        cutoff = min(cutoff ?? now, now)
        stopTimer?.cancel()
        stopTimer = nil
        devices.stopMicrophone()
        microphoneRunning = false
    }

    func execute(effect: Data, context: MemoedExecutionContext) async throws -> Data {
        let command = try wire(effect)
        guard let kind = command["kind"] as? String, let id = command["id"] as? String,
              command["contextId"] as? String == item.id.uuidString else { throw CaptureError.invalidData }
        switch kind {
        case "start_acquisition":
            guard cutoff == nil, let end = command["gateDeadlineMs"] as? UInt64,
                  library.clock.now() < end else { throw CaptureError.unavailable }
            startEffect = id
            deadline = end
            if audio {
                guard devices.micAllowed else { throw CaptureError.permissionDenied }
                do {
                    try devices.startMicrophone()
                    microphoneRunning = true
                }
                catch {
                    // The Core records audio_without_samples if the input
                    // fails to start. A selected screen can still be collected.
                    guard target != nil else { throw error }
                }
                let remaining = end - min(end, library.clock.now())
                stopTimer = Task { [weak self] in
                    try? await Task.sleep(for: .milliseconds(Int64(remaining)))
                    guard !Task.isCancelled else { return }
                    self?.closeGate(at: end)
                }
            }
        case "stop_acquisition":
            closeGate(at: library.clock.now())
        case "capture_frame":
            guard let target, command["targetId"] as? String == target.id,
                  let deadline, let requested = command["requestedAtMs"] as? UInt64,
                  cutoff == nil, library.clock.now() < deadline else {
                return try failure(id, "unavailable")
            }
            guard devices.screenAllowed else { return try failure(id, "permission_denied") }
            let region = try (command["region"] as? WireObject).map {
                try JSONDecoder().decode(CaptureRegion.self, from: encode($0))
            }
            do {
                let sample = try await devices.capture(target, region: region) {
                    self.cutoff == nil && self.library.clock.now() < deadline && self.devices.screenAllowed
                }
                guard sample.mime == "image/png", sample.lowerMs >= requested,
                      sample.upperMs <= library.clock.now(), sample.upperMs < min(cutoff ?? deadline, deadline)
                else { return try failure(id, "unavailable") }
                guard devices.screenAllowed else { return try failure(id, "permission_denied") }
                let reference = try stage(sample)
                if region == nil { preview = sample.bytes }
                return try encode(["type": "frame_received", "effectId": id, "asset": reference])
            } catch CaptureError.permissionDenied { return try failure(id, "permission_denied") }
            catch { return try failure(id, "unavailable") }
        default: throw CaptureError.invalidData
        }
        return try encode(["type": "command_completed", "effectId": id, "success": true, "receiptId": id])
    }

    func stage(_ sample: CaptureSample) throws -> WireObject {
        let asset = UUID().uuidString
        let handle = item.id.uuidString + ":" + asset
        guard try item.generation == library.store.generation() else { throw StoreError.staleGeneration }
        try library.store.putOriginal(sourceID: item.id.uuidString, handle: handle, bytes: sample.bytes)
        return sample.descriptor(id: asset, handle: handle, clock: library.clock)
    }

    private func failure(_ id: String, _ error: String) throws -> Data {
        try encode(["type": "effect_failed", "effectId": id, "error": error])
    }
}

@MainActor
final class CaptureSession {
    enum End {
        case release, cancel, sleep

        var event: WireObject {
            switch self {
            case .release: ["type": "release"]
            case .cancel: ["type": "cancel"]
            case .sleep: ["type": "abort", "reason": "locked"]
            }
        }
    }

    private let library: LocalLibrary
    private let item: LocalLibrary.Pending
    private let ports: AcquisitionPorts
    private let journal: SourceJournal
    private let runtime: MemoedRuntime
    private var ending = false
    private var settled = false
    private var frameInFlight = false
    private var lastPreview: Data?
    private(set) var view: CollectionView?
    private(set) var published = false

    var target: CaptureTarget? { ports.target }
    var preview: Data? { lastPreview }
    var microphoneRunning: Bool { ports.microphoneRunning }
    var nextTickDelay: UInt64 {
        let now = library.clock.now()
        guard let wake = view?.wakeAtMs else { return 200 }
        return min(200, wake - min(now, wake))
    }

    convenience init(library: LocalLibrary, devices: any CaptureDevices, target: CaptureTarget?, wantsMic: Bool) throws {
        let selected = devices.screenAllowed ? target : nil
        let audio = wantsMic && devices.micAllowed
        guard selected != nil || audio else { throw CaptureError.permissionDenied }
        let item = try LocalLibrary.Pending(id: UUID(), generation: library.store.generation(),
                                            recordedAtMs: LocalLibrary.wallTime())
        try self.init(library: library, devices: devices, item: item, target: selected, audio: audio)
    }

    private init(library: LocalLibrary, devices: any CaptureDevices, item: LocalLibrary.Pending,
                 target: CaptureTarget?, audio: Bool) throws {
        self.library = library
        self.item = item
        let ports = AcquisitionPorts(item: item, library: library, devices: devices, target: target, audio: audio)
        self.ports = ports
        let store = library.store
        let journal = try store.collectionJournal(contextID: item.id.uuidString, generation: item.generation)
        self.journal = journal
        let storage = MemoedCollectionStorePorts(store: store, contextID: item.id.uuidString,
                                                generation: item.generation, acquisition: ports,
                                                original: { try store.stagedOriginal(handle: $0) })
        runtime = MemoedRuntime(core: MemoedNative.process, ports: storage, journal: journal, engine: .collection,
                                clockDomain: library.clock.domain, clock: library.clock.now)
    }

    static func recover(library: LocalLibrary, devices: any CaptureDevices) async throws -> CaptureSession? {
        guard let item = try library.pending() else { return nil }
        guard try item.generation == library.store.generation() else {
            try library.clear(item)
            return nil
        }
        let session = try CaptureSession(library: library, devices: devices, item: item, target: nil, audio: false)
        guard try await session.journal.load(runID: item.id.uuidString) != nil else {
            try library.clear(item)
            return nil
        }
        _ = try await session.runtime.restore(runID: item.id.uuidString)
        try await session.pump()
        return session
    }

    func start() async throws {
        try library.remember(item)
        let clock = library.clock
        let now = clock.now()
        let targetIDs = target.map { [$0.id] } ?? []
        do {
            let data = try await runtime.start(spec: encode([
                "runId": item.id.uuidString, "ownerId": LocalLibrary.owner, "clockDomain": clock.domain,
                "pressedAtMs": now, "stopAtMs": now + 121_000, "scopeDigest": ports.scope, "permissionEpoch": 1,
                "targets": targetIDs, "audioAllowed": ports.audio, "imagesAllowed": !targetIDs.isEmpty,
                "eventsAllowed": !targetIDs.isEmpty,
            ]))
            try update(data)
        } catch {
            // A failed start may have committed the journal before reporting
            // the error. Clear the pointer only after confirming its absence.
            if (try? await journal.load(runID: item.id.uuidString) == nil) == true {
                try? library.clear(item)
            }
            throw error
        }
    }

    func tick() async throws {
        guard !settled, !ending else { return }
        let now = library.clock.now()
        if let deadline = ports.deadline, now >= deadline {
            ports.closeGate(at: deadline)
            try await flushAudio(before: deadline, flush: true)
        } else {
            try await flushAudio(before: min(now, ports.cutoff ?? now), flush: false)
        }
        _ = try await runtime.send(event: encode(["type": "tick"]))
        try await pump()
    }

    func finish(_ end: End) async throws {
        guard !settled, !ending else { return }
        ending = true
        defer { ending = false }
        let now = library.clock.now()
        ports.closeGate(at: now)
        let cutoff = min(now, ports.cutoff ?? now)
        _ = try await runtime.send(event: encode(end.event))
        try await flushAudio(before: min(cutoff, ports.deadline ?? cutoff), flush: true)
        try await pump()
    }

    func emergencyStop() { ports.closeGate(at: library.clock.now()) }

    func retrySave() async throws {
        if view?.canRetrySave == true {
            _ = try await runtime.send(event: encode(["type": "retry_save"]))
        }
        try await pump()
    }

    func retryStop() async throws {
        _ = try await runtime.send(event: encode(["type": "retry_stop"]))
        try await pump()
    }

    func requestFrame() async throws {
        guard let target, view?.collecting == true, !frameInFlight, !ending, ports.cutoff == nil else { return }
        frameInFlight = true
        defer { frameInFlight = false }
        _ = try await runtime.send(event: encode(["type": "request_frame", "targetId": target.id]))
        try await pump()
    }

    func regionInput(action: String, gesture: UUID, x: Int, y: Int, ticks: UInt64) async throws {
        guard let target, view?.collecting == true, !ending, ports.cutoff == nil else { return }
        if action == "down" {
            guard !frameInFlight else { throw CaptureError.unavailable }
            frameInFlight = true
            do { _ = try await runtime.send(event: encode(["type": "set_region_mode", "enabled": true])) }
            catch { frameInFlight = false; throw error }
        }
        let ms = AVAudioTime.seconds(forHostTime: ticks) * 1_000
        let upper = UInt64(ms.rounded(.up))
        if upper > library.clock.now() {
            try await Task.sleep(for: .milliseconds(1))
        }
        guard ports.cutoff == nil else { return }
        let timing: WireObject = ["rawClockDomain": "mac-mach-absolute", "rawTicks": String(ticks), "rawUnit": "ticks",
                                  "mappingId": "mac-mach-ms-v1", "mappedClockDomain": library.clock.domain,
                                  "verified": true, "lowerMs": UInt64(ms.rounded(.down)),
                                  "upperMs": upper]
        defer { if action == "up" { frameInFlight = false } }
        let data = try await runtime.send(event: encode(["type": "input_observed", "input": [
            "eventId": UUID().uuidString, "gestureId": gesture.uuidString, "action": action,
            "routing": "region_selection", "targetId": target.id, "x": x, "y": y,
            "coordinateSpace": "window-raster-px", "timing": timing,
        ]]))
        if action == "up" {
            if try JSONDecoder().decode(CollectionView.self, from: data).collecting {
                _ = try await runtime.send(event: encode(["type": "set_region_mode", "enabled": false]))
            }
            try await pump()
        }
    }

    private func flushAudio(before cutoff: UInt64, flush: Bool) async throws {
        guard let start = ports.startEffect, ports.devices.micAllowed else { return }
        for sample in ports.devices.audioSamples(before: cutoff, flush: flush) {
            guard sample.mime == "audio/wav", sample.upperMs < cutoff else { continue }
            let asset = try ports.stage(sample)
            _ = try await runtime.send(event: encode(["type": "audio_received", "startEffectId": start, "asset": asset]))
        }
    }

    private func pump() async throws {
        if let data = try await runtime.run() { try update(data) }
        guard !settled, let view, view.saved || view.phase == "dismissed" else { return }
        // Claim the app-level publication while OCR runs. The durable pointer
        // still covers reclamation if the process exits during publication.
        settled = true
        do {
            if view.saved { try await library.publishCapture(item) }
            try library.clear(item)
            published = view.saved
        } catch {
            settled = false
            throw error
        }
    }

    private func update(_ data: Data) throws {
        let next = try JSONDecoder().decode(CollectionView.self, from: data)
        if next.imageCount > view?.imageCount ?? 0 {
            lastPreview = ports.preview
        }
        view = next
    }
}
