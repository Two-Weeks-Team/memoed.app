import AVFoundation
import CoreTransferable
import Darwin
import Foundation
import ImageIO
import UIKit
import UniformTypeIdentifiers

@MainActor
@Observable
final class CaptureCoordinator {
    enum CaptureError: Error { case denied, unavailable, unsupportedMedia, tooLarge }
    nonisolated static let voiceQuestionDuration: TimeInterval = 30
    nonisolated static let maxVideoCaptureDuration: TimeInterval = 60
    nonisolated static let maxOriginalBytes = 16 * 1_024 * 1_024

    private nonisolated static let maxPhotoEdge = 8_192
    private nonisolated static let maxPhotoPixels = 50_000_000
    private nonisolated static let temporaryCapturePrefix = "memoed-capture-"
    private nonisolated static let playbackPrefix = "memoed-playback-"

    private struct Recording {
        let id: UUID
        let recorder: AVAudioRecorder
        let url: URL
    }

    private let maximumDuration: TimeInterval
    private var stagingFolder: URL?
    private(set) var stagingGeneration: Int64?
    private var recording: Recording?
    private var cutoff: Task<Void, Never>?
    private(set) var requestingPermission = false
    private(set) var startedAt: Date?
    private(set) var pending: URL?
    var isRecording: Bool { recording != nil }

    init(maximumDuration: TimeInterval = 120) {
        self.maximumDuration = maximumDuration
    }

    func configure(directory: URL, generation: Int64) {
        stagingFolder = directory
        stagingGeneration = generation
    }

    func start(onLimit: @escaping @MainActor () -> Void) async throws {
        guard let stagingFolder, recording == nil, pending == nil, !requestingPermission else { throw CaptureError.unavailable }
        requestingPermission = true
        defer { requestingPermission = false }
        guard await AVAudioApplication.requestRecordPermission() else { throw CaptureError.denied }
        try Task.checkCancellation()
        guard UIApplication.shared.applicationState == .active else { throw CaptureError.unavailable }

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.record, mode: .default)
        let url = stagingFolder.appendingPathComponent(UUID().uuidString + ".wav")
        try Data().write(to: url, options: .completeFileProtectionUnlessOpen)
        var started = false
        defer {
            if !started {
                try? FileManager.default.removeItem(at: url)
                try? session.setActive(false, options: .notifyOthersOnDeactivation)
            }
        }
        try session.setActive(true)
        let recorder = try AVAudioRecorder(url: url, settings: [
            AVFormatIDKey: Int(kAudioFormatLinearPCM),
            AVSampleRateKey: 16_000.0,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
        ])
        let duration = maximumDuration
        guard recorder.record(forDuration: duration) else { throw CaptureError.unavailable }
        started = true
        let id = UUID()
        recording = Recording(id: id, recorder: recorder, url: url)
        startedAt = .now
        cutoff = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(duration)) } catch { return }
            if self?.recording?.id == id { onLimit() }
        }
    }

    func stop() {
        guard let current = recording else { return }
        recording = nil
        startedAt = nil
        cutoff?.cancel()
        cutoff = nil
        current.recorder.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        pending = current.url
    }

    func recoveredFiles() throws -> [URL] {
        guard let stagingFolder else { return [] }
        let files = try FileManager.default.contentsOfDirectory(at: stagingFolder, includingPropertiesForKeys: nil)
        return files.filter {
            $0.pathExtension == "wav" && UUID(uuidString: $0.deletingPathExtension().lastPathComponent) != nil &&
                $0 != recording?.url
        }.sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    func adoptRecovered(_ url: URL) {
        guard pending == nil, recording == nil else { return }
        pending = url
    }

    func removePendingFile() throws {
        guard let url = pending else { return }
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
        pending = nil
    }

    nonisolated static func readMedia(_ url: URL) throws -> Data {
        try readMedia(url, maxBytes: maxOriginalBytes)
    }

    nonisolated static func readMedia(_ url: URL, maxBytes: Int) throws -> Data {
        guard url.isFileURL, maxBytes > 0 else { throw CaptureError.unsupportedMedia }
        let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else {
            switch errno {
            case ELOOP, ENOENT: throw CaptureError.unsupportedMedia
            default: throw CaptureError.unavailable
            }
        }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        var status = stat()
        guard fstat(descriptor, &status) == 0,
              status.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { throw CaptureError.unsupportedMedia }
        guard Int64(status.st_size) <= Int64(maxBytes) else { throw CaptureError.tooLarge }
        var bytes = Data()
        while bytes.count <= maxBytes,
              let chunk = try handle.read(upToCount: min(256 * 1_024, maxBytes + 1 - bytes.count)),
              !chunk.isEmpty {
            bytes.append(chunk)
        }
        guard !bytes.isEmpty else { throw CaptureError.unsupportedMedia }
        guard bytes.count <= maxBytes else { throw CaptureError.tooLarge }
        return bytes
    }

    nonisolated static func readImportedPhoto(_ url: URL, maxBytes: Int = maxOriginalBytes) throws -> Data {
        let bytes = try readMedia(url, maxBytes: maxBytes)
        guard isSupportedImageData(bytes) else { throw CaptureError.unsupportedMedia }
        return bytes
    }

    nonisolated static func readImportedVideo(_ url: URL, maxBytes: Int = maxOriginalBytes) throws -> Data {
        let bytes = try readMedia(url, maxBytes: maxBytes)
        guard bytes.count >= 16 else { throw CaptureError.unsupportedMedia }
        return bytes
    }

    nonisolated static func sanitizePhotoMetadata(_ raw: [AnyHashable: Any]?) -> Data? {
        guard let raw else { return nil }
        let allowedKeys: [CFString] = [
            kCGImagePropertyExifDictionary,
            kCGImagePropertyTIFFDictionary,
            kCGImagePropertyGPSDictionary,
        ]
        var filtered: [String: Any] = [:]
        for key in allowedKeys {
            let name = key as String
            if let section = raw[name] ?? raw[key],
               PropertyListSerialization.propertyList(section, isValidFor: .binary) {
                filtered[name] = section
            }
        }
        guard !filtered.isEmpty else { return nil }
        return try? PropertyListSerialization.data(fromPropertyList: filtered, format: .binary, options: 0)
    }

    /// Prepares a physical camera photo while preserving original fidelity:
    /// - If the system camera supplied a file URL, preserve its exact bytes when within `maxBytes`,
    ///   and fail with `.tooLarge` when over limit without transcoding.
    /// - If the system camera supplied pixels only (`UIImage`), perform a single JPEG encode preserving
    ///   orientation and safe camera metadata, failing with `.tooLarge` if it exceeds `maxBytes`.
    nonisolated static func prepareCapturedPhoto(
        image: UIImage?,
        metadataData: Data? = nil,
        imageURL: URL? = nil,
        maxBytes: Int = maxOriginalBytes
    ) throws -> PickedMedia {
        guard maxBytes > 0 else { throw CaptureError.tooLarge }
        if let imageURL {
            let bytes = try readImportedPhoto(imageURL, maxBytes: maxBytes)
            return PickedMedia(bytes: bytes, kind: .photo, isCameraCapture: true)
        }
        guard let image else { throw CaptureError.unsupportedMedia }
        let bytes = try encodeCapturedPhoto(image, metadataData: metadataData, maxBytes: maxBytes)
        return PickedMedia(bytes: bytes, kind: .photo, isCameraCapture: true)
    }

    nonisolated static func encodeCapturedPhoto(
        _ image: UIImage,
        metadataData: Data? = nil,
        maxBytes: Int = maxOriginalBytes
    ) throws -> Data {
        guard maxBytes > 0 else { throw CaptureError.tooLarge }
        try Task.checkCancellation()
        let (cgImage, orientation) = try extractCGImageAndOrientation(from: image)
        let width = cgImage.width
        let height = cgImage.height
        guard (1...maxPhotoEdge).contains(width), (1...maxPhotoEdge).contains(height),
              width * height <= maxPhotoPixels else {
            throw CaptureError.tooLarge
        }

        let baseMetadata = decodeMetadata(metadataData)
        let options = jpegDestinationOptions(
            baseMetadata: baseMetadata,
            orientation: orientation,
            quality: 0.90
        )
        guard let data = encodeJPEG(cgImage: cgImage, options: options),
              isCompleteJPEG(data) else {
            throw CaptureError.unsupportedMedia
        }
        guard data.count <= maxBytes else {
            throw CaptureError.tooLarge
        }
        return data
    }

    /// Prepares a physical camera video while preserving original fidelity:
    /// - Never silently transcodes an over-limit video to fit `maxBytes`; fails with `.tooLarge` instead.
    /// - When `muteAudio` is true (user explicitly chose silent video) and the captured container still
    ///   carries audio track(s), performs a passthrough video-only remux so mute is preserved without
    ///   re-encoding the video stream.
    nonisolated static func prepareCapturedVideo(
        at url: URL,
        muteAudio: Bool = false,
        maxBytes: Int = maxOriginalBytes
    ) async throws -> PickedMedia {
        try Task.checkCancellation()
        guard url.isFileURL, maxBytes > 0 else { throw CaptureError.unsupportedMedia }
        let fileSize = try regularFileSize(at: url)
        guard fileSize > 0 else { throw CaptureError.unsupportedMedia }

        let asset = AVURLAsset(url: url, options: [
            AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
        ])
        defer { asset.cancelLoading() }

        let isPlayable: Bool
        let duration: CMTime
        let videoTracks: [AVAssetTrack]
        let audioTracks: [AVAssetTrack]
        do {
            isPlayable = try await asset.load(.isPlayable)
            duration = try await asset.load(.duration)
            videoTracks = try await asset.loadTracks(withMediaType: .video)
            audioTracks = muteAudio ? try await asset.loadTracks(withMediaType: .audio) : []
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw CaptureError.unsupportedMedia
        }
        try Task.checkCancellation()
        guard isPlayable, duration.isNumeric, duration.seconds > 0, !videoTracks.isEmpty else {
            throw CaptureError.unsupportedMedia
        }

        if !muteAudio || audioTracks.isEmpty {
            guard fileSize <= Int64(maxBytes) else { throw CaptureError.tooLarge }
            let bytes = try readMedia(url, maxBytes: maxBytes)
            return PickedMedia(bytes: bytes, kind: .video, isCameraCapture: true)
        }

        // Guard against unbounded container reads before passthrough remuxing.
        guard fileSize <= Int64(maxBytes) * 2 else { throw CaptureError.tooLarge }
        let mutedBytes = try await exportMutedVideoPassthrough(
            from: videoTracks,
            sourceExtension: url.pathExtension.lowercased(),
            maxBytes: maxBytes
        )
        return PickedMedia(bytes: mutedBytes, kind: .video, isCameraCapture: true)
    }

    nonisolated static func removeAbandonedCaptureFiles() {
        let manager = FileManager.default
        let tempDir = manager.temporaryDirectory
        guard let files = try? manager.contentsOfDirectory(at: tempDir, includingPropertiesForKeys: nil) else { return }
        for file in files where file.pathExtension == "mp4" || file.pathExtension == "mov" {
            let name = file.deletingPathExtension().lastPathComponent
            if name.hasPrefix(temporaryCapturePrefix),
               UUID(uuidString: String(name.dropFirst(temporaryCapturePrefix.count))) != nil {
                try? manager.removeItem(at: file)
            }
        }
    }

    /// Removes a temporary video file created by `UIImagePickerController` in `.camera` mode
    /// only when it is verified to be a regular non-symlink file strictly inside this app's temporary directory.
    nonisolated static func removeTemporaryCameraVideoIfOwned(_ url: URL) {
        guard url.isFileURL else { return }
        let fileName = url.lastPathComponent
        guard !fileName.hasPrefix(playbackPrefix) else { return }

        var status = stat()
        guard lstat(url.path, &status) == 0,
              status.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else { return }

        let tempRoot = FileManager.default.temporaryDirectory.resolvingSymlinksInPath().standardizedFileURL.path
        let normalizedTempRoot = tempRoot.hasSuffix("/") ? tempRoot : tempRoot + "/"
        let resolvedParent = url.deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
        let normalizedParent = resolvedParent.hasSuffix("/") ? resolvedParent : resolvedParent + "/"
        guard normalizedParent.hasPrefix(normalizedTempRoot) else { return }

        try? FileManager.default.removeItem(at: url)
    }

    private nonisolated static func exportMutedVideoPassthrough(
        from videoTracks: [AVAssetTrack],
        sourceExtension: String,
        maxBytes: Int
    ) async throws -> Data {
        let composition = AVMutableComposition()
        for track in videoTracks {
            try Task.checkCancellation()
            let timeRange = try await track.load(.timeRange)
            let preferredTransform = try await track.load(.preferredTransform)
            guard timeRange.duration.isNumeric, timeRange.duration.seconds > 0,
                  let compositionTrack = composition.addMutableTrack(
                      withMediaType: .video,
                      preferredTrackID: kCMPersistentTrackID_Invalid
                  ) else {
                throw CaptureError.unsupportedMedia
            }
            try compositionTrack.insertTimeRange(timeRange, of: track, at: .zero)
            compositionTrack.preferredTransform = preferredTransform
        }

        let candidates: [(fileType: AVFileType, ext: String)] = sourceExtension == "mp4"
            ? [(.mp4, "mp4"), (.mov, "mov")]
            : [(.mov, "mov"), (.mp4, "mp4")]
        var selected: (fileType: AVFileType, ext: String)?
        for candidate in candidates {
            try Task.checkCancellation()
            if await AVAssetExportSession.compatibility(
                ofExportPreset: AVAssetExportPresetPassthrough,
                with: composition,
                outputFileType: candidate.fileType
            ) {
                selected = candidate
                break
            }
        }
        guard let selected,
              let session = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetPassthrough) else {
            throw CaptureError.unsupportedMedia
        }

        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent(temporaryCapturePrefix + UUID().uuidString)
            .appendingPathExtension(selected.ext)
        defer { try? FileManager.default.removeItem(at: tempURL) }

        do {
            try await session.export(to: tempURL, as: selected.fileType)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            throw CaptureError.unsupportedMedia
        }
        try Task.checkCancellation()
        return try readMedia(tempURL, maxBytes: maxBytes)
    }

    private nonisolated static func regularFileSize(at url: URL) throws -> Int64 {
        let descriptor = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else {
            switch errno {
            case ELOOP, ENOENT: throw CaptureError.unsupportedMedia
            default: throw CaptureError.unavailable
            }
        }
        defer { Darwin.close(descriptor) }
        var status = stat()
        guard fstat(descriptor, &status) == 0,
              status.st_mode & mode_t(S_IFMT) == mode_t(S_IFREG) else {
            throw CaptureError.unsupportedMedia
        }
        return Int64(status.st_size)
    }

    private nonisolated static func isSupportedImageData(_ data: Data) -> Bool {
        guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let typeIdentifier = CGImageSourceGetType(source) as String?,
              let utType = UTType(typeIdentifier),
              utType.conforms(to: .image) else {
            return false
        }
        return true
    }

    private nonisolated static func isCompleteJPEG(_ data: Data) -> Bool {
        data.count >= 4 && data.starts(with: [0xff, 0xd8]) && data.suffix(2).elementsEqual([0xff, 0xd9])
    }

    private nonisolated static func extractCGImageAndOrientation(
        from image: UIImage
    ) throws -> (CGImage, CGImagePropertyOrientation) {
        if let cgImage = image.cgImage {
            return (cgImage, cgImageOrientation(for: image.imageOrientation))
        }
        let rawWidth = Int((image.size.width * image.scale).rounded())
        let rawHeight = Int((image.size.height * image.scale).rounded())
        guard rawWidth > 0, rawHeight > 0 else { throw CaptureError.unsupportedMedia }
        guard rawWidth <= maxPhotoEdge, rawHeight <= maxPhotoEdge,
              rawWidth * rawHeight <= maxPhotoPixels else {
            throw CaptureError.tooLarge
        }
        let targetSize = CGSize(width: rawWidth, height: rawHeight)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let rendered = UIGraphicsImageRenderer(size: targetSize, format: format).image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
        guard let cgImage = rendered.cgImage else { throw CaptureError.unsupportedMedia }
        return (cgImage, .up)
    }

    private nonisolated static func cgImageOrientation(for orientation: UIImage.Orientation) -> CGImagePropertyOrientation {
        switch orientation {
        case .up: .up
        case .down: .down
        case .left: .left
        case .right: .right
        case .upMirrored: .upMirrored
        case .downMirrored: .downMirrored
        case .leftMirrored: .leftMirrored
        case .rightMirrored: .rightMirrored
        @unknown default: .up
        }
    }

    private nonisolated static func decodeMetadata(_ data: Data?) -> [CFString: Any] {
        guard let data,
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any] else {
            return [:]
        }
        var result: [CFString: Any] = [:]
        for (key, value) in plist {
            result[key as CFString] = value
        }
        return result
    }

    private nonisolated static func jpegDestinationOptions(
        baseMetadata: [CFString: Any],
        orientation: CGImagePropertyOrientation,
        quality: CGFloat
    ) -> [CFString: Any] {
        var options = baseMetadata
        options[kCGImageDestinationLossyCompressionQuality] = quality
        options[kCGImageDestinationEmbedThumbnail] = false
        options[kCGImagePropertyOrientation] = orientation.rawValue

        if var tiff = options[kCGImagePropertyTIFFDictionary] as? [String: Any] {
            tiff[kCGImagePropertyTIFFOrientation as String] = orientation.rawValue
            options[kCGImagePropertyTIFFDictionary] = tiff
        }
        return options
    }

    private nonisolated static func encodeJPEG(cgImage: CGImage, options: [CFString: Any]) -> Data? {
        guard let mutableData = CFDataCreateMutable(nil, 0),
              let destination = CGImageDestinationCreateWithData(mutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(destination, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return mutableData as Data
    }
}

struct PickedMedia: Transferable, Sendable {
    let bytes: Data
    let kind: AppServices.Kind
    let isCameraCapture: Bool

    init(bytes: Data, kind: AppServices.Kind, isCameraCapture: Bool = false) {
        self.bytes = bytes
        self.kind = kind
        self.isCameraCapture = isCameraCapture
    }

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { input in
            Self(bytes: try CaptureCoordinator.readImportedPhoto(input.file), kind: .photo, isCameraCapture: false)
        }
        FileRepresentation(importedContentType: .movie) { input in
            Self(bytes: try CaptureCoordinator.readImportedVideo(input.file), kind: .video, isCameraCapture: false)
        }
    }
}
