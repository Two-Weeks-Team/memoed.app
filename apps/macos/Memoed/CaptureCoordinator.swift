import AppKit
import Observation

@Observable @MainActor
final class CaptureCoordinator {
    var selected: CaptureTarget?
    var targets: [CaptureTarget] = []
    var wantsMic = false
    private(set) var status = ""
    private(set) var starting = false
    private(set) var view: CollectionView?
    private(set) var preview: NSImage?
    private(set) var available = false
    var onUpdate: (() -> Void)?
    var onSaved: (() -> Void)?

    private let devices = MacCaptureDevices()
    private var library: LocalLibrary?
    private var session: CaptureSession?
    private var timer: Task<Void, Never>?
    private var didNotifySave = false
    private var interruptionEpoch: UInt64 = 0
    private(set) var canRecover = false

    var recording: Bool { view?.collecting == true }
    var canEnd: Bool { view?.phase == "arming" || recording }
    var hasScreenTarget: Bool { session?.target != nil }
    private var microphoneRunning: Bool { session?.microphoneRunning == true }
    var busy: Bool {
        starting || canRecover || (view.map { $0.phase != "dismissed" && session?.published != true } ?? false)
    }
    var canStart: Bool { available && !busy && (wantsMic || selected != nil) }

    func connect(_ library: LocalLibrary) async {
        self.library = library
        starting = true
        do {
            session = try await CaptureSession.recover(library: library, devices: devices)
            available = true
            starting = false
            update()
            schedule()
        } catch { starting = false; fail() }
    }

    func chooseWindow() async {
        guard !busy else { return }
        selected = nil
        targets = []
        if !devices.requestScreen() {
            status = String(localized: "Screen access is off. You can still record with the microphone.")
            return
        }
        do {
            targets = try await devices.targets()
            status = targets.isEmpty ? String(localized: "No eligible windows are open.") :
                String(localized: "Select one window to include.")
        } catch {
            status = String(localized: "The window list is unavailable.")
        }
    }

    func toggle() async {
        if canEnd {
            await finish(.release)
            return
        }
        guard canStart, let library else { return }
        starting = true
        let startEpoch = interruptionEpoch
        let target = selected, mic = wantsMic
        let micReady = mic ? await devices.requestMic() : false
        guard startEpoch == interruptionEpoch else {
            starting = false
            status = String(localized: "Recording cancelled")
            onUpdate?()
            return
        }
        if mic, !micReady {
            status = String(localized: "Microphone access is off.")
        }
        do {
            preview = nil
            didNotifySave = false
            let next = try CaptureSession(library: library, devices: devices, target: target, wantsMic: mic)
            session = next
            try await next.start()
            starting = false
            if startEpoch != interruptionEpoch {
                await perform { try await next.finish(.sleep) }
                return
            }
            update()
            schedule()
        } catch CaptureError.permissionDenied {
            starting = false
            status = String(localized: "Choose an available window or allow microphone access.")
            onUpdate?()
        } catch { starting = false; fail() }
    }

    func finish(_ end: CaptureSession.End) async {
        guard canEnd, let session else { return }
        await perform { try await session.finish(end) }
    }

    func interrupt() {
        interruptionEpoch &+= 1
        guard let session else { return }
        let active = session.view?.phase == "arming" || session.view?.collecting == true
        guard starting || active else { return }
        // Close the host gate in the notification callback. A frame may
        // return before the Core abort reaches its actor.
        session.emergencyStop()
        guard active else { return }
        Task { [weak self] in await self?.perform { try await session.finish(.sleep) } }
    }

    func frame() async {
        guard let session else { return }
        await perform { try await session.requestFrame() }
    }

    func region(action: String, gesture: UUID, x: Int, y: Int, ticks: UInt64) async {
        guard let session else { return }
        await perform { try await session.regionInput(action: action, gesture: gesture, x: x, y: y, ticks: ticks) }
    }

    func retry() async {
        guard let library else { return }
        guard let session, session.view != nil else {
            canRecover = false
            await connect(library)
            return
        }
        await perform {
            if canRecover, canEnd { try await session.finish(.cancel) }
            else if session.view?.canRetryStop == true { try await session.retryStop() }
            else { try await session.retrySave() }
            canRecover = false
        }
        schedule()
    }

    private func schedule() {
        timer?.cancel()
        guard busy, let session, !["save_failed", "cleanup_failed"].contains(view?.phase ?? "") else { return }
        timer = Task { [weak self, weak session] in
            while let session, let self, !Task.isCancelled, self.busy {
                try? await Task.sleep(for: .milliseconds(Int64(session.nextTickDelay)))
                guard !Task.isCancelled else { return }
                let wasRecording = self.recording
                await self.perform { try await session.tick() }
                if !wasRecording, self.recording, session.target != nil {
                    Task { [weak self] in await self?.frame() }
                }
                if ["save_failed", "cleanup_failed"].contains(self.view?.phase ?? "") { return }
            }
        }
    }

    private func perform(_ operation: () async throws -> Void) async {
        do { try await operation(); update() }
        catch { fail() }
    }

    private func fail() {
        session?.emergencyStop()
        timer?.cancel()
        update()
        canRecover = library != nil
        status = String(localized: "Recording stopped. Try recovering the local save.")
        onUpdate?()
    }

    private func update() {
        view = session?.view
        if let bytes = session?.preview { preview = NSImage(data: bytes) }
        if let view {
            switch view.phase {
            case "arming": status = String(localized: "Starting in one second")
            case "active":
                if view.nearLimit { status = String(localized: "Recording limit approaching") }
                else if microphoneRunning { status = String(localized: "Recording with microphone") }
                else { status = String(localized: "Recording") }
            case "dismissed": status = String(localized: "Recording cancelled")
            case "save_failed": status = String(localized: "The record could not be saved.")
            case "cleanup_failed": status = String(localized: "The capture session could not close.")
            case "saved":
                if session?.published != true {
                    status = String(localized: "Saving acquired inputs…")
                } else if view.imageCount + view.audioChunks == 0 {
                    status = String(localized: "No screen or audio was acquired.")
                } else {
                    status = view.partial ? String(localized: "Saved with missing inputs.") : String(localized: "Saved on this Mac.")
                }
                if session?.published == true, !didNotifySave {
                    didNotifySave = true
                    onSaved?()
                }
            default: status = String(localized: "Saving acquired inputs…")
            }
        }
        onUpdate?()
    }
}
