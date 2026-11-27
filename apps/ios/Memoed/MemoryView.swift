import SwiftUI
import UIKit

// MARK: - Shared Real Store Sections

#if DEBUG
struct MemoryPurposeFixtureContent: View {
    let model: MemoryModel

    var body: some View {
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

struct MemoryPendingAudioActions: View {
    let model: MemoryModel
    let requestDiscard: () -> Void

    var body: some View {
        Button("Save pending recording", systemImage: "waveform") {
            Task { await model.savePendingAudio() }
        }
        .disabled(model.saving)
        Button("Discard temporary recording", role: .destructive, action: requestDiscard)
            .disabled(model.saving)
    }
}

struct MemoryPendingMediaActions: View {
    let model: MemoryModel

    var body: some View {
        Button("Save selected media", systemImage: "photo.on.rectangle") {
            Task { await model.savePendingSelectedMedia() }
        }
        .disabled(model.saving)
        Button("Discard selection", role: .destructive) {
            model.discardPendingSelectedMedia()
        }
        .disabled(model.saving)
    }
}

struct MemoryQuestionStatusView: View {
    let model: MemoryModel
    var showUnavailableNotice = false

    var body: some View {
        if model.questionBusy {
            if model.automaticAnalysisActive { ProgressView("Analysing saved original") }
            else { ProgressView("Saving question") }
            Button("Cancel question", action: model.cancelQuestion)
                .accessibilityIdentifier("memory.question.cancel")
            if model.offersCloudWithdrawal {
                Button("Withdraw cloud consent", role: .destructive, action: model.withdrawCloudConsent)
                    .accessibilityIdentifier("memory.question.withdrawCloudConsent")
                    .accessibilityValue(Text(verbatim: MemoryModel.withdrawalScopeValue(scopeReady: model.cloudScopeReady)))
            }
        }
        if !model.withholdsResults, let answer = model.questionAnswer {
            Text(verbatim: answer).textSelection(.enabled).accessibilityIdentifier("memory.question.answer")
            ForEach(model.questionEvidence) { evidence in
                Button { Task { await model.open(evidence) } } label: {
                    Label(evidence.excerpt, systemImage: "doc.text.magnifyingglass")
                }
                .accessibilityIdentifier("memory.question.original." + evidence.sourceID)
            }
        }
        if let status = model.questionMessage {
            Text(status)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("memory.question.status")
        } else if showUnavailableNotice && !model.questionBusy {
            Text("Question analysis is unavailable on this device.")
                .foregroundStyle(.secondary)
        }
    }
}

struct SharePreviewView: View {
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

extension AppServices.Kind {
    var libraryLabel: LocalizedStringKey? {
        switch self {
        case .audio: "Audio"
        case .photo: "Photo"
        case .video: "Video"
        case .note, .web: nil
        }
    }

    var symbolName: String {
        switch self {
        case .audio: "mic"
        case .photo: "photo"
        case .video: "video"
        case .note: "square.and.pencil"
        case .web: "book.closed"
        }
    }
}

// The native control lets a recognized hold cancel the button's primary action.
// Short taps and accessibility activation keep their normal button behavior.
@MainActor
struct VoiceQuestionControl: UIViewRepresentable {
    enum Style {
        case labeled
        case compactIcon
    }

    let isRecording: Bool
    let isEnabled: Bool
    var style: Style = .labeled
    var tintColor: UIColor? = nil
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
        var config = UIButton.Configuration.plain()
        let title = isRecording ? String(localized: "Stop voice question") : String(localized: "Ask with voice")
        switch style {
        case .labeled:
            button.contentHorizontalAlignment = .leading
            config.title = title
            config.image = UIImage(systemName: isRecording ? "stop.circle" : "mic")
            config.imagePadding = 8
            config.titleLineBreakMode = .byWordWrapping
            config.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0)
            config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
                var attributes = attributes
                attributes.font = UIFont.preferredFont(forTextStyle: .body)
                return attributes
            }
            if isRecording {
                config.baseForegroundColor = .systemRed
            } else if let tintColor {
                config.baseForegroundColor = tintColor
            }
            button.accessibilityLabel = nil
        case .compactIcon:
            button.contentHorizontalAlignment = .center
            config.title = nil
            let symbolConfig = UIImage.SymbolConfiguration(pointSize: 16, weight: .medium)
            config.image = UIImage(
                systemName: isRecording ? "stop.circle.fill" : "waveform.and.magnifyingglass",
                withConfiguration: symbolConfig
            )
            config.contentInsets = .zero
            config.baseForegroundColor = isRecording ? .systemRed : (tintColor ?? .tintColor)
            button.accessibilityLabel = title
        }
        button.configuration = config
        button.isEnabled = isEnabled
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UIButton, context: Context) -> CGSize? {
        switch style {
        case .compactIcon:
            return CGSize(width: 44, height: 44)
        case .labeled:
            return nil
        }
    }
}
