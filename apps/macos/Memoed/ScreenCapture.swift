import AVFoundation
import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import ScreenCaptureKit
import Synchronization
import UniformTypeIdentifiers

@MainActor
final class MacCaptureDevices: CaptureDevices {
    private let mic = Microphone()
    private var lastFullFrame: (target: CaptureTarget, width: Int, height: Int)?

    var micAllowed: Bool { AVCaptureDevice.authorizationStatus(for: .audio) == .authorized }
    var screenAllowed: Bool { CGPreflightScreenCaptureAccess() }

    func requestMic() async -> Bool {
        if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
            return await AVCaptureDevice.requestAccess(for: .audio)
        }
        return micAllowed
    }

    func requestScreen() -> Bool { screenAllowed || CGRequestScreenCaptureAccess() }

    func targets() async throws -> [CaptureTarget] {
        try await windows().compactMap { window in
            guard let app = window.owningApplication,
                  let title = window.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
                return nil
            }
            return CaptureTarget(windowID: window.windowID, pid: app.processID,
                                 label: "\(app.applicationName) — \(title)")
        }.sorted { $0.label.localizedStandardCompare($1.label) == .orderedAscending }
    }

    func startMicrophone() throws { try mic.start() }
    func stopMicrophone() { mic.stop() }
    func audioSamples(before: UInt64, flush: Bool) -> [CaptureSample] { mic.samples(before: before, flush: flush) }

    func capture(_ target: CaptureTarget, region: CaptureRegion?,
                 canStart: @escaping @MainActor @Sendable () -> Bool) async throws -> CaptureSample {
        guard let window = try await windows().first(where: {
            guard $0.windowID == target.windowID, let app = $0.owningApplication, app.processID == target.pid,
                  let title = $0.title?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
            return "\(app.applicationName) — \(title)" == target.label
        }) else { throw CaptureError.unavailable }
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let config = SCStreamConfiguration()
        let scale = Double(filter.pointPixelScale)
        let width = Double(filter.contentRect.width) * scale
        let height = Double(filter.contentRect.height) * scale
        guard width.isFinite, height.isFinite, width >= 1, height >= 1 else { throw CaptureError.unavailable }
        let reduction = min(1, 1_920 / width, 1_080 / height)
        config.width = max(1, Int((width * reduction).rounded(.down)))
        config.height = max(1, Int((height * reduction).rounded(.down)))
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.captureResolution = .best
        config.showsCursor = false
        config.includeChildWindows = false
        config.ignoreShadowsSingleWindow = true
        config.capturesAudio = false
        config.captureMicrophone = false

        if region != nil {
            guard let lastFullFrame, lastFullFrame.target == target,
                  lastFullFrame.width == config.width, lastFullFrame.height == config.height else {
                throw CaptureError.unavailable
            }
        }
        guard screenAllowed else { throw CaptureError.permissionDenied }
        guard canStart() else { throw CaptureError.unavailable }
        let sample = try await Self.snapshot(filter: filter, config: config, region: region)
        if region == nil { lastFullFrame = (target, config.width, config.height) }
        return sample
    }

    private func windows() async throws -> [SCWindow] {
        guard screenAllowed else { throw CaptureError.permissionDenied }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let ownPID = ProcessInfo.processInfo.processIdentifier
        return content.windows.filter {
            $0.isOnScreen && $0.windowLayer == 0 && ($0.owningApplication.map { $0.processID != ownPID } ?? false)
        }
    }

    private static func snapshot(filter: SCContentFilter, config: SCStreamConfiguration,
                                 region: CaptureRegion?) async throws -> CaptureSample {
        let width = config.width, height = config.height
        return try await withCheckedThrowingContinuation { continuation in
            let reply = ScreenshotReply(continuation)
            let handler: @Sendable (CMSampleBuffer?, (any Error)?) -> Void = { buffer, _ in
                reply.complete {
                    guard let buffer else { throw CaptureError.unavailable }
                    return try encodeFrame(buffer, width: width, height: height, region: region)
                }
            }
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 1.5) {
                reply.complete { throw CaptureError.unavailable }
            }
            SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config,
                                                    completionHandler: handler)
        }
    }

    private nonisolated static func encodeFrame(_ buffer: CMSampleBuffer, width: Int, height: Int,
                                                region: CaptureRegion?) throws -> CaptureSample {
        let attachments = CMSampleBufferGetSampleAttachmentsArray(buffer, createIfNecessary: false)
            as? [[SCStreamFrameInfo: Any]]
        guard CMSampleBufferIsValid(buffer),
              let metadata = attachments?.first, metadata[.status] as? Int == SCFrameStatus.complete.rawValue,
              let ticks = metadata[.displayTime] as? UInt64, ticks > 0,
              let pixels = CMSampleBufferGetImageBuffer(buffer),
              CVPixelBufferGetWidth(pixels) == width, CVPixelBufferGetHeight(pixels) == height,
              hasVisiblePixels(pixels) else { throw CaptureError.unavailable }

        let source = CIImage(cvPixelBuffer: pixels)
        guard var image = CIContext().createCGImage(source, from: source.extent) else {
            throw CaptureError.unavailable
        }
        if let region {
            guard region.coordinateSpace == "window-raster-px", region.x >= 0, region.y >= 0,
                  region.width > 0, region.height > 0, region.x < width, region.y < height,
                  region.width <= width - region.x, region.height <= height - region.y,
                  let crop = image.cropping(to: CGRect(x: region.x, y: region.y, width: region.width,
                                                       height: region.height)) else { throw CaptureError.unavailable }
            image = crop
        }
        let png = NSMutableData()
        guard let out = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil) else {
            throw CaptureError.unavailable
        }
        CGImageDestinationAddImage(out, image, nil)
        guard CGImageDestinationFinalize(out) else { throw CaptureError.unavailable }
        let ms = AVAudioTime.seconds(forHostTime: ticks) * 1_000
        return CaptureSample(bytes: png as Data, mime: "image/png", rawTicks: ticks,
                             lowerMs: UInt64(ms.rounded(.down)), upperMs: UInt64(ms.rounded(.up)),
                             mapping: "sck-display-time-v1")
    }

    private nonisolated static func hasVisiblePixels(_ pixels: CVPixelBuffer) -> Bool {
        guard CVPixelBufferGetPixelFormatType(pixels) == kCVPixelFormatType_32BGRA,
              CVPixelBufferLockBaseAddress(pixels, .readOnly) == kCVReturnSuccess else { return false }
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pixels)?.assumingMemoryBound(to: UInt8.self) else { return false }
        let row = CVPixelBufferGetBytesPerRow(pixels)
        for y in 0..<CVPixelBufferGetHeight(pixels) {
            for x in 0..<CVPixelBufferGetWidth(pixels) {
                let offset = y * row + x * 4
                if base[offset + 3] != 0, base[offset] | base[offset + 1] | base[offset + 2] != 0 { return true }
            }
        }
        return false
    }
}

private final class ScreenshotReply: Sendable {
    private let pending: Mutex<CheckedContinuation<CaptureSample, any Error>?>

    init(_ continuation: CheckedContinuation<CaptureSample, any Error>) {
        pending = Mutex(continuation)
    }

    func complete(_ make: () throws -> CaptureSample) {
        let continuation = pending.withLock { value in
            let taken = value
            value = nil
            return taken
        }
        guard let continuation else { return }
        continuation.resume(with: Result(catching: make))
    }
}
