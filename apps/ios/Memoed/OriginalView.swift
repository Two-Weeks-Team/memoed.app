import AVFoundation
import AVKit
import Combine
import ImageIO
import SwiftUI

struct OriginalView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.locale) private var locale
    let model: MemoryModel
    let item: MemoryModel.Opened
    @State private var audioPlayback = OriginalAudioPlayback()
    @State private var videoPlayer: AVPlayer?
    @State private var videoStatus: AVPlayer.TimeControlStatus = .paused
    @State private var playbackFile: URL?
    @State private var playbackSessionActive = false
    @State private var photo: UIImage?
    @State private var playbackFailed = false
    @State private var mediaRequest = UUID()
    @State private var addingToPreparation = false
    @State private var preparationFailed = false
    @State private var confirmAnalysis = false
    @State private var analysisTask: Task<Void, Never>?
    @State private var analysisMessage: LocalizedStringKey?
    @State private var analysisAttached = false

    private var displayedItem: MemoryModel.Opened { model.currentOriginal(item) }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if case let .library(record) = displayedItem.source {
                        HStack {
                            Label(record.preparationKindDisplayKey, systemImage: record.preparationOriginSymbol)
                            Spacer()
                            Text(record.recordedAt, style: .date)
                        }
                        .font(.subheadline)
                        .foregroundStyle(MemoedStyle.muted)
                        Divider()
                    }
                    content
                    if case let .media(record) = displayedItem.content {
                        if let text = record.extractedBody {
                            Text("Extracted text").font(.caption).foregroundStyle(.secondary)
                            Text(verbatim: text).textSelection(.enabled).accessibilityIdentifier("memory.original.extracted")
                            if let correction = record.correctedBody {
                                Text("Your correction").font(.caption).foregroundStyle(.secondary)
                                Text(verbatim: correction).textSelection(.enabled)
                            }
                        } else if !analysisAttached {
                            Text(verbatim: model.mediaAnalysisDescription(record)).foregroundStyle(.secondary)
                            if analysisTask != nil {
                                ProgressView("Analysing selected original")
                                Button("Cancel analysis") { analysisTask?.cancel() }
                                if model.offersCloudWithdrawal {
                                    Button("Withdraw analysis consent", role: .destructive) { model.withdrawCloudConsent() }
                                }
                            } else if record.kind == .audio || record.kind == .photo {
                                Button("Analyse original", systemImage: "text.magnifyingglass") { confirmAnalysis = true }
                                    .disabled(model.questionBusy || model.withholdsResults ||
                                              AppServices.QuestionMode.current == .onDeviceOnly)
                                    .accessibilityIdentifier("memory.original.analyze")
                            }
                        }
                    }
                    if let analysisMessage { Text(analysisMessage).foregroundStyle(.secondary) }
                    if playbackFailed || audioPlayback.failed {
                        Text("The original could not be displayed or played.").foregroundStyle(.secondary)
                    }
                    if preparationFailed {
                        Text("This memory changed. Search again before adding it.")
                            .foregroundStyle(.secondary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(22)
            }
            .background(MemoedStyle.paper)
            .navigationTitle("Original")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() }.accessibilityIdentifier("memory.original.done") }
            .safeAreaInset(edge: .bottom) {
                if model.tab != .preparation, let source = displayedItem.source {
                    Button("Use in preparation", systemImage: "bookmark") {
                        addingToPreparation = true
                        Task {
                            preparationFailed = !(await model.prepareSource(source))
                            addingToPreparation = false
                        }
                    }
                    .disabled(addingToPreparation || model.withholdsResults)
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("memory.original.prepare")
                    .padding(.bottom, 8)
                }
            }
        }
        .confirmationDialog("Analyse this original with Cloud AI?", isPresented: $confirmAnalysis, titleVisibility: .visible) {
            Button("Analyse once with Cloud AI") {
                analysisMessage = nil
                analysisTask = Task {
                    let attached: Bool
                    if case let .media(record) = displayedItem.content { attached = await model.analyzeOriginal(record) }
                    else { attached = false }
                    if attached {
                        analysisAttached = true
                        analysisMessage = "Analysis saved. Reopen this memory or search its extracted text."
                    } else if Task.isCancelled {
                        analysisMessage = "Analysis stopped. An unconfirmed request will not be repeated."
                    } else {
                        analysisMessage = "Analysis could not be confirmed. The original is unchanged."
                    }
                    analysisTask = nil
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Only this selected photo or recording is sent for text extraction. Sync and sharing remain separate. Extracted text can be corrected without changing the original.")
        }
        .onDisappear { stopPlayback(); analysisTask?.cancel() }
        .task(id: scenePhase) {
            guard scenePhase == .active, case let .media(record) = displayedItem.content, record.kind == .photo else { return }
            await openMedia(record)
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { stopPlayback() }
            if phase == .background { analysisTask?.cancel() }
        }
        .onReceive(NotificationCenter.default.publisher(for: AVPlayerItem.failedToPlayToEndTimeNotification)
            .receive(on: RunLoop.main)) { event in
            if let failed = event.object as? AVPlayerItem { videoFailed(failed) }
        }
    }

    @ViewBuilder
    private var content: some View {
        switch displayedItem.content {
        case let .text(text):
            Text(verbatim: text).font(MemoedStyle.passageFont(for: locale)).textSelection(.enabled)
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
            if displayedItem.audioStartAtMs > 0 {
                Text("Verified recording chunk: \(displayedItem.audioStartAtMs / 1_000) seconds")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if audioPlayback.isPlaying {
                Button("Stop playback", systemImage: "stop.circle") { stopPlayback() }
                    .accessibilityIdentifier("memory.original.audio.stop")
            } else {
                Button("Play recording", systemImage: "play.circle") { Task { await openMedia(record) } }
                    .accessibilityIdentifier("memory.original.audio.play")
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
        try audioPlayback.play(data, startAtMs: displayedItem.audioStartAtMs)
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
        audioPlayback.stop()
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

@MainActor
@Observable
final class OriginalAudioPlayback {
    private(set) var player: AVAudioPlayer?
    private(set) var sessionActive = false
    private(set) var failed = false
    var isPlaying: Bool { player != nil }
    private var playbackID = UUID()
    private var delegate: AudioPlaybackDelegate?
    private let activateSession: @MainActor () throws -> Void
    private let deactivateSession: @MainActor () -> Void
    private let startPlayer: @MainActor (AVAudioPlayer) -> Bool

    init(activateSession: @escaping @MainActor () throws -> Void = {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .default)
        try session.setActive(true)
    }, deactivateSession: @escaping @MainActor () -> Void = {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }, startPlayer: @escaping @MainActor (AVAudioPlayer) -> Bool = { $0.play() }) {
        self.activateSession = activateSession
        self.deactivateSession = deactivateSession
        self.startPlayer = startPlayer
    }

    func play(_ data: Data, startAtMs: Int = 0) throws {
        stop()
        failed = false
        do {
            let player = try AVAudioPlayer(data: data)
            guard startAtMs >= 0, Double(startAtMs) < player.duration * 1_000 else { throw AppServices.Error.invalidInput }
            player.currentTime = Double(startAtMs) / 1_000
            try activateSession()
            sessionActive = true
            let id = playbackID
            let delegate = AudioPlaybackDelegate { [weak self] success in
                guard let self, self.playbackID == id else { return }
                self.stop()
                self.failed = !success
            }
            self.delegate = delegate
            player.delegate = delegate
            self.player = player
            guard startPlayer(player) else { throw AppServices.Error.missingOriginal }
        } catch {
            stop()
            failed = true
            throw error
        }
    }

    func stop() {
        playbackID = UUID()
        player?.delegate = nil
        player?.stop()
        player = nil
        delegate = nil
        if sessionActive {
            deactivateSession()
            sessionActive = false
        }
    }
}

private final class AudioPlaybackDelegate: NSObject, AVAudioPlayerDelegate {
    let completion: @MainActor @Sendable (Bool) -> Void

    init(completion: @escaping @MainActor @Sendable (Bool) -> Void) {
        self.completion = completion
    }

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [completion] in completion(flag) }
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        Task { @MainActor [completion] in completion(false) }
    }
}
