import AVFoundation
import MemoedStore
import SwiftUI

@main
struct MemoedApp: App {
    @State private var model = MemoryModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            TabView(selection: $model.tab) {
                Tab("Memories", systemImage: "tray.full", value: MemoryModel.Tab.memory) {
                    NavigationStack { MemoryView(model: model) }
                }
                Tab("Preparation", systemImage: "bookmark", value: MemoryModel.Tab.preparation) {
                    NavigationStack { PreparationView(model: model) }
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if let started = model.capture.startedAt ?? model.voiceCapture.startedAt {
                    HStack {
                        if model.voiceCapture.isRecording {
                            Label("Voice question recording", systemImage: "mic.fill")
                        } else {
                            Label("Recording", systemImage: "mic.fill")
                        }
                        Text(started, style: .timer).monospacedDigit()
                        Spacer()
                        if model.voiceCapture.isRecording {
                            Button("Stop voice question", systemImage: "stop.circle", action: model.finishVoiceQuestion)
                                .accessibilityIdentifier("memory.question.voice.stop")
                        } else {
                            Button("Stop and save", systemImage: "stop.circle") { Task { await model.stopRecording() } }
                                .accessibilityIdentifier("capture.stop")
                        }
                    }
                    .padding()
                    .background(.bar)
                }
            }
            .task { await model.load() }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active && model.capture.isRecording {
                    Task { await model.stopRecording() }
                }
                if phase != .active && (model.voiceCapture.isRecording || phase == .background) {
                    model.discardInterruptedVoiceQuestion()
                }
            }
            .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
                if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                    if model.capture.isRecording { Task { await model.stopRecording() } }
                    model.discardInterruptedVoiceQuestion()
                }
            }
        }
    }
}

@MainActor
@Observable
final class MemoryModel {
    enum Tab: Hashable { case memory, preparation }

    struct Editor: Identifiable {
        let id = UUID()
        let purpose: AppServices.Purpose
        var evidence: AppServices.Evidence?
    }

    struct Opened: Identifiable {
        enum Content {
            case text(String), media(AppServices.Record)
        }

        let id = UUID()
        let content: Content
    }

    private struct MediaSelection {
        let id = UUID()
        let media: PickedMedia
        let generation: Int64
    }

    let capture = CaptureCoordinator()
    let voiceCapture = CaptureCoordinator(maximumDuration: CaptureCoordinator.voiceQuestionDuration)
    var captureActive: Bool { capture.isRecording || capture.requestingPermission || voiceQuestionActive }
    var voiceQuestionActive: Bool { voiceCapture.isRecording || voiceStart != nil }
    var canUseVoiceQuestion: Bool {
        ready && voiceReady && !questionBusy && !saving && !capture.isRecording && !capture.requestingPermission
            && editor == nil && opened == nil
    }
    private(set) var questionMessage: LocalizedStringKey?
    private(set) var questionBusy = false
    private var voiceReady = false
    private var voiceStart: Task<Void, Never>?
    private var voiceStartedByHold = false
    var hasPendingSelectedMedia: Bool { pendingSelection != nil }
    private var pendingSelection: MediaSelection?

    var tab = Tab.memory
    var query = ""
    var editor: Editor? {
        didSet {
            if editor?.id != oldValue?.id { editorMessage = nil }
        }
    }
    private(set) var editorMessage: LocalizedStringKey?
    var opened: Opened?
    private(set) var entries: [AppServices.Record] = []
    private(set) var nextLibraryPage: AppServices.LibraryCursor?
    private(set) var loadingOlder = false
    private(set) var lookup: AppServices.Lookup?
    private(set) var preparation: [AppServices.Preparation] = []
    private(set) var message: LocalizedStringKey?
    private(set) var saving = false
    private(set) var ready = false
    private(set) var loading = false
    private var searchToken = UUID()
    private var libraryViewEpoch = UUID()
    private var services: AppServices?

    func load() async {
        guard services == nil, !loading else { return }
        loading = true
        defer { loading = false }
        OriginalView.removeAbandonedPlaybackFiles()
        do {
            let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                   appropriateFor: nil, create: true)
            let root = Self.libraryRoot(in: base)
            let services = try await Task.detached { try AppServices(root: root) }.value
            try await refresh(services)
            self.services = services
            message = nil
            do {
                let staging = try await services.recordingStaging()
                capture.configure(directory: staging.directory, generation: staging.generation)
                adoptNextPendingAudio()
            } catch {
                message = "Recording could not start."
            }
            do {
                let voice = try await services.voiceQuestionStaging()
                voiceCapture.configure(directory: voice.directory, generation: voice.generation)
                voiceReady = true
                try removeAbandonedVoiceFiles()
            } catch {
                questionMessage = "Voice question recording is unavailable."
            }
            do {
                if let restored = try await services.restoreQuestion() { showQuestion(restored) }
            } catch {
                questionMessage = "The saved question could not be reopened."
            }
            ready = true
        } catch {
            message = "Your protected memories could not be opened. Unlock your device and try again."
        }
    }

    func search() async {
        guard let services else { return }
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let token = UUID()
        searchToken = token
        lookup = nil
        guard !text.isEmpty else { return }
        do {
            let result = try await services.search(text)
            guard token == searchToken, !Task.isCancelled else { return }
            lookup = result
            message = nil
        } catch {
            if token == searchToken { message = "Search could not be completed." }
        }
    }

    func clearSearch() {
        query = ""
        searchToken = UUID()
        lookup = nil
        message = nil
    }

    func save(_ text: String, editor: Editor) async {
        guard let services, self.editor?.id == editor.id, !saving else { return }
        saving = true
        editorMessage = nil
        defer { saving = false }
        do {
            if let evidence = editor.evidence {
                searchToken = UUID()
                lookup = nil
                try await services.correct(evidence, body: text)
            } else {
                _ = try await services.saveNote(text, purpose: editor.purpose, draftID: editor.id)
            }
        } catch {
            if self.editor?.id == editor.id {
                editorMessage = "Could not save this change. Check the text or reopen the latest memory."
            }
            return
        }
        if self.editor?.id == editor.id { self.editor = nil }
        do {
            try await refresh(services)
            await search()
            message = "Saved on this device."
        } catch {
            message = "Saved on this device. The library could not be refreshed."
        }
    }

    func open(_ evidence: AppServices.Evidence) async {
        guard let services, !captureActive else { return }
        do {
            let text = try await services.openOriginalText(evidence)
            guard !captureActive, !Task.isCancelled else { return }
            opened = Opened(content: .text(text))
        } catch {
            message = "This original is unavailable. Search again for the latest memory."
        }
    }

    func open(_ record: AppServices.Record) async {
        guard !captureActive else { return }
        switch record.kind {
        case .note, .web:
            do {
                let bytes = try await readLibraryOriginal(record)
                guard let text = String(data: bytes, encoding: .utf8) else { throw AppServices.Error.missingOriginal }
                opened = Opened(content: .text(text))
            } catch {
                message = "The original could not be opened."
            }
        case .audio, .photo, .video:
            opened = Opened(content: .media(record))
        }
    }

    func readLibraryOriginal(_ record: AppServices.Record) async throws -> Data {
        guard let services, !captureActive else { throw AppServices.Error.missingOriginal }
        let bytes = try await services.original(record)
        guard !captureActive, !Task.isCancelled else { throw AppServices.Error.missingOriginal }
        return bytes
    }

    func submitTextQuestion() async {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let services, ready, !questionBusy, !captureActive, !text.isEmpty else { return }
        guard text.utf8.count <= AppServices.questionTextByteLimit else {
            questionMessage = "Shorten your question and try again."
            return
        }
        questionBusy = true
        questionMessage = nil
        defer { questionBusy = false }
        do {
            let question = try await services.startQuestion(.text(text), locale: .current)
            showQuestion(question)
        } catch {
            questionMessage = "The question could not be saved."
        }
    }

    func toggleVoiceQuestion() {
        if voiceQuestionActive { finishVoiceQuestion() } else { startVoiceQuestion() }
    }

    func holdVoiceQuestion(_ pressed: Bool) {
        if pressed, canUseVoiceQuestion, !voiceQuestionActive {
            voiceStartedByHold = true
            startVoiceQuestion()
        } else if !pressed, voiceStartedByHold {
            voiceStartedByHold = false
            finishVoiceQuestion()
        }
    }

    private func startVoiceQuestion() {
        guard canUseVoiceQuestion, !voiceQuestionActive else { return }
        do {
            try removeAbandonedVoiceFiles()
        } catch {
            voiceStartedByHold = false
            questionMessage = "The temporary voice recording could not be removed."
            return
        }
        questionMessage = nil
        voiceStart = Task {
            defer { voiceStart = nil }
            do {
                try await voiceCapture.start { [weak self] in self?.finishVoiceQuestion() }
            } catch is CancellationError {
                // The button was released before microphone access resolved.
            } catch CaptureCoordinator.CaptureError.denied {
                questionMessage = "Microphone access is off. You can search with text."
            } catch {
                questionMessage = "Voice question recording is unavailable."
            }
        }
    }

    func finishVoiceQuestion() {
        voiceStartedByHold = false
        voiceStart?.cancel()
        guard voiceCapture.isRecording else { return }
        voiceCapture.stop()
        questionBusy = true
        Task {
            defer { questionBusy = false }
            do {
                guard let services, let url = voiceCapture.pending,
                      let generation = voiceCapture.stagingGeneration else { throw AppServices.Error.invalidInput }
                let audio: Data
                do {
                    audio = try CaptureCoordinator.readMedia(url)
                } catch {
                    try voiceCapture.removePendingFile()
                    throw error
                }
                try voiceCapture.removePendingFile()
                let question = try await services.startQuestion(.voice(audio), locale: .current,
                                                                expectedGeneration: generation)
                showQuestion(question)
            } catch {
                questionMessage = voiceCapture.pending == nil
                    ? "The voice question could not be saved."
                    : "The temporary voice recording could not be removed."
            }
        }
    }

    func cancelHeldVoiceQuestion() {
        if voiceStartedByHold { discardInterruptedVoiceQuestion() }
    }

    func discardInterruptedVoiceQuestion() {
        guard voiceQuestionActive else { return }
        voiceStartedByHold = false
        voiceStart?.cancel()
        voiceCapture.stop()
        do {
            try voiceCapture.removePendingFile()
            questionMessage = "The voice question was interrupted. You can try again."
        } catch {
            questionMessage = "The temporary voice recording could not be removed."
        }
    }

    private func removeAbandonedVoiceFiles() throws {
        try voiceCapture.removePendingFile()
        for file in try voiceCapture.recoveredFiles() {
            try FileManager.default.removeItem(at: file)
        }
    }

    private func showQuestion(_ question: AppServices.QuestionRun) {
        switch question.status {
        case "deferred":
            questionMessage = question.kind == .text
                ? "Text question saved. Analysis is unavailable on this device."
                : "Voice analysis is unavailable. Search your memories with text."
        case "expired":
            questionMessage = "This question expired. You can enter a new one."
        case "invalidated":
            questionMessage = "The saved question is no longer available. You can enter a new one."
        default:
            questionMessage = "The saved question could not be reopened."
        }
    }

    func startRecording() async {
        guard ready, !saving, !captureActive, editor == nil, opened == nil else { return }
        do {
            try await capture.start { [weak self] in
                Task { await self?.stopRecording() }
            }
            message = nil
        } catch CaptureCoordinator.CaptureError.denied {
            message = "Microphone access is off. You can write a note or enable it in Settings."
        } catch {
            message = "Recording could not start."
        }
    }

    func stopRecording() async {
        capture.stop()
        await savePendingAudio()
    }

    func savePendingAudio() async {
        guard let services, let url = capture.pending, let generation = capture.stagingGeneration, !saving else { return }
        saving = true
        defer { saving = false }
        do {
            let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent)
            guard let id else { throw CaptureCoordinator.CaptureError.unsupportedMedia }
            let audio = try CaptureCoordinator.readMedia(url)
            let recordedAt = try? url.resourceValues(forKeys: [.creationDateKey]).creationDate
            guard let player = try? AVAudioPlayer(data: audio), player.duration > 0 else {
                throw CaptureCoordinator.CaptureError.unsupportedMedia
            }
            _ = try await services.saveMedia(audio, kind: .audio, ownRecording: true, captureID: id,
                                             recordedAt: recordedAt, stagedGeneration: generation)
        } catch CaptureCoordinator.CaptureError.unsupportedMedia,
                CaptureCoordinator.CaptureError.tooLarge,
                StoreError.staleGeneration {
            message = "This temporary recording could not be used. Discard it to record again."
            return
        } catch {
            message = "Audio could not be saved. The recording is available to retry."
            return
        }

        let status: LocalizedStringKey
        do {
            try capture.removePendingFile()
            adoptNextPendingAudio()
            status = "Recording saved. Analysis is pending."
        } catch {
            status = "Recording saved. The temporary copy could not be removed."
        }
        await refreshAfterMediaSave(services, message: status)
    }

    func discardPendingAudio() {
        guard !saving else { return }
        do {
            try capture.removePendingFile()
            adoptNextPendingAudio()
            message = nil
        } catch {
            message = "The temporary recording could not be removed."
        }
    }

    private func adoptNextPendingAudio() {
        if let next = try? capture.recoveredFiles().first { capture.adoptRecovered(next) }
    }

    func selectedMediaGeneration() async throws -> Int64 {
        guard let services else { throw AppServices.Error.invalidInput }
        return try await services.currentGeneration()
    }

    func savePickedMedia(_ media: PickedMedia, generation: Int64) async {
        guard pendingSelection == nil else { return }
        pendingSelection = MediaSelection(media: media, generation: generation)
        await savePendingSelectedMedia()
    }

    func savePendingSelectedMedia() async {
        guard let selection = pendingSelection, let services else { return }
        guard !saving else {
            message = "The selected media is ready to save."
            return
        }
        saving = true
        defer { saving = false }
        do {
            _ = try await services.saveMedia(selection.media.bytes, kind: selection.media.kind,
                                             captureID: selection.id, stagedGeneration: selection.generation)
        } catch StoreError.staleGeneration {
            pendingSelection = nil
            message = "The selected media could not be saved. Choose it again."
            return
        } catch {
            message = "The selected media could not be saved. Try again."
            return
        }
        pendingSelection = nil
        await refreshAfterMediaSave(services, message: "Media saved. Analysis is pending.")
    }

    func discardPendingSelectedMedia() {
        guard !saving else { return }
        pendingSelection = nil
        message = nil
    }

    func pickerFailed() {
        message = "The selected media could not be opened. Try a compatible file under 16 MB."
    }

    private func refreshAfterMediaSave(_ services: AppServices, message nextMessage: LocalizedStringKey) async {
        do {
            clearSearch()
            try await refresh(services)
            message = nextMessage
        } catch {
            message = "Saved on this device. The library could not be refreshed."
        }
    }

    func prepare(_ evidence: AppServices.Evidence) async {
        guard let services, !captureActive else { return }
        do {
            _ = try await services.prepare(evidence)
            preparation = try await services.preparations()
            tab = .preparation
        } catch {
            message = "This memory changed. Search again before adding it."
        }
    }

    private static func libraryRoot(in base: URL) -> URL {
        #if DEBUG
        if let value = UserDefaults.standard.string(forKey: "MemoedUITestStore"),
           let id = UUID(uuidString: value) {
            return base.appendingPathComponent("UITestStores", isDirectory: true)
                .appendingPathComponent(id.uuidString, isDirectory: true)
        }
        #endif
        return base.appendingPathComponent("Memoed", isDirectory: true)
    }

    func loadOlderMemories() async {
        guard let services, let cursor = nextLibraryPage, !loadingOlder, !saving else { return }
        loadingOlder = true
        let epoch = libraryViewEpoch
        defer { loadingOlder = false }
        do {
            let page = try await services.library(after: cursor)
            guard epoch == libraryViewEpoch else { return }
            let visible = Set(entries.map(\.id))
            entries.append(contentsOf: page.entries.filter { !visible.contains($0.id) })
            nextLibraryPage = page.next
        } catch {
            if epoch == libraryViewEpoch { message = "Older memories could not be opened. Try again." }
        }
    }

    private func refresh(_ services: AppServices) async throws {
        libraryViewEpoch = UUID()
        let page = try await services.library()
        entries = page.entries
        nextLibraryPage = page.next
        preparation = try await services.preparations()
    }
}
