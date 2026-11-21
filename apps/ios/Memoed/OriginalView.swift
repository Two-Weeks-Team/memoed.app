import AVFoundation
import AVKit
import Combine
import ImageIO
import SwiftUI

struct OriginalView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    let model: MemoryModel
    let item: MemoryModel.Opened
    @State private var audioPlayer: AVAudioPlayer?
    @State private var videoPlayer: AVPlayer?
    @State private var videoStatus: AVPlayer.TimeControlStatus = .paused
    @State private var playbackFile: URL?
    @State private var playbackSessionActive = false
    @State private var photo: UIImage?
    @State private var playbackFailed = false
    @State private var mediaRequest = UUID()

    var body: some View {
        NavigationStack {
            ScrollView {
                content
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                if playbackFailed {
                    Text("The original could not be displayed or played.").foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Original")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() }.accessibilityIdentifier("memory.original.done") }
        }
        .onDisappear(perform: stopPlayback)
        .task(id: scenePhase) {
            guard scenePhase == .active, case let .media(record) = item.content, record.kind == .photo else { return }
            await openMedia(record)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { stopPlayback() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification)
            .receive(on: RunLoop.main)) { event in
            if let failed = event.object as? AVPlayerItem { videoFailed(failed) }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch item.content {
        case let .text(text):
            Text(text).textSelection(.enabled)
                .accessibilityIdentifier("memory.original.text")
        case let .media(record):
            mediaContent(record)
        }
    }

    @ViewBuilder
    private func mediaContent(_ record: AppServices.Record) -> some View {
        switch record.kind {
        case .photo:
            if let photo {
                Image(uiImage: photo).resizable().scaledToFit().accessibilityLabel("Photo original")
            } else if !playbackFailed {
                ProgressView()
            }
        case .audio:
            if audioPlayer != nil {
                Button("Stop playback", systemImage: "stop.circle") { stopPlayback() }
            } else {
                Button("Play recording", systemImage: "play.circle") { Task { await openMedia(record) } }
            }
        case .video:
            if let videoPlayer, let item = videoPlayer.currentItem {
                VideoPlayer(player: videoPlayer)
                    .frame(minHeight: 240)
                    .accessibilityIdentifier("memory.original.video")
                    .onReceive(item.publisher(for: \.status).receive(on: RunLoop.main)) { status in
                        if status == .failed { videoFailed(item) }
                    }
                    .onReceive(videoPlayer.publisher(for: \.timeControlStatus).receive(on: RunLoop.main)) { status in
                        guard item === self.videoPlayer?.currentItem else { return }
                        videoStatus = status
                    }
                Button(videoActionTitle, systemImage: videoStatus == .paused ? "play.circle" : "pause.circle") {
                    toggleVideoPlayback(videoPlayer, item: item)
                }
                .accessibilityIdentifier("memory.original.video.toggle")
            } else {
                Button("Open video", systemImage: "film") { Task { await openMedia(record) } }
            }
        case .note, .web:
            EmptyView()
        }
    }

    private func openMedia(_ record: AppServices.Record) async {
        guard scenePhase == .active else { return }
        stopPlayback()
        let request = mediaRequest
        playbackFailed = false
        do {
            let data = try await model.readLibraryOriginal(record)
            guard mediaRequest == request, !Task.isCancelled, scenePhase == .active else { return }
            switch record.kind {
            case .photo:
                guard let image = Self.previewImage(data) else { throw AppServices.Error.missingOriginal }
                photo = image
            case .audio:
                try playAudio(data)
            case .video:
                try openVideo(data)
            case .note, .web:
                break
            }
        } catch {
            if mediaRequest == request, !Task.isCancelled {
                stopPlayback()
                playbackFailed = true
            }
        }
    }

    private static func previewImage(_ data: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: 2_400,
              ] as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    private func playAudio(_ data: Data) throws {
        let player = try AVAudioPlayer(data: data)
        try activatePlaybackSession()
        audioPlayer = player
        guard player.play() else { throw AppServices.Error.missingOriginal }
    }

    private func openVideo(_ data: Data) throws {
        let file = FileManager.default.temporaryDirectory
            .appendingPathComponent("memoed-playback-" + UUID().uuidString)
            .appendingPathExtension("mov")
        playbackFile = file
        try data.write(to: file, options: [.withoutOverwriting, .completeFileProtection])
        try activatePlaybackSession()
        videoPlayer = AVPlayer(url: file)
    }

    private func activatePlaybackSession() throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default)
        try session.setActive(true)
        playbackSessionActive = true
    }

    private var videoActionTitle: LocalizedStringKey {
        switch videoStatus {
        case .paused: "Play video"
        case .waitingToPlayAtSpecifiedRate: "Cancel video playback"
        case .playing: "Pause video"
        @unknown default: "Pause video"
        }
    }

    private func toggleVideoPlayback(_ player: AVPlayer, item: AVPlayerItem) {
        guard self.videoPlayer === player, player.currentItem === item else { return }
        if player.timeControlStatus != .paused {
            player.pause()
            return
        }
        if item.duration.isNumeric && player.currentTime() >= item.duration {
            player.seek(to: .zero)
        }
        player.play()
    }

    private func videoFailed(_ item: AVPlayerItem) {
        guard item === videoPlayer?.currentItem else { return }
        stopPlayback()
        playbackFailed = true
    }

    static func removeAbandonedPlaybackFiles() {
        let manager = FileManager.default
        guard let files = try? manager.contentsOfDirectory(at: manager.temporaryDirectory,
                                                            includingPropertiesForKeys: nil) else { return }
        for file in files where file.pathExtension == "mov" {
            let name = file.deletingPathExtension().lastPathComponent
            let prefix = "memoed-playback-"
            if name.hasPrefix(prefix), UUID(uuidString: String(name.dropFirst(prefix.count))) != nil {
                try? manager.removeItem(at: file)
            }
        }
    }

    private func stopPlayback() {
        mediaRequest = UUID()
        photo = nil
        audioPlayer?.stop()
        audioPlayer = nil
        videoPlayer?.pause()
        videoPlayer?.replaceCurrentItem(with: nil)
        videoPlayer = nil
        videoStatus = .paused
        if playbackSessionActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            playbackSessionActive = false
        }
        if let file = playbackFile {
            try? FileManager.default.removeItem(at: file)
            playbackFile = nil
        }
    }
}
