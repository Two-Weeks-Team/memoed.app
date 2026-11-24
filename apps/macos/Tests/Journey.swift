import AppKit
import AVFoundation
import CryptoKit
import Foundation
import MemoedStore
import Synchronization

private struct TestFailure: Error { let message: String }

private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw TestFailure(message: message) }
}

private struct TestKeys: StoreKeyProvider {
    let value = SymmetricKey(size: .bits256)
    func key(version: Int, create: Bool) throws -> SymmetricKey { value }
}

@MainActor
private final class SyntheticDevices: CaptureDevices {
    var micAllowed = true
    var screenAllowed = true
    var startCount = 0
    var micRunning = false
    var frame: CaptureSample?
    var clock: CaptureClock
    var audio: [CaptureSample] = []
    var failFrame = false
    var frameRequest: CheckedContinuation<Void, Never>?
    var waitForFrame = false
    var pauseBeforeDispatch = false
    var dispatchCount = 0
    var lastRegion: CaptureRegion?

    init(clock: CaptureClock) { self.clock = clock }

    func startMicrophone() throws { startCount += 1; micRunning = true }
    func stopMicrophone() { micRunning = false }
    func audioSamples(before: UInt64, flush: Bool) -> [CaptureSample] {
        defer { audio.removeAll() }
        return audio.filter { $0.upperMs < before }
    }
    func capture(_ target: CaptureTarget, region: CaptureRegion?,
                 canStart: @escaping @MainActor @Sendable () -> Bool) async throws -> CaptureSample {
        lastRegion = region
        if waitForFrame, pauseBeforeDispatch { await withCheckedContinuation { frameRequest = $0 } }
        guard canStart() else { throw CaptureError.unavailable }
        dispatchCount += 1
        if waitForFrame, !pauseBeforeDispatch { await withCheckedContinuation { frameRequest = $0 } }
        if failFrame { throw CaptureError.unavailable }
        guard let frame else { throw CaptureError.unavailable }
        return frame
    }
}

@MainActor
private final class Fixture {
    private final class Time: Sendable { let value = Mutex<UInt64>(10_000) }
    let root: URL
    let keys = TestKeys()
    private let time = Time()
    let clock: CaptureClock
    let devices: SyntheticDevices
    let library: LocalLibrary
    let target = CaptureTarget(windowID: 741, pid: 742, label: "Synthetic window")

    init() throws {
        let time = self.time
        let clock = CaptureClock(domain: "test-clock", now: { time.value.withLock { $0 } })
        root = URL.temporaryDirectory.appendingPathComponent("memoed-test-" + UUID().uuidString)
        self.clock = clock
        devices = SyntheticDevices(clock: clock)
        library = try LocalLibrary(root: root, keys: keys, clock: clock)
    }

    func at(_ ms: UInt64) { time.value.withLock { $0 = ms } }
    func clean() { try? library.store.close(); try? FileManager.default.removeItem(at: root) }
    func session(screen: Bool = true, voice: Bool = true) throws -> CaptureSession {
        try CaptureSession(library: library, devices: devices, target: screen ? target : nil, wantsMic: voice)
    }
    func png(at ms: UInt64) throws -> CaptureSample {
        let image = NSImage(size: NSSize(width: 640, height: 160), flipped: false) { rect in
            NSColor.white.setFill()
            rect.fill()
            ("Weekend ferry" as NSString).draw(at: NSPoint(x: 24, y: 52), withAttributes: [
                .font: NSFont.systemFont(ofSize: 52), .foregroundColor: NSColor.black,
            ])
            return true
        }
        guard let tiff = image.tiffRepresentation,
              let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
            throw TestFailure(message: "could not generate fixture PNG")
        }
        return CaptureSample(bytes: png, mime: "image/png", rawTicks: ms, lowerMs: ms, upperMs: ms,
                             mapping: "fixture-ms", rawClockDomain: clock.domain, rawUnit: "ms")
    }
}

@main
struct Journey {
    @MainActor
    static func main() async {
        let cases: [(String, @MainActor () async throws -> Void)] = [
            ("arming cancellation", armingCancel), ("partial screen, recall and correction", partialScreenJourney),
            ("late frame after sleep", lateFrame), ("restart with admitted audio", restartWithAudio),
            ("permission denied", noSensorPermission), ("note first value", noteJourney),
            ("stop gates frame dispatch and accepts a timely callback", frameCutoffs),
            ("full window browses without a region text anchor", browseFullWindow),
            ("region enters the Core with point-to-raster coordinates", regionCapture),
            ("PCM cutoff and WAV", { try audioConversion() }),
        ]
        var passed = 0
        for (name, test) in cases {
            do { try await test(); print("PASS \(name)"); passed += 1 }
            catch { print("FAIL \(name): \(error)") }
        }
        print("M2-04 synthetic journeys: \(passed)/\(cases.count)")
        if passed != cases.count { exit(1) }
    }

    @MainActor
    private static func armingCancel() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let session = try f.session()
        try await session.start()
        f.at(10_999)
        try await session.tick()
        try check(session.view?.phase == "arming", "capture armed before one second")
        try await session.finish(.cancel)
        try check(session.view?.phase == "dismissed" && f.devices.startCount == 0, "arming cancellation acquired input")
        try check(try f.library.pending() == nil, "arming cancellation left recovery active")
    }

    @MainActor
    private static func partialScreenJourney() async throws {
        let f = try Fixture()
        defer { f.clean() }
        f.devices.micAllowed = false
        let session = try f.session()
        try await session.start()
        f.at(11_000)
        try await session.tick()
        let gesture = UUID()
        f.at(11_055)
        try await session.regionInput(action: "down", gesture: gesture, x: 0, y: 0,
                                      ticks: AVAudioTime.hostTime(forSeconds: 11.050))
        f.devices.frame = try f.png(at: 11_155)
        f.at(11_155)
        try await session.regionInput(action: "up", gesture: gesture, x: 640, y: 160,
                                      ticks: AVAudioTime.hostTime(forSeconds: 11.150))
        f.at(11_300)
        try await session.finish(.release)
        try check(session.view?.saved == true && session.view?.partial == true, "screen-only collection not partially saved")
        try check(session.view?.missingInputs.contains("microphone_unavailable") == true, "unavailable mic absent from view")
        let hit = try f.library.search("ferry").first.unwrap("OCR did not make captured screen findable")
        let original = try f.library.open(hit).first.unwrap("no original")
        try check(original.bytes == f.devices.frame?.bytes, "opened image differs from admitted bytes")
        try f.library.prepare(hit, title: "Weekend")
        try await f.library.correct(hit, body: "Ferry is for Sunday")
        try check(try f.library.plans().first?.needsReviewCount == 1, "old preparation stayed current")
        let revised = try f.library.search("Sunday").first.unwrap("correction not searchable")
        try check(revised.id == hit.id && revised.text == "Ferry is for Sunday", "correction did not preserve identity")
        try check(try f.library.open(revised).first?.bytes == original.bytes, "correction rewrote captured original")
        try await f.library.delete(revised)
        try check(try f.library.search("Sunday").isEmpty, "deleted capture remained searchable")
    }

    @MainActor
    private static func browseFullWindow() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let session = try f.session(voice: false)
        try await session.start()
        f.at(11_000)
        try await session.tick()
        f.devices.frame = try f.png(at: 11_100)
        f.at(11_100)
        try await session.requestFrame()
        f.at(11_300)
        try await session.finish(.release)
        try check(try f.library.search("ferry").isEmpty, "no region anchor exists for the full frame")
        let entry = try f.library.entries().first.unwrap("full capture absent from library")
        try check(try f.library.open(entry).first?.bytes == f.devices.frame?.bytes, "full window cannot be browsed")
    }

    @MainActor
    private static func frameCutoffs() async throws {
        for beforeDispatch in [true, false] {
            let f = try Fixture()
            defer { f.clean() }
            let session = try f.session(voice: false)
            try await session.start()
            f.at(11_000)
            try await session.tick()
            f.devices.waitForFrame = true
            f.devices.pauseBeforeDispatch = beforeDispatch
            f.devices.frame = try f.png(at: 11_080)
            f.at(11_050)
            let frame = Task { try await session.requestFrame() }
            while f.devices.frameRequest == nil { await Task.yield() }
            f.at(11_100)
            try await session.finish(.release)
            f.at(11_200)
            f.devices.frameRequest?.resume()
            try await frame.value
            let expected = beforeDispatch ? 0 : 1
            try check(session.view?.saved == true && session.view?.imageCount == expected &&
                      f.devices.dispatchCount == expected, "cutoff used receipt time or allowed dispatch after stop")
        }
    }

    @MainActor
    private static func lateFrame() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let session = try f.session(voice: false)
        try await session.start()
        f.at(11_000)
        try await session.tick()
        f.devices.waitForFrame = true
        f.devices.frame = try f.png(at: 11_200)
        f.at(11_050)
        let frame = Task { try await session.requestFrame() }
        while f.devices.frameRequest == nil { await Task.yield() }
        f.at(11_100)
        try await session.finish(.sleep)
        f.at(11_200)
        f.devices.frameRequest?.resume()
        try await frame.value
        try check(session.view?.saved == true && session.view?.imageCount == 0, "sleep admitted a late frame")
        try check(try f.library.entries().isEmpty, "empty collection produced an openable source")
    }

    @MainActor
    private static func restartWithAudio() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let session = try f.session(screen: false)
        try await session.start()
        f.at(11_000)
        try await session.tick()
        f.devices.audio = [CaptureSample(bytes: WAV.make([Int16](repeating: 37, count: 1_600)),
                                         mime: "audio/wav", rawTicks: 11_100,
                                         lowerMs: 11_100, upperMs: 11_200, mapping: "fixture-ms",
                                         rawClockDomain: f.clock.domain, rawUnit: "ms")]
        f.at(11_210)
        try await session.tick()
        try f.library.store.close()
        let newClock = CaptureClock(domain: "new-epoch", now: { 500 })
        let reopened = try LocalLibrary(root: f.root, keys: f.keys, clock: newClock)
        defer { try? reopened.store.close() }
        let replacement = SyntheticDevices(clock: newClock)
        let restored = try await CaptureSession.recover(library: reopened, devices: replacement)
        try check(restored?.view?.saved == true && restored?.view?.audioChunks == 1, "reopen lost admitted audio")
        try check(replacement.startCount == 0 && !replacement.micRunning, "reopen started a sensor")
        let entry = try reopened.entries().first.unwrap("recovered capture absent from library")
        try check(try reopened.open(entry).first?.bytes == WAV.make([Int16](repeating: 37, count: 1_600)),
                  "reopened WAV bytes changed")
    }

    @MainActor
    private static func noSensorPermission() async throws {
        let f = try Fixture()
        defer { f.clean() }
        f.devices.micAllowed = false
        f.devices.screenAllowed = false
        do {
            _ = try f.session()
            throw TestFailure(message: "started with neither screen nor microphone")
        } catch CaptureError.permissionDenied { }
        try check(try f.library.pending() == nil, "denial created a recovery record")
    }

    @MainActor
    private static func noteJourney() async throws {
        let f = try Fixture()
        defer { f.clean() }
        _ = try await f.library.saveNote("Meet by the lighthouse")
        let entry = try f.library.search("lighthouse").first.unwrap("note missing from search")
        try check(try f.library.open(entry).first?.bytes == Data("Meet by the lighthouse".utf8), "text original lost")
        try f.library.prepare(entry, title: "Weekend")
        try await f.library.correct(entry, body: "Meet at the station")
        try check(try f.library.search("station").first?.id == entry.id, "search used stale text")
        try check(try f.library.plans().first?.needsReviewCount == 1, "corrected preparation not marked for review")
        do {
            _ = try f.library.open(entry)
            throw TestFailure(message: "old version opened after correction")
        } catch StoreError.conflict { }
    }

    private static func audioConversion() throws {
        var input = MicrophoneBuffer()
        input.append(samples: [Float](repeating: 0.25, count: 4_800), rate: 48_000,
                     sampleTime: 0, ticks: 70, startMs: 200.5)
        let chunks = input.drain(before: 290, flush: true)
        let wav = try chunks.first.unwrap("buffer flush did not emit supported WAV")
        try check(chunks.count == 1 && wav.lowerMs == 201 && wav.upperMs == 289, "PCM trim did not stay inside cutoff")
        try check(wav.bytes.count == 2_860 && wav.bytes.prefix(4) == Data("RIFF".utf8), "wrong 16 kHz mono WAV length")
        try check(wav.bytes[44] == 0 && wav.bytes[45] == 32, "PCM sample amplitude changed")
    }

    @MainActor
    private static func regionCapture() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let session = try f.session(voice: false)
        try await session.start()
        f.at(11_000)
        try await session.tick()
        let id = UUID()
        f.at(11_055)
        try await session.regionInput(action: "down", gesture: id, x: 20, y: 30,
                                      ticks: AVAudioTime.hostTime(forSeconds: 11.050))
        f.at(11_155)
        f.devices.frame = try f.png(at: 11_155)
        try await session.regionInput(action: "up", gesture: id, x: 100, y: 70,
                                      ticks: AVAudioTime.hostTime(forSeconds: 11.150))
        let region = try f.devices.lastRegion.unwrap("no Core capture effect for the selected region")
        try check(region.x == 20 && region.y == 30 && region.width == 80 && region.height == 40 &&
                  region.coordinateSpace == "window-raster-px", "selection mapped to wrong raster region")
        f.at(11_200)
        try await session.finish(.release)
        try check(session.view?.saved == true && session.view?.imageCount == 1, "region not saved")
    }
}

private extension Optional {
    func unwrap(_ message: String) throws -> Wrapped {
        guard let self else { throw TestFailure(message: message) }
        return self
    }
}
