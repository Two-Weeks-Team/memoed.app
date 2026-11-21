import AVFoundation
import CoreTransferable
import Darwin
import Foundation
import UIKit
import UniformTypeIdentifiers

@MainActor
@Observable
final class CaptureCoordinator {
    enum CaptureError: Error { case denied, unavailable, unsupportedMedia, tooLarge }
    nonisolated static let voiceQuestionDuration: TimeInterval = 30
    nonisolated static let maxOriginalBytes = 16 * 1_024 * 1_024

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
        guard url.isFileURL else { throw CaptureError.unsupportedMedia }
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
        guard status.st_size <= maxOriginalBytes else { throw CaptureError.tooLarge }
        var bytes = Data()
        while bytes.count <= maxOriginalBytes,
              let chunk = try handle.read(upToCount: min(256 * 1_024, maxOriginalBytes + 1 - bytes.count)),
              !chunk.isEmpty {
            bytes.append(chunk)
        }
        guard !bytes.isEmpty else { throw CaptureError.unsupportedMedia }
        guard bytes.count <= maxOriginalBytes else { throw CaptureError.tooLarge }
        return bytes
    }
}

struct PickedMedia: Transferable {
    let bytes: Data
    let kind: AppServices.Kind

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { input in
            Self(bytes: try CaptureCoordinator.readMedia(input.file), kind: .photo)
        }
        FileRepresentation(importedContentType: .movie) { input in
            Self(bytes: try CaptureCoordinator.readMedia(input.file), kind: .video)
        }
    }
}
