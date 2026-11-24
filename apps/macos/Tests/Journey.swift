import AppKit
import AVFoundation
import CoreText
import CryptoKit
import Foundation
import ImageIO
import MemoedStore
import Synchronization
import UniformTypeIdentifiers

private struct TestFailure: Error { let message: String }

private func check(_ condition: Bool, _ message: String) throws {
    if !condition { throw TestFailure(message: message) }
}

private func fixturePNG() throws -> Data {
    guard let bitmap = CGContext(data: nil, width: 640, height: 160, bitsPerComponent: 8,
                                 bytesPerRow: 640 * 4, space: CGColorSpaceCreateDeviceRGB(),
                                 bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else {
        throw TestFailure(message: "could not create 1× fixture raster")
    }
    bitmap.setFillColor(.white)
    bitmap.fill(CGRect(x: 0, y: 0, width: 640, height: 160))
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: "Weekend ferry", attributes: [
        NSAttributedString.Key(kCTFontAttributeName as String): CTFontCreateWithName("Helvetica-Bold" as CFString, 64, nil),
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor.black,
    ]))
    bitmap.textPosition = CGPoint(x: 24, y: 54)
    CTLineDraw(line, bitmap)
    let bytes = NSMutableData()
    guard let image = bitmap.makeImage(),
          let output = CGImageDestinationCreateWithData(bytes, UTType.png.identifier as CFString, 1, nil) else {
        throw TestFailure(message: "could not create fixture PNG encoder")
    }
    CGImageDestinationAddImage(output, image, nil)
    guard CGImageDestinationFinalize(output) else { throw TestFailure(message: "could not encode fixture PNG") }
    return bytes as Data
}

private final class RecognitionFailures: Sendable {
    let values = Mutex<[ScreenTextFailure]>([])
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

    func waitForFrameRequest() async throws -> CheckedContinuation<Void, Never> {
        let deadline = ContinuousClock.now + .seconds(2)
        while ContinuousClock.now < deadline {
            if let frameRequest { return frameRequest }
            try await Task.sleep(for: .milliseconds(1))
        }
        throw TestFailure(message: "synthetic frame request did not enter its callback")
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

    init(recognizer: ScreenTextRecognizer = .init(methodVersion: "fixture-ocr-v1", read: { _ in "Weekend ferry" }),
         onRecognitionFailure: @escaping @Sendable (ScreenTextFailure) -> Void = { _ in }) throws {
        let time = self.time
        let clock = CaptureClock(domain: "test-clock", now: { time.value.withLock { $0 } })
        root = URL.temporaryDirectory.appendingPathComponent("memoed-test-" + UUID().uuidString)
        self.clock = clock
        devices = SyntheticDevices(clock: clock)
        library = try LocalLibrary(root: root, keys: keys, clock: clock, recognizer: recognizer,
                                   onRecognitionFailure: onRecognitionFailure)
    }

    func at(_ ms: UInt64) { time.value.withLock { $0 = ms } }
    func clean() { try? library.store.close(); try? FileManager.default.removeItem(at: root) }
    func session(screen: Bool = true, voice: Bool = true) throws -> CaptureSession {
        try CaptureSession(library: library, devices: devices, target: screen ? target : nil, wantsMic: voice)
    }
    func png(at ms: UInt64) throws -> CaptureSample {
        return CaptureSample(bytes: try fixturePNG(), mime: "image/png", rawTicks: ms, lowerMs: ms, upperMs: ms,
                             mapping: "fixture-ms", rawClockDomain: clock.domain, rawUnit: "ms")
    }
}

@main
struct Journey {
    @MainActor
    static func main() async {
        if CommandLine.arguments.dropFirst().first == "--vision-probe" { exit(await visionProbe()) }
        let cases: [(String, @MainActor () async throws -> Void)] = [
            ("arming cancellation", armingCancel), ("partial screen, recall and correction", partialScreenJourney),
            ("late frame after sleep", lateFrame), ("restart with admitted audio", restartWithAudio),
            ("permission denied", noSensorPermission), ("note first value", noteJourney),
            ("stop gates frame dispatch and accepts a timely callback", frameCutoffs),
            ("full window browses without a region text anchor", browseFullWindow),
            ("region enters the Core with point-to-raster coordinates", regionCapture),
            ("PCM cutoff and WAV", { try audioConversion() }),
            ("open correction keeps its original target after latest is revealed", correctionTarget),
            ("open preparation keeps its original target after a pin is revealed", preparationTarget),
            ("delete confirmation keeps its original target after a pin is revealed", deletionTarget),
            ("stale modal revision cannot change either original target", staleModalRevision),
            ("notification cutoff gates display sleep and screen lock at delivery", notificationCutoffs),
            ("OCR error reports a safe reason and retains the protected original", recognitionFailureKeepsOriginal),
        ]
        let filter = CommandLine.arguments.dropFirst().first
        let selected = cases.filter { name, _ in filter.map { name.contains($0) } ?? true }
        guard !selected.isEmpty else { print("No matching synthetic journeys"); exit(2) }
        var passed = 0
        for (name, test) in selected {
            do { try await test(); print("PASS \(name)"); passed += 1 }
            catch { print("FAIL \(name): \(error)") }
        }
        print("M2-04 synthetic journeys: \(passed)/\(selected.count)")
        if passed != selected.count { exit(1) }
    }

    private static func visionProbe() async -> Int32 {
        do {
            let supported = try VisionScreenText.supportedLanguages()
            let en = supported.contains("en-US"), ko = supported.contains("ko-KR")
            print("Vision revision 3 accurate language support: en-US=\(en), ko-KR=\(ko)")
            guard en else {
                print("Vision English fixture execution: NOT_RUN (en-US unavailable)")
                return 0
            }
        } catch {
            print("Vision capability query: \(error); execution: NOT_RUN")
            return 0
        }
        do {
            let text = try await VisionScreenText.read(fixturePNG())
            guard text?.lowercased().contains("weekend ferry") == true else {
                print("Vision English fixture execution: FAIL, synthetic text=\(text ?? "<none>")")
                return 1
            }
            print("Vision English fixture execution: PASS (640×160 PNG)")
            return 0
        } catch {
            print("Vision English fixture execution: FAIL (\(error))")
            return 1
        }
    }

    @MainActor
    private static func recognitionFailureKeepsOriginal() async throws {
        let failures = RecognitionFailures()
        let recognizer = ScreenTextRecognizer(methodVersion: "fixture-error-v1") { _ in
            throw TestFailure(message: "synthetic payload must not be logged")
        }
        let f = try Fixture(recognizer: recognizer) { failure in failures.values.withLock { $0.append(failure) } }
        defer { f.clean() }
        let session = try f.session(voice: false)
        try await session.start()
        f.at(11_000)
        try await session.tick()
        let gesture = UUID(), sample = try f.png(at: 11_155)
        f.at(11_055)
        try await session.regionInput(action: "down", gesture: gesture, x: 0, y: 0,
                                      ticks: AVAudioTime.hostTime(forSeconds: 11.050))
        f.devices.frame = sample
        f.at(11_155)
        try await session.regionInput(action: "up", gesture: gesture, x: 640, y: 160,
                                      ticks: AVAudioTime.hostTime(forSeconds: 11.150))
        f.at(11_300)
        try await session.finish(.release)
        try check(session.published, "OCR failure blocked capture publication")
        let id = try f.library.entries().first.unwrap("capture missing after OCR failure").id
        try f.library.store.close()
        let reopened = try LocalLibrary(root: f.root, keys: f.keys, clock: f.clock)
        defer { try? reopened.store.close() }
        let entry = try reopened.entry(id: id).unwrap("capture missing after reopening")
        try check(entry.text == nil, "OCR failure produced searchable text")
        try check(try reopened.open(entry).first?.bytes == sample.bytes, "original changed after OCR error")
        try check(failures.values.withLock { $0 } == [.recognitionFailed], "OCR failure lacked a sanitized diagnostic")
    }

    @MainActor
    private static func twoNotes(_ library: LocalLibrary) async throws -> (MacModel, MemoryEntry, MemoryEntry) {
        let model = MacModel(library: library)
        try check(await model.saveNote("Memory A"), "A did not save")
        let a = try model.selected.unwrap("A did not open")
        try check(await model.saveNote("Memory B"), "B did not save")
        let b = try model.selected.unwrap("B did not open")
        model.reveal(a)
        return (model, a, b)
    }

    @MainActor
    private static func correctionTarget() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let (model, a, b) = try await twoNotes(f.library)
        let correction = MacModel.Editor.correction(a)
        model.openLatest()
        try check(model.selected?.id == b.id, "latest tray action did not reveal B")
        try check(await model.commitEdit(correction, draft: "Corrected A"), "correction did not save")
        try check(try f.library.entry(id: b.id)?.version == b.version, "correction retargeted to B")
        try check(try f.library.entry(id: a.id)?.text == "Corrected A", "A did not receive its correction")
    }

    @MainActor
    private static func preparationTarget() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let (model, a, b) = try await twoNotes(f.library)
        let editor = MacModel.Editor.plan(a)
        model.openFromTray(b.id)
        try check(model.selected?.id == b.id, "pin action did not reveal B")
        try check(await model.commitEdit(editor, draft: "Plan for A"), "preparation did not save")
        try check(try f.library.plans().first?.sourceIDs == [a.id], "preparation retargeted to B")
    }

    @MainActor
    private static func deletionTarget() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let (model, a, b) = try await twoNotes(f.library)
        let confirmedEntry = a
        model.openFromTray(b.id)
        try check(model.selected?.id == b.id, "pin action did not reveal B")
        await model.confirmDelete(confirmedEntry)
        try check(try f.library.entry(id: b.id)?.version == b.version, "deletion retargeted to B")
        try check(try f.library.entry(id: a.id) == nil, "A was not deleted")
    }

    @MainActor
    private static func staleModalRevision() async throws {
        let f = try Fixture()
        defer { f.clean() }
        let (model, a, b) = try await twoNotes(f.library)
        let editor = MacModel.Editor.correction(a)
        let preparation = MacModel.Editor.plan(a)
        try await f.library.correct(a, body: "A changed while the modal was open")
        let updated = try f.library.entry(id: a.id).unwrap("updated A missing")
        model.openFromTray(b.id)
        try check(!(await model.commitEdit(editor, draft: "stale correction")), "stale correction succeeded")
        try check(!(await model.commitEdit(preparation, draft: "stale preparation")), "stale preparation succeeded")
        await model.confirmDelete(a)
        try check(try f.library.entry(id: a.id)?.version == updated.version, "stale action changed A")
        try check(try f.library.entry(id: b.id)?.version == b.version, "stale action changed B")
        try check(try f.library.plans().isEmpty, "stale preparation was stored")
    }

    @MainActor
    private static func notificationCutoffs() async throws {
        for (notification, isLock) in [(NSWorkspace.screensDidSleepNotification, false), (InputMonitor.screenLocked, true)] {
            for (frameTime, allowed) in [(UInt64(11_080), 1), (UInt64(11_150), 0)] {
                let f = try Fixture()
                defer { f.clean() }
                let session = try f.session()
                try await session.start()
                f.at(11_000)
                try await session.tick()
                try check(f.devices.micRunning, "synthetic microphone did not start")
                let workspace = NotificationCenter(), lockCenter = NotificationCenter()
                let monitor = InputMonitor(workspace: workspace, lockCenter: lockCenter) { session.emergencyStop() }
                defer { withExtendedLifetime(monitor) {} }
                f.devices.waitForFrame = true
                f.devices.frame = try f.png(at: frameTime)
                f.at(11_050)
                let frame = Task { try await session.requestFrame() }
                let callback = try await f.devices.waitForFrameRequest()
                f.at(11_100)
                (isLock ? lockCenter : workspace).post(name: notification, object: nil)
                let stoppedAtDelivery = !f.devices.micRunning
                // Deliver the result before the asynchronous Core abort to
                // exercise the synchronous host gate rather than Core alone.
                f.at(11_200)
                callback.resume()
                try await frame.value
                try await session.finish(.sleep)
                try check(stoppedAtDelivery, "\(notification.rawValue) did not stop the microphone at delivery")
                try check(session.view?.saved == true && session.view?.imageCount == allowed,
                          "\(notification.rawValue) admitted a frame acquired after cutoff or dropped a timely one")
            }
        }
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
            let callback = try await f.devices.waitForFrameRequest()
            f.at(11_100)
            try await session.finish(.release)
            f.at(11_200)
            callback.resume()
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
        let callback = try await f.devices.waitForFrameRequest()
        f.at(11_100)
        try await session.finish(.sleep)
        f.at(11_200)
        callback.resume()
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
