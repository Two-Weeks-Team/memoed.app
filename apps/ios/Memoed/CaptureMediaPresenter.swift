import AVFoundation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

enum CaptureMediaAction: String, Identifiable, Hashable, Sendable {
    case photo
    case video
    case library

    var id: String { rawValue }
}

enum CaptureCameraMode: String, Identifiable, Hashable, Sendable {
    case photo
    case video

    var id: String { rawValue }
}

enum CaptureCameraRecovery: Identifiable, Equatable, Sendable {
    case cameraUnavailable(CaptureCameraMode)
    case cameraDenied(CaptureCameraMode)
    case cameraRestricted(CaptureCameraMode)
    case microphoneDeniedForVideo
    case microphoneRestrictedForVideo
    case captureTooLarge(CaptureCameraMode)
    case captureFailed(CaptureCameraMode)

    var id: String {
        switch self {
        case .cameraUnavailable(let mode): "cameraUnavailable.\(mode.rawValue)"
        case .cameraDenied(let mode): "cameraDenied.\(mode.rawValue)"
        case .cameraRestricted(let mode): "cameraRestricted.\(mode.rawValue)"
        case .microphoneDeniedForVideo: "microphoneDenied.video"
        case .microphoneRestrictedForVideo: "microphoneRestricted.video"
        case .captureTooLarge(let mode): "captureTooLarge.\(mode.rawValue)"
        case .captureFailed(let mode): "captureFailed.\(mode.rawValue)"
        }
    }

    var mode: CaptureCameraMode {
        switch self {
        case .cameraUnavailable(let mode),
             .cameraDenied(let mode),
             .cameraRestricted(let mode),
             .captureTooLarge(let mode),
             .captureFailed(let mode):
            mode
        case .microphoneDeniedForVideo, .microphoneRestrictedForVideo:
            .video
        }
    }
}

enum CaptureCameraResolution: Equatable, Sendable {
    case presentCamera(CaptureCameraMode, muteAudio: Bool = false)
    case recovery(CaptureCameraRecovery)
}

@MainActor
struct CaptureMediaEnvironment {
    var isCameraAvailable: (CaptureCameraMode) -> Bool
    var cameraAuthorizationStatus: () -> AVAuthorizationStatus
    var requestCameraAccess: () async -> Bool
    var hasMicrophoneHardware: () -> Bool
    var microphoneAuthorizationStatus: () -> AVAuthorizationStatus
    var requestMicrophoneAccess: () async -> Bool

    static let live = Self(
        isCameraAvailable: { mode in
            #if targetEnvironment(simulator)
            return false
            #else
            guard UIImagePickerController.isSourceTypeAvailable(.camera),
                  AVCaptureDevice.default(for: .video) != nil else { return false }
            let types = UIImagePickerController.availableMediaTypes(for: .camera) ?? []
            switch mode {
            case .photo:
                return types.contains(UTType.image.identifier)
            case .video:
                return types.contains(UTType.movie.identifier)
            }
            #endif
        },
        cameraAuthorizationStatus: { AVCaptureDevice.authorizationStatus(for: .video) },
        requestCameraAccess: { await AVCaptureDevice.requestAccess(for: .video) },
        hasMicrophoneHardware: { AVCaptureDevice.default(for: .audio) != nil },
        microphoneAuthorizationStatus: { AVCaptureDevice.authorizationStatus(for: .audio) },
        requestMicrophoneAccess: { await AVCaptureDevice.requestAccess(for: .audio) }
    )

    func resolveCameraEntry(
        for mode: CaptureCameraMode,
        allowVideoWithoutSound: Bool = false
    ) async throws -> CaptureCameraResolution {
        guard isCameraAvailable(mode) else {
            return .recovery(.cameraUnavailable(mode))
        }

        switch cameraAuthorizationStatus() {
        case .authorized:
            break
        case .notDetermined:
            let granted = await requestCameraAccess()
            try Task.checkCancellation()
            guard granted else {
                return .recovery(.cameraDenied(mode))
            }
        case .denied:
            return .recovery(.cameraDenied(mode))
        case .restricted:
            return .recovery(.cameraRestricted(mode))
        @unknown default:
            return .recovery(.cameraUnavailable(mode))
        }

        guard mode == .video else {
            return .presentCamera(.photo, muteAudio: false)
        }
        guard !allowVideoWithoutSound else {
            return .presentCamera(.video, muteAudio: true)
        }
        guard hasMicrophoneHardware() else {
            return .recovery(.microphoneRestrictedForVideo)
        }

        switch microphoneAuthorizationStatus() {
        case .authorized:
            return .presentCamera(.video, muteAudio: false)
        case .notDetermined:
            let granted = await requestMicrophoneAccess()
            try Task.checkCancellation()
            return granted ? .presentCamera(.video, muteAudio: false) : .recovery(.microphoneDeniedForVideo)
        case .denied:
            return .recovery(.microphoneDeniedForVideo)
        case .restricted:
            return .recovery(.microphoneRestrictedForVideo)
        @unknown default:
            return .recovery(.microphoneRestrictedForVideo)
        }
    }
}

extension View {
    func captureMediaPicker(
        action: Binding<CaptureMediaAction?>,
        model: MemoryModel
    ) -> some View {
        modifier(CaptureMediaPresenterModifier(action: action, model: model, environment: .live))
    }
}

private struct CaptureCameraPresentation: Identifiable, Equatable, Sendable {
    let mode: CaptureCameraMode
    let muteAudio: Bool

    var id: String { "\(mode.rawValue).\(muteAudio ? "silent" : "audio")" }
}

private enum CaptureLibraryScope: Equatable {
    case any
    case images
    case videos

    var filter: PHPickerFilter {
        switch self {
        case .any: .any(of: [.images, .videos])
        case .images: .images
        case .videos: .videos
        }
    }

    func accepts(_ kind: AppServices.Kind) -> Bool {
        switch self {
        case .any: kind == .photo || kind == .video
        case .images: kind == .photo
        case .videos: kind == .video
        }
    }
}

private enum CaptureRecoveryTransition {
    case openLibrary(CaptureLibraryScope)
    case openVideoWithoutSound
    case retryCamera(CaptureCameraMode, allowVideoWithoutSound: Bool)
}

private enum CaptureProcessingKind {
    case library
    case photo
    case video

    var label: LocalizedStringKey {
        switch self {
        case .library: "Opening selected media"
        case .photo: "Preparing captured photo"
        case .video: "Preparing captured video"
        }
    }
}

private struct CaptureMediaPresenterModifier: ViewModifier {
    @Binding var action: CaptureMediaAction?
    let model: MemoryModel
    let environment: CaptureMediaEnvironment

    @Environment(\.scenePhase) private var scenePhase

    @State private var sessionID = UUID()
    @State private var cameraPresentation: CaptureCameraPresentation?
    @State private var cameraDismissing = false
    @State private var lastVideoMuteRequest = false
    @State private var recovery: CaptureCameraRecovery?
    @State private var pendingRecoveryAfterCamera: CaptureCameraRecovery?
    @State private var pendingRecoveryTransition: CaptureRecoveryTransition?
    @State private var libraryPickerPresented = false
    @State private var libraryScope: CaptureLibraryScope = .any
    @State private var expectingLibrarySelection = false
    @State private var pickedItem: PhotosPickerItem?
    @State private var processingKind: CaptureProcessingKind?
    @State private var clearingActionInternally = false
    @State private var permissionTask: Task<Void, Never>?
    @State private var processingTask: Task<Void, Never>?
    @State private var pickerDismissTask: Task<Void, Never>?

    private var isBusy: Bool {
        processingKind != nil || permissionTask != nil || cameraPresentation != nil || cameraDismissing
            || recovery != nil || libraryPickerPresented
    }

    func body(content: Content) -> some View {
        content
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if let processingKind {
                    CaptureMediaProgressBar(label: processingKind.label) {
                        cancelAllWorkAndReset()
                    }
                }
            }
            .onAppear {
                CaptureCoordinator.removeAbandonedCaptureFiles()
                if let pendingAction = action, !isBusy {
                    startAction(pendingAction)
                }
            }
            .onDisappear {
                cancelAllWorkAndReset()
            }
            .onChange(of: action) { _, nextAction in
                if let nextAction {
                    clearingActionInternally = false
                    startAction(nextAction)
                } else if clearingActionInternally {
                    clearingActionInternally = false
                } else {
                    cancelAllWorkAndReset(clearBinding: false)
                }
            }
            .onChange(of: scenePhase) { _, phase in
                handleScenePhaseChange(phase)
            }
            .fullScreenCover(item: $cameraPresentation, onDismiss: handleCameraDismiss) { presentation in
                NativeCameraPicker(mode: presentation.mode) { result in
                    handleCameraResult(result, presentation: presentation)
                }
                .ignoresSafeArea()
            }
            .sheet(item: $recovery, onDismiss: handleRecoveryDismiss) { state in
                CaptureMediaRecoverySheet(
                    recovery: state,
                    onContinueWithoutSound: {
                        pendingRecoveryTransition = .openVideoWithoutSound
                        recovery = nil
                    },
                    onChooseFromLibrary: {
                        let scope: CaptureLibraryScope = state.mode == .photo ? .images : .videos
                        pendingRecoveryTransition = .openLibrary(scope)
                        recovery = nil
                    },
                    onRetry: {
                        let preserveSilent: Bool
                        switch state {
                        case .captureTooLarge(.video), .captureFailed(.video):
                            preserveSilent = lastVideoMuteRequest
                        default:
                            preserveSilent = false
                        }
                        pendingRecoveryTransition = .retryCamera(state.mode, allowVideoWithoutSound: preserveSilent)
                        recovery = nil
                    },
                    onCancel: {
                        pendingRecoveryTransition = nil
                        recovery = nil
                    }
                )
            }
            .photosPicker(
                isPresented: $libraryPickerPresented,
                selection: $pickedItem,
                matching: libraryScope.filter,
                preferredItemEncoding: .current
            )
            .onChange(of: libraryPickerPresented) { wasPresented, isPresented in
                if wasPresented && !isPresented {
                    scheduleLibraryDismissCheck()
                }
            }
            .onChange(of: pickedItem) { _, selected in
                guard let selected else { return }
                handleLibrarySelection(selected)
            }
    }

    private var canStartMediaFlow: Bool {
        model.ready && !model.saving && !model.captureActive && !model.hasPendingSelectedMedia
            && scenePhase == .active
    }

    private var canAcceptCameraPresentation: Bool {
        model.ready && !model.saving && !model.captureActive && !model.hasPendingSelectedMedia
    }

    private func startAction(_ requested: CaptureMediaAction) {
        guard canStartMediaFlow, !isBusy else {
            if !isBusy { clearActionBindingInternally() }
            return
        }
        CaptureCoordinator.removeAbandonedCaptureFiles()
        sessionID = UUID()
        lastVideoMuteRequest = false
        pendingRecoveryAfterCamera = nil
        pendingRecoveryTransition = nil

        switch requested {
        case .photo:
            beginCameraResolution(for: .photo, allowVideoWithoutSound: false)
        case .video:
            beginCameraResolution(for: .video, allowVideoWithoutSound: false)
        case .library:
            openLibraryPicker(scope: .any)
        }
    }

    private func beginCameraResolution(for mode: CaptureCameraMode, allowVideoWithoutSound: Bool) {
        guard canStartMediaFlow else {
            cancelAllWorkAndReset()
            return
        }
        permissionTask?.cancel()
        let currentSession = sessionID
        permissionTask = Task { @MainActor in
            defer {
                if sessionID == currentSession {
                    permissionTask = nil
                }
            }
            do {
                let resolution = try await environment.resolveCameraEntry(
                    for: mode,
                    allowVideoWithoutSound: allowVideoWithoutSound
                )
                guard sessionID == currentSession, !Task.isCancelled else { return }
                guard scenePhase != .background, canAcceptCameraPresentation else {
                    cancelAllWorkAndReset()
                    return
                }
                switch resolution {
                case .presentCamera(let resolvedMode, let muteAudio):
                    lastVideoMuteRequest = resolvedMode == .video && muteAudio
                    cameraPresentation = CaptureCameraPresentation(mode: resolvedMode, muteAudio: muteAudio)
                case .recovery(let recoveryState):
                    recovery = recoveryState
                }
            } catch is CancellationError {
                return
            } catch {
                guard sessionID == currentSession else { return }
                recovery = .cameraUnavailable(mode)
            }
        }
    }

    private func openLibraryPicker(scope: CaptureLibraryScope) {
        guard canAcceptCameraPresentation else {
            cancelAllWorkAndReset()
            return
        }
        pickerDismissTask?.cancel()
        pickerDismissTask = nil
        pickedItem = nil
        libraryScope = scope
        expectingLibrarySelection = true
        libraryPickerPresented = true
    }

    private func scheduleLibraryDismissCheck() {
        guard expectingLibrarySelection, pickedItem == nil, processingKind == nil else { return }
        clearActionBindingInternally()
        let currentSession = sessionID
        pickerDismissTask?.cancel()
        pickerDismissTask = Task { @MainActor in
            defer {
                if sessionID == currentSession {
                    pickerDismissTask = nil
                }
            }
            // Keep accepting a PhotosPicker selection that arrives on the next turn after dismissal.
            try? await Task.sleep(for: .milliseconds(750))
            guard sessionID == currentSession, !Task.isCancelled else { return }
            if !libraryPickerPresented && pickedItem == nil && processingKind == nil {
                expectingLibrarySelection = false
                libraryScope = .any
            }
        }
    }

    private func clearActionBindingInternally() {
        guard action != nil else { return }
        clearingActionInternally = true
        action = nil
    }

    private func handleLibrarySelection(_ selected: PhotosPickerItem) {
        pickerDismissTask?.cancel()
        pickerDismissTask = nil

        guard expectingLibrarySelection, processingTask == nil else {
            pickedItem = nil
            return
        }
        expectingLibrarySelection = false
        let currentSession = sessionID
        let activeScope = libraryScope
        processingKind = .library

        processingTask = Task { @MainActor in
            defer {
                pickedItem = nil
                if sessionID == currentSession {
                    processingKind = nil
                    processingTask = nil
                }
            }
            do {
                let generation = try await model.selectedMediaGeneration()
                let media = try await selected.loadTransferable(type: PickedMedia.self)
                guard sessionID == currentSession, !Task.isCancelled else { return }
                guard let media, activeScope.accepts(media.kind) else {
                    model.pickerFailed()
                    clearActionBindingInternally()
                    return
                }
                guard !model.hasPendingSelectedMedia else {
                    clearActionBindingInternally()
                    return
                }
                // Stop offering a Cancel button once persistence to the protected store begins.
                processingKind = nil
                pendingRecoveryAfterCamera = nil
                await model.savePickedMedia(media, generation: generation)
                if sessionID == currentSession {
                    clearActionBindingInternally()
                }
            } catch is CancellationError {
                return
            } catch {
                if sessionID == currentSession {
                    model.pickerFailed()
                    clearActionBindingInternally()
                }
            }
        }
    }

    private func handleCameraResult(
        _ result: NativeCameraCaptureResult,
        presentation: CaptureCameraPresentation
    ) {
        let currentSession = sessionID
        if cameraPresentation != nil {
            cameraDismissing = true
            cameraPresentation = nil
        }

        switch result {
        case .cancelled:
            if sessionID == currentSession, !cameraDismissing {
                clearActionBindingInternally()
            }

        case .failed:
            presentCameraRecovery(.captureFailed(presentation.mode))

        case .photo(let image, let metadataData, let imageURL):
            guard presentation.mode == .photo else {
                presentCameraRecovery(.captureFailed(presentation.mode))
                return
            }
            processingKind = .photo
            processingTask?.cancel()
            processingTask = Task { @MainActor in
                defer {
                    if sessionID == currentSession {
                        processingKind = nil
                        processingTask = nil
                    }
                }
                do {
                    let generation = try await model.selectedMediaGeneration()
                    let work = Task.detached(priority: .userInitiated) {
                        try CaptureCoordinator.prepareCapturedPhoto(
                            image: image,
                            metadataData: metadataData,
                            imageURL: imageURL
                        )
                    }
                    let media = try await withTaskCancellationHandler {
                        try await work.value
                    } onCancel: {
                        work.cancel()
                    }
                    guard sessionID == currentSession, !Task.isCancelled else { return }
                    guard !model.hasPendingSelectedMedia else {
                        if !cameraDismissing { clearActionBindingInternally() }
                        return
                    }
                    // Hide presenter cancel before committing so retry/cancel cannot race a committed record.
                    processingKind = nil
                    pendingRecoveryAfterCamera = nil
                    await model.savePickedMedia(media, generation: generation)
                    if sessionID == currentSession, !cameraDismissing {
                        clearActionBindingInternally()
                    }
                } catch is CancellationError {
                    return
                } catch CaptureCoordinator.CaptureError.tooLarge {
                    if sessionID == currentSession {
                        presentCameraRecovery(.captureTooLarge(.photo))
                    }
                } catch {
                    if sessionID == currentSession {
                        presentCameraRecovery(.captureFailed(.photo))
                    }
                }
            }

        case .video(let movieURL):
            guard presentation.mode == .video else {
                CaptureCoordinator.removeTemporaryCameraVideoIfOwned(movieURL)
                presentCameraRecovery(.captureFailed(presentation.mode))
                return
            }
            let shouldMuteAudio = presentation.muteAudio
            processingKind = .video
            processingTask?.cancel()
            processingTask = Task { @MainActor in
                defer {
                    CaptureCoordinator.removeTemporaryCameraVideoIfOwned(movieURL)
                    if sessionID == currentSession {
                        processingKind = nil
                        processingTask = nil
                    }
                }
                do {
                    let generation = try await model.selectedMediaGeneration()
                    let work = Task.detached(priority: .userInitiated) {
                        try await CaptureCoordinator.prepareCapturedVideo(
                            at: movieURL,
                            muteAudio: shouldMuteAudio
                        )
                    }
                    let media = try await withTaskCancellationHandler {
                        try await work.value
                    } onCancel: {
                        work.cancel()
                    }
                    guard sessionID == currentSession, !Task.isCancelled else { return }
                    guard !model.hasPendingSelectedMedia else {
                        if !cameraDismissing { clearActionBindingInternally() }
                        return
                    }
                    // Hide presenter cancel before committing so retry/cancel cannot race a committed record.
                    processingKind = nil
                    pendingRecoveryAfterCamera = nil
                    await model.savePickedMedia(media, generation: generation)
                    if sessionID == currentSession, !cameraDismissing {
                        clearActionBindingInternally()
                    }
                } catch is CancellationError {
                    return
                } catch CaptureCoordinator.CaptureError.tooLarge {
                    if sessionID == currentSession {
                        presentCameraRecovery(.captureTooLarge(.video))
                    }
                } catch {
                    if sessionID == currentSession {
                        presentCameraRecovery(.captureFailed(.video))
                    }
                }
            }
        }
    }

    private func presentCameraRecovery(_ state: CaptureCameraRecovery) {
        if cameraPresentation != nil {
            pendingRecoveryAfterCamera = state
            cameraDismissing = true
            cameraPresentation = nil
        } else if cameraDismissing {
            pendingRecoveryAfterCamera = state
        } else {
            recovery = state
        }
    }

    private func handleCameraDismiss() {
        cameraDismissing = false
        if let queued = pendingRecoveryAfterCamera {
            pendingRecoveryAfterCamera = nil
            recovery = queued
            return
        }
        if processingKind == nil && processingTask == nil && recovery == nil
            && !libraryPickerPresented && permissionTask == nil {
            clearActionBindingInternally()
        }
    }

    private func handleRecoveryDismiss() {
        let transition = pendingRecoveryTransition
        pendingRecoveryTransition = nil

        // Never start a retry or fallback while a save or pending media selection is active.
        guard canAcceptCameraPresentation else {
            cancelAllWorkAndReset()
            return
        }

        switch transition {
        case .openLibrary(let scope):
            openLibraryPicker(scope: scope)
        case .openVideoWithoutSound:
            beginCameraResolution(for: .video, allowVideoWithoutSound: true)
        case .retryCamera(let mode, let allowWithoutSound):
            beginCameraResolution(for: mode, allowVideoWithoutSound: allowWithoutSound)
        case nil:
            if cameraPresentation == nil && !cameraDismissing && !libraryPickerPresented
                && processingKind == nil && processingTask == nil && permissionTask == nil {
                clearActionBindingInternally()
            }
        }
    }

    private func handleScenePhaseChange(_ phase: ScenePhase) {
        guard phase == .background else { return }
        // Keep a static recovery sheet intact so returning from Settings lets the user retry.
        let keepRecoverySheet = recovery != nil && cameraPresentation == nil && !cameraDismissing
            && processingTask == nil && permissionTask == nil
        guard !keepRecoverySheet else { return }
        cancelAllWorkAndReset()
    }

    private func cancelAllWorkAndReset(clearBinding: Bool = true) {
        sessionID = UUID()
        permissionTask?.cancel()
        permissionTask = nil
        processingTask?.cancel()
        processingTask = nil
        pickerDismissTask?.cancel()
        pickerDismissTask = nil
        if cameraPresentation != nil {
            cameraDismissing = true
            cameraPresentation = nil
        }
        lastVideoMuteRequest = false
        recovery = nil
        pendingRecoveryAfterCamera = nil
        pendingRecoveryTransition = nil
        libraryPickerPresented = false
        expectingLibrarySelection = false
        pickedItem = nil
        processingKind = nil
        libraryScope = .any
        if clearBinding {
            clearActionBindingInternally()
        }
    }
}

private enum NativeCameraCaptureResult: Sendable {
    case photo(image: UIImage?, metadataData: Data?, imageURL: URL?)
    case video(url: URL)
    case cancelled
    case failed
}

private struct NativeCameraPicker: UIViewControllerRepresentable {
    let mode: CaptureCameraMode
    let onFinish: @MainActor (NativeCameraCaptureResult) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(mode: mode, onFinish: onFinish)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        picker.allowsEditing = false

        switch mode {
        case .photo:
            picker.mediaTypes = [UTType.image.identifier]
            picker.cameraCaptureMode = .photo
        case .video:
            picker.mediaTypes = [UTType.movie.identifier]
            picker.cameraCaptureMode = .video
            picker.videoQuality = .typeMedium
            picker.videoMaximumDuration = CaptureCoordinator.maxVideoCaptureDuration
        }
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    static func dismantleUIViewController(_ uiViewController: UIImagePickerController, coordinator: Coordinator) {
        uiViewController.delegate = nil
    }

    @MainActor
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let mode: CaptureCameraMode
        private let onFinish: @MainActor (NativeCameraCaptureResult) -> Void
        private var finished = false

        init(mode: CaptureCameraMode, onFinish: @escaping @MainActor (NativeCameraCaptureResult) -> Void) {
            self.mode = mode
            self.onFinish = onFinish
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            deliver(.cancelled)
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            switch mode {
            case .photo:
                let image = info[.originalImage] as? UIImage
                let imageURL = info[.imageURL] as? URL
                let metadataData = CaptureCoordinator.sanitizePhotoMetadata(info[.mediaMetadata] as? [AnyHashable: Any])
                if image != nil || imageURL != nil {
                    deliver(.photo(image: image, metadataData: metadataData, imageURL: imageURL))
                } else {
                    deliver(.failed)
                }

            case .video:
                if let movieURL = info[.mediaURL] as? URL {
                    deliver(.video(url: movieURL))
                } else {
                    deliver(.failed)
                }
            }
        }

        private func deliver(_ result: NativeCameraCaptureResult) {
            guard !finished else { return }
            finished = true
            onFinish(result)
        }
    }
}

private struct CaptureMediaProgressBar: View {
    let label: LocalizedStringKey
    let onCancel: () -> Void

    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        HStack(spacing: 12) {
            ProgressView()
                .tint(MemoedStyle.accent)
            Text(label)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(MemoedStyle.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            Button("Cancel", action: onCancel)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .frame(minHeight: 44)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(MemoedStyle.surface)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(contrast == .increased ? MemoedStyle.ink : MemoedStyle.line)
                .frame(height: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("capture.media.progress")
    }
}

private struct CaptureMediaRecoverySheet: View {
    let recovery: CaptureCameraRecovery
    let onContinueWithoutSound: () -> Void
    let onChooseFromLibrary: () -> Void
    let onRetry: () -> Void
    let onCancel: () -> Void

    @Environment(\.openURL) private var openURL
    @Environment(\.colorSchemeContrast) private var contrast

    private var borderColor: Color {
        contrast == .increased ? MemoedStyle.ink : MemoedStyle.line
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Image(systemName: iconName)
                        .font(.title2.weight(.medium))
                        .foregroundStyle(MemoedStyle.ink)
                        .frame(width: 52, height: 52)
                        .background(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .fill(MemoedStyle.surface)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 14, style: .continuous)
                                .strokeBorder(borderColor, lineWidth: 1)
                        )
                        .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: 8) {
                        Text(titleText)
                            .font(.title3.weight(.bold))
                            .foregroundStyle(MemoedStyle.ink)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.isHeader)
                            .accessibilityIdentifier("capture.media.recovery.title")

                        Text(messageText)
                            .font(.body)
                            .foregroundStyle(MemoedStyle.muted)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("capture.media.recovery.message")
                    }

                    VStack(spacing: 10) {
                        if showsContinueWithoutSound {
                            primaryButton("Record video without sound", action: onContinueWithoutSound)
                                .accessibilityIdentifier("capture.media.recovery.continueWithoutSound")
                        }

                        if showsOpenSettings, let settingsURL = URL(string: UIApplication.openSettingsURLString) {
                            if showsContinueWithoutSound {
                                secondaryButton("Open Settings") { openURL(settingsURL) }
                                    .accessibilityIdentifier("capture.media.recovery.openSettings")
                            } else {
                                primaryButton("Open Settings") { openURL(settingsURL) }
                                    .accessibilityIdentifier("capture.media.recovery.openSettings")
                            }
                        }

                        if !showsContinueWithoutSound && !showsOpenSettings && !showsRetryPrimary {
                            primaryButton("Choose from library", action: onChooseFromLibrary)
                                .accessibilityIdentifier("capture.media.recovery.chooseLibrary")
                        } else {
                            if showsRetryPrimary {
                                primaryButton("Try again", action: onRetry)
                                    .accessibilityIdentifier("capture.media.recovery.retry")
                            }
                            accentButton("Choose from library", action: onChooseFromLibrary)
                                .accessibilityIdentifier("capture.media.recovery.chooseLibrary")
                        }

                        if showsRetrySecondary {
                            secondaryButton("Try again", action: onRetry)
                                .accessibilityIdentifier("capture.media.recovery.retry")
                        }

                        Button(action: onCancel) {
                            Text("Cancel")
                                .font(.body)
                                .foregroundStyle(MemoedStyle.muted)
                                .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        .accessibilityIdentifier("capture.media.recovery.cancel")
                    }
                    .padding(.top, 4)
                }
                .frame(maxWidth: 520, alignment: .leading)
                .padding(.horizontal, 22)
                .padding(.vertical, 24)
                .frame(maxWidth: .infinity, alignment: .center)
            }
            .background(MemoedStyle.paper.ignoresSafeArea())
            .navigationTitle(navigationTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("capture.media.recovery")
    }

    private var navigationTitle: LocalizedStringKey {
        recovery.mode == .photo ? "Photo" : "Video"
    }

    private var iconName: String {
        switch recovery {
        case .cameraUnavailable(.photo), .cameraDenied(.photo), .cameraRestricted(.photo):
            "camera.fill"
        case .cameraUnavailable(.video), .cameraDenied(.video), .cameraRestricted(.video):
            "video.slash"
        case .microphoneDeniedForVideo, .microphoneRestrictedForVideo:
            "mic.slash"
        case .captureTooLarge, .captureFailed:
            "exclamationmark.triangle"
        }
    }

    private var titleText: LocalizedStringKey {
        switch recovery {
        case .cameraUnavailable:
            "Camera is unavailable"
        case .cameraDenied:
            "Camera access is off"
        case .cameraRestricted:
            "Camera access is restricted"
        case .microphoneDeniedForVideo:
            "Microphone access is off"
        case .microphoneRestrictedForVideo:
            "Microphone access is restricted"
        case .captureTooLarge(.photo):
            "Captured photo is too large"
        case .captureTooLarge(.video):
            "Captured video is too large"
        case .captureFailed:
            "Could not save captured media"
        }
    }

    private var messageText: LocalizedStringKey {
        switch recovery {
        case .cameraUnavailable(.photo):
            "This device cannot take a photo right now. You can choose an existing photo from your library instead."
        case .cameraUnavailable(.video):
            "This device cannot record a video right now. You can choose an existing video from your library instead."
        case .cameraDenied(.photo):
            "Allow camera access in Settings to take a photo, or choose a photo from your library."
        case .cameraDenied(.video):
            "Allow camera access in Settings to record a video, or choose a video from your library."
        case .cameraRestricted:
            "Camera capture is restricted on this device. You can choose media from your library instead."
        case .microphoneDeniedForVideo:
            "Video recordings need microphone access to capture sound. You can enable it in Settings, record video without sound, or choose a video from your library."
        case .microphoneRestrictedForVideo:
            "Microphone access is restricted on this device. You can record video without sound or choose a video from your library."
        case .captureTooLarge(.photo):
            "The captured photo exceeds 16 MB. Try taking another photo or choose one from your library."
        case .captureTooLarge(.video):
            "The captured video exceeds 16 MB. Record a shorter video or choose one from your library."
        case .captureFailed(.photo):
            "The captured photo could not be saved on this device. Try again or choose a photo from your library."
        case .captureFailed(.video):
            "The captured video could not be saved on this device. Try again or choose a video from your library."
        }
    }

    private var showsContinueWithoutSound: Bool {
        switch recovery {
        case .microphoneDeniedForVideo, .microphoneRestrictedForVideo: true
        default: false
        }
    }

    private var showsOpenSettings: Bool {
        switch recovery {
        case .cameraDenied, .microphoneDeniedForVideo: true
        default: false
        }
    }

    private var showsRetryPrimary: Bool {
        switch recovery {
        case .captureTooLarge, .captureFailed: true
        default: false
        }
    }

    private var showsRetrySecondary: Bool {
        switch recovery {
        case .cameraDenied, .microphoneDeniedForVideo: true
        default: false
        }
    }

    private func primaryButton(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundStyle(MemoedStyle.paper)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 50)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(MemoedStyle.ink)
                )
        }
    }

    private func secondaryButton(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.body.weight(.medium))
                .foregroundStyle(MemoedStyle.ink)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(MemoedStyle.surface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: 1)
                )
        }
    }

    private func accentButton(_ title: LocalizedStringKey, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.body.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, minHeight: 48)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(MemoedStyle.surface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(MemoedStyle.accent.opacity(contrast == .increased ? 1.0 : 0.45), lineWidth: 1)
                )
        }
    }
}
