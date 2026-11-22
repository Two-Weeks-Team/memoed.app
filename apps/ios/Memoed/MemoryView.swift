import PhotosUI
import SwiftUI
import UIKit

struct MemoryView: View {
    @Bindable var model: MemoryModel
    @State private var pickerOpen = false
    @State private var importingMedia = false
    @State private var discardAudio = false
    @State private var picked: PhotosPickerItem?

    var body: some View {
        List {
            #if DEBUG
            if model.purposeFixtureEnabled {
                Section("Sync / Cloud AI / Share") {
                    Button("Run purpose checks") { Task { await model.runPurposeFixture() } }
                        .disabled(!model.ready || model.purposeFixtureRunning)
                        .accessibilityIdentifier("purpose.fixture.run")
                    if let report = model.purposeFixtureReport {
                        Text(report.matrix).monospacedDigit()
                            .accessibilityIdentifier("purpose.fixture.matrix")
                        Text(report.protection)
                            .accessibilityIdentifier("purpose.fixture.protection")
                    } else if model.purposeFixtureFailed {
                        Text("Purpose checks failed")
                            .accessibilityIdentifier("purpose.fixture.error")
                    }
                }
            }
            #endif
            if importingMedia { ProgressView("Opening selected media") }
            if let message = model.message { Text(message).foregroundStyle(.secondary) }
            if model.capture.pending != nil {
                Section {
                    Button("Save pending recording", systemImage: "waveform") { Task { await model.savePendingAudio() } }
                        .disabled(model.saving)
                    Button("Discard temporary recording", role: .destructive) { discardAudio = true }
                        .disabled(model.saving)
                }
            }
            if model.hasPendingSelectedMedia {
                Section {
                    Button("Save selected media") { Task { await model.savePendingSelectedMedia() } }
                        .disabled(model.saving)
                    Button("Discard selection", role: .destructive) { model.discardPendingSelectedMedia() }
                        .disabled(model.saving)
                }
            }
            Section {
                TextField("Find something you remember", text: $model.query)
                    .submitLabel(.search)
                    .onSubmit { Task { await model.search() } }
                    .accessibilityIdentifier("memory.search.input")
                Button("Search", systemImage: "magnifyingglass") { Task { await model.search() } }
                    .disabled(model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !model.ready)
                    .accessibilityIdentifier("memory.search.submit")
                if model.lookup != nil || !model.query.isEmpty {
                    Button("Clear search", systemImage: "xmark.circle") { model.clearSearch() }
                        .accessibilityIdentifier("memory.search.clear")
                }
                Button("Ask a question", systemImage: "questionmark.bubble") {
                    Task { await model.submitTextQuestion() }
                }
                .disabled(!model.ready || model.questionBusy || model.captureActive ||
                          model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("memory.question.submit")
                voiceQuestionButton
                if model.questionBusy {
                    ProgressView("Saving question")
                    Button("Cancel question", action: model.cancelQuestion)
                        .accessibilityIdentifier("memory.question.cancel")
                }
                if let status = model.questionMessage {
                    Text(status)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("memory.question.status")
                } else if !model.questionBusy {
                    Text("Question analysis is unavailable on this device.")
                        .foregroundStyle(.secondary)
                }
            }
            .disabled(model.withholdsResults)
            if !model.withholdsResults, let lookup = model.lookup {
                results(lookup)
            } else if !model.withholdsResults && model.ready && model.entries.isEmpty {
                ContentUnavailableView("Your memories start here", systemImage: "tray",
                                       description: Text("Write a note you can find again when you need it."))
                    .accessibilityIdentifier("memory.empty")
            } else if !model.withholdsResults && model.ready {
                Section("On this device") {
                    ForEach(model.entries) { record in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(record.body ?? String(localized: "Awaiting analysis"))
                                .lineLimit(2)
                            HStack {
                                Text(record.kind.libraryLabel ?? record.purpose.label)
                                Text(record.recordedAt, style: .date)
                            }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            Button("View original", systemImage: "doc.text") { Task { await model.open(record) } }
                                .buttonStyle(.borderless)
                                .disabled(model.captureActive)
                        }
                    }
                    if model.nextLibraryPage != nil {
                        Button("Show older memories") { Task { await model.loadOlderMemories() } }
                            .disabled(model.loadingOlder || model.saving)
                    }
                }
            }
            if model.loading {
                ProgressView()
            } else if !model.ready {
                Button("Try opening memories again") { Task { await model.load() } }
            }
        }
        .navigationTitle("Memories")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu("Record", systemImage: "plus") {
                    Button("Record audio", systemImage: "mic") { Task { await model.startRecording() } }
                        .disabled(model.capture.pending != nil)
                        .accessibilityIdentifier("capture.start")
                    Button("Choose a photo or video", systemImage: "photo.on.rectangle") {
                        pickerOpen = true
                    }
                    .disabled(model.hasPendingSelectedMedia)
                    Button("Write a note", systemImage: "square.and.pencil") {
                        model.editor = .init(purpose: .record)
                    }
                    Button("Save a reference", systemImage: "text.quote") {
                        model.editor = .init(purpose: .reference)
                    }
                }
                .disabled(!model.ready || model.saving || model.captureActive || importingMedia)
                .accessibilityIdentifier("memory.capture")
            }
        }
        .sheet(item: $model.editor) { editor in CorrectionView(model: model, editor: editor) }
        .sheet(item: $model.opened) { item in OriginalView(model: model, item: item) }
        .sheet(item: $model.sharePreview) { preview in
            SharePreviewView(model: model, preview: preview)
        }
        .photosPicker(isPresented: $pickerOpen, selection: $picked,
                      matching: .any(of: [.images, .videos]), preferredItemEncoding: .current)
        .onChange(of: picked) { _, selected in
            guard let selected else { return }
            importingMedia = true
            Task {
                defer {
                    if picked == selected {
                        picked = nil
                        importingMedia = false
                    }
                }
                do {
                    let generation = try await model.selectedMediaGeneration()
                    let media = try await selected.loadTransferable(type: PickedMedia.self)
                    guard picked == selected else { return }
                    guard let media else {
                        model.pickerFailed()
                        return
                    }
                    await model.savePickedMedia(media, generation: generation)
                } catch {
                    if picked == selected { model.pickerFailed() }
                }
            }
        }
        .confirmationDialog("Discard this temporary recording?", isPresented: $discardAudio) {
            Button("Discard temporary recording", role: .destructive) { model.discardPendingAudio() }
            Button("Cancel", role: .cancel) { }
        }

    }

    private var voiceQuestionButton: some View {
        VoiceQuestionControl(
            isRecording: model.voiceQuestionActive,
            isEnabled: model.canUseVoiceQuestion && !importingMedia,
            onTap: model.toggleVoiceQuestion,
            onHold: model.holdVoiceQuestion,
            onCancelledHold: model.cancelHeldVoiceQuestion
        )
        .frame(minHeight: 44, alignment: .leading)
    }

    private func results(_ lookup: AppServices.Lookup) -> some View {
        Section("Search results") {
            if lookup.cards.isEmpty {
                Text("No matching memories.")
            }
            ForEach(lookup.cards) { evidence in
                VStack(alignment: .leading, spacing: 10) {
                    Text(evidence.excerpt).accessibilityIdentifier("memory.result.excerpt")
                    Text(evidence.purpose.label)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Button("View original", systemImage: "doc.text") { Task { await model.open(evidence) } }
                        .accessibilityIdentifier("memory.result.original")
                    Button("Use in preparation", systemImage: "bookmark") { Task { await model.prepare(evidence) } }
                        .accessibilityIdentifier("memory.result.prepare")
                    Button("Share excerpt", systemImage: "square.and.arrow.up") {
                        Task { await model.previewShare(evidence) }
                    }
                    .disabled(model.shareBusy || model.saving)
                    .accessibilityIdentifier("memory.result.share")
                    Button("Correct", systemImage: "pencil") {
                        Task { await model.edit(evidence) }
                    }
                    .accessibilityIdentifier("memory.result.correct")
                }
                .buttonStyle(.borderless)
                .disabled(model.captureActive)
            }
            if lookup.withoutText > 0 { Text("Some originals are awaiting analysis.") }
            if lookup.truncated { Text("Search results cover a limited set of recent memories.") }
        }
    }
}

private struct SharePreviewView: View {
    @Bindable var model: MemoryModel
    let preview: AppServices.SharePreview

    var body: some View {
        NavigationStack {
            List {
                Text(verbatim: preview.text)
                    .accessibilityIdentifier("memory.share.preview.text")
                Text("No attachments")
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("memory.share.preview.attachments")
                Button("Open share sheet", systemImage: "square.and.arrow.up") {
                    Task { await model.approveShare(preview) }
                }
                .disabled(model.shareBusy)
                .accessibilityIdentifier("memory.share.preview.confirm")
                .popover(item: $model.approvedShare, attachmentAnchor: .rect(.bounds)) { approved in
                    SystemShareSheet(approved: approved) {
                        if model.approvedShare?.id == approved.id { model.approvedShare = nil }
                    }
                    .frame(idealWidth: 400, idealHeight: 420)
                    .presentationCompactAdaptation(.sheet)
                }
            }
            .navigationTitle("Share preview")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: model.dismissSharePreview)
                        .accessibilityIdentifier("memory.share.preview.cancel")
                }
            }
        }
    }
}

private struct SystemShareSheet: UIViewControllerRepresentable {
    let approved: AppServices.ApprovedShare
    let onClose: @MainActor () -> Void

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let controller = UIActivityViewController(activityItems: approved.activityItems, applicationActivities: nil)
        controller.completionWithItemsHandler = { _, _, _, _ in onClose() }
        return controller
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}

extension AppServices.Purpose {
    var label: LocalizedStringKey {
        switch self {
        case .record: "Your record"
        case .reference: "Reference"
        case .plan: "Plan"
        }
    }
}

private extension AppServices.Kind {
    var libraryLabel: LocalizedStringKey? {
        switch self {
        case .audio: "Audio"
        case .photo: "Photo"
        case .video: "Video"
        case .note, .web: nil
        }
    }
}


// The native control lets a recognized hold cancel the button's primary action.
// Short taps and accessibility activation keep their normal button behavior.
@MainActor
private struct VoiceQuestionControl: UIViewRepresentable {
    let isRecording: Bool
    let isEnabled: Bool
    let onTap: () -> Void
    let onHold: (Bool) -> Void
    let onCancelledHold: () -> Void

    @MainActor
    final class Coordinator: NSObject {
        var control: VoiceQuestionControl

        init(_ control: VoiceQuestionControl) {
            self.control = control
        }

        @objc func tap() { control.onTap() }

        @objc func hold(_ press: UILongPressGestureRecognizer) {
            switch press.state {
            case .began: control.onHold(true)
            case .ended: control.onHold(false)
            case .cancelled: control.onCancelledHold()
            default: break
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIButton {
        let button = UIButton(configuration: .plain())
        button.contentHorizontalAlignment = .leading
        button.titleLabel?.adjustsFontForContentSizeCategory = true
        button.addTarget(context.coordinator, action: #selector(Coordinator.tap), for: .primaryActionTriggered)
        let hold = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.hold(_:)))
        hold.minimumPressDuration = 0.35
        hold.cancelsTouchesInView = true
        button.addGestureRecognizer(hold)
        button.accessibilityIdentifier = "memory.question.voice"
        button.accessibilityHint = String(localized: "Tap to start or stop. You can also press and hold.")
        return button
    }

    func updateUIView(_ button: UIButton, context: Context) {
        context.coordinator.control = self
        var style = UIButton.Configuration.plain()
        style.title = isRecording ? String(localized: "Stop voice question") : String(localized: "Ask with voice")
        style.image = UIImage(systemName: isRecording ? "stop.circle" : "mic")
        style.imagePadding = 8
        style.titleLineBreakMode = .byWordWrapping
        style.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0)
        style.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
            var attributes = attributes
            attributes.font = UIFont.preferredFont(forTextStyle: .body)
            return attributes
        }
        button.configuration = style
        button.isEnabled = isEnabled
    }
}
