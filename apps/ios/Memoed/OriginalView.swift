import AVFoundation
import AVKit
import ImageIO
import SwiftUI

struct OriginalView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    let item: MemoryModel.Opened
    @State private var audioPlayer: AVAudioPlayer?
    @State private var videoPlayer: AVPlayer?
    @State private var playbackFile: URL?
    @State private var playbackFailed = false

    var body: some View {
        NavigationStack {
            ScrollView {
                content
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                if playbackFailed {
                    Text("The original is saved, but this file could not be played.").foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Original")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() }.accessibilityIdentifier("memory.original.done") }
        }
        .onDisappear(perform: stopPlayback)
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { stopPlayback() }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch item.content {
        case let .text(text):
            Text(text).textSelection(.enabled)
                .accessibilityIdentifier("memory.original.text")
        case let .photo(bytes):
            if let image = Self.previewImage(bytes) {
                Image(uiImage: image).resizable().scaledToFit().accessibilityLabel("Photo original")
            } else {
                Text("The original is saved, but this photo could not be displayed.")
            }
        case let .audio(bytes):
            Button("Play recording", systemImage: "play.circle") { playAudio(bytes) }
            if audioPlayer != nil {
                Button("Stop playback", systemImage: "stop.circle") { stopPlayback() }
            }
        case let .video(bytes):
            if let videoPlayer {
                VideoPlayer(player: videoPlayer).frame(minHeight: 240)
            } else {
                Button("Open video", systemImage: "film") { openVideo(bytes) }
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

    private func playAudio(_ data: Data) {
        stopPlayback()
        playbackFailed = false
        do {
            let player = try AVAudioPlayer(data: data)
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playback, mode: .default)
            try session.setActive(true)
            guard player.play() else { throw AppServices.Error.missingOriginal }
            audioPlayer = player
        } catch {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            playbackFailed = true
        }
    }

    private func openVideo(_ data: Data) {
        stopPlayback()
        playbackFailed = false
        do {
            let file = FileManager.default.temporaryDirectory
                .appendingPathComponent("memoed-playback-" + UUID().uuidString)
                .appendingPathExtension("mov")
            playbackFile = file
            try data.write(to: file, options: [.withoutOverwriting, .completeFileProtection])
            videoPlayer = AVPlayer(url: file)
        } catch {
            stopPlayback()
            playbackFailed = true
        }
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
        if let audioPlayer {
            audioPlayer.stop()
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
        audioPlayer = nil
        videoPlayer?.pause()
        videoPlayer?.replaceCurrentItem(with: nil)
        videoPlayer = nil
        if let file = playbackFile {
            try? FileManager.default.removeItem(at: file)
            playbackFile = nil
        }
    }
}
