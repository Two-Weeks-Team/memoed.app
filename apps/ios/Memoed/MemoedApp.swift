import AVFoundation
import MemoedStore
import Network
import SwiftUI
import os

extension AppServices.SearchScope {
    var title: LocalizedStringKey {
        switch self {
        case .all: "All records"
        case .mine: "My records"
        case .saved: "Saved reading"
        }
    }
}

@main
struct MemoedApp: App {
    @State private var model = MemoryModel()
    @AppStorage(MemoedStyle.largerReadingTextKey) private var largerReadingText = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            TabView(selection: $model.tab) {
                Tab("Capture", systemImage: "plus.circle", value: MemoryModel.Tab.capture) {
                    NavigationStack { CaptureHomeView(model: model) }
                }
                Tab("Memories", systemImage: "rectangle.stack", value: MemoryModel.Tab.memory) {
                    NavigationStack { MemoryFeedView(model: model) }
                }
                Tab("Preparation", systemImage: "bookmark", value: MemoryModel.Tab.preparation) {
                    NavigationStack { PreparationView(model: model) }
                }
                .badge(model.preparationReviewCount)
            }
            .tint(MemoedStyle.accent)
            .sheet(item: $model.editor) { editor in CorrectionView(model: model, editor: editor) }
            .sheet(item: $model.opened) { item in OriginalView(model: model, item: item) }
            .sheet(item: $model.sharePreview) { preview in SharePreviewView(model: model, preview: preview) }
            .dynamicTypeSize((largerReadingText ? DynamicTypeSize.xLarge : .xSmall)...)
            .safeAreaInset(edge: .top, spacing: 0) {
                VStack(spacing: 0) {
                    connectionBanner
                    #if DEBUG
                    if model.reconnectFixtureEnabled && model.ready && !model.reconnectFixtureComplete {
                        reconnectFixtureControls
                    }
                    #endif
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
            }
            .task { await model.load() }
            .task { await monitorConnectivity() }
            .onChange(of: scenePhase) { _, phase in
                model.automaticMediaSceneChanged(phase == .active)
                if phase == .active { Task { await model.automaticMediaPreferencesChanged() } }
                if phase == .background {
                    model.dismissSharePreview()
                    model.hideQuestionAnswer()
                    model.cancelQuestion()
                }
                if phase != .active && model.capture.isRecording {
                    Task { await model.stopRecording() }
                }
                if phase != .active && (model.voiceCapture.isRecording || phase == .background) {
                    model.discardInterruptedVoiceQuestion()
                }
            }
            .confirmationDialog("Automatically analyse new photos and recordings?", isPresented: $model.confirmAutomaticMediaAnalysis, titleVisibility: .visible) {
                Button("Allow automatic media analysis") { Task { await model.chooseAutomaticMediaAnalysis(true) } }
                Button("Keep on this device", role: .cancel) { Task { await model.chooseAutomaticMediaAnalysis(false) } }
            } message: {
                Text("This saved item and future new photos and recordings will be sent to Google Cloud AI for text extraction, with minimal request-control records on the server. Existing library items will not be uploaded. Originals stay on this device. Turn off or withdraw automatic analysis in Settings. Questions, matching text, sync and sharing are separate permissions.")
            }
            .onReceive(NotificationCenter.default.publisher(for: UserDefaults.didChangeNotification)) { _ in
                Task { await model.automaticMediaPreferencesChanged() }
            }
            .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { event in
                if event.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt == AVAudioSession.InterruptionType.began.rawValue {
                    if model.capture.isRecording { Task { await model.stopRecording() } }
                    model.discardInterruptedVoiceQuestion()
                }
            }
        }
    }

    @ViewBuilder
    private var connectionBanner: some View {
        if let status = model.connectionStatus {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(status).accessibilityIdentifier("connection.status")
                    if model.isOffline, let checked = model.lastStoreCheck {
                        Text("Last checked on this device \(checked.formatted(date: .abbreviated, time: .shortened))")
                            .font(.footnote)
                            .accessibilityIdentifier("connection.lastChecked")
                    }
                }
                Spacer()
                if model.connectionNeedsRetry {
                    Button("Try again", action: model.revalidateAfterReconnect)
                        .accessibilityIdentifier("connection.retry")
                }
            }
            .padding(.horizontal)
            .padding(.vertical, 8)
            .background(.bar)
        }
    }

    private func monitorConnectivity() async {
        #if DEBUG
        guard !model.reconnectFixtureEnabled else { return }
        #endif
        let monitor = NWPathMonitor()
        let (changes, updates) = AsyncStream<Bool>.makeStream()
        monitor.pathUpdateHandler = { updates.yield($0.status == .satisfied) }
        monitor.start(queue: DispatchQueue(label: "memoed.connectivity"))
        defer { monitor.cancel() }
        for await connected in changes { model.connectivityChanged(connected) }
    }

    #if DEBUG
    private var reconnectFixtureControls: some View {
        HStack {
            Button("Disconnect") {
                if !model.applyingReconnectFixture { model.connectivityChanged(false) }
            }
                .disabled(model.applyingReconnectFixture)
                .accessibilityIdentifier("connection.fixture.disconnect")
            Button("Reconnect") { model.connectivityChanged(true) }
                .accessibilityIdentifier("connection.fixture.reconnect")
            Button("Reject") { model.deliverReconnectFixture(confirmed: false) }
                .accessibilityIdentifier("connection.fixture.reject")
            Button("Apply") { model.deliverReconnectFixture(confirmed: true) }
                .accessibilityIdentifier("connection.fixture.deliver")
        }
        .buttonStyle(.bordered)
    }
    #endif
}

@MainActor
@Observable
final class MemoryModel {
    enum Tab: Hashable { case capture, memory, preparation }
    private enum ConnectionPhase { case available, offline, checking, failed }
    private let questionRoute: AppServices.QuestionRouteProvider?
    private let localQuestionRoute: AppServices.QuestionRouteProvider?
    private let storeRoot: URL?
    nonisolated static let automaticMediaConsentKey = "memoed.automaticMediaAnalysis"
    private let readAutomaticMediaConsent: @Sendable () -> Bool?
    private let writeAutomaticMediaConsent: @MainActor (Bool) -> Void
    private let automaticMediaRevocations = OSAllocatedUnfairLock(initialState: UInt64(0))
    #if DEBUG
    // A deterministic suspension at the existing post-save boundary for consent-race tests.
    var mediaSaveCheckpointForTesting: (@MainActor () async -> Void)?
    #endif

    init(questionRoute: AppServices.QuestionRouteProvider? = IOSCloudQuestions.defaultRoute,
         localQuestionRoute: AppServices.QuestionRouteProvider? = IOSLocalQuestions.defaultRoute,
         storeRoot: URL? = nil,
         automaticMediaConsent: @escaping @Sendable () -> Bool? = {
             UserDefaults.standard.object(forKey: MemoryModel.automaticMediaConsentKey) as? Bool
         },
         setAutomaticMediaConsent: @escaping @MainActor (Bool) -> Void = {
             UserDefaults.standard.set($0, forKey: MemoryModel.automaticMediaConsentKey)
         }) {
        self.questionRoute = questionRoute
        self.localQuestionRoute = localQuestionRoute
        self.storeRoot = storeRoot
        let revocations = automaticMediaRevocations
        self.readAutomaticMediaConsent = {
            let choice = automaticMediaConsent()
            // An observed OFF remains a refusal for in-flight saves, even after a later ON.
            if choice == false { revocations.withLock { $0 &+= 1 } }
            return choice
        }
        self.writeAutomaticMediaConsent = setAutomaticMediaConsent
        self.automaticMediaObservedConsent = automaticMediaConsent()
    }

    struct Editor: Identifiable {
        let id = UUID()
        let purpose: AppServices.Purpose
        var evidence: AppServices.Evidence?
    }

    struct Opened: Identifiable {
        enum Content {
            case text(String), media(AppServices.Record)
        }
        enum Source {
            case search(AppServices.Evidence), library(AppServices.Record)
        }

        let id = UUID()
        var content: Content
        var source: Source? = nil
        var audioStartAtMs = 0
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
    private(set) var questionAnswer: String?
    private(set) var questionEvidence: [AppServices.Evidence] = []

    private func clearQuestionAnswer() {
        questionAnswer = nil
        questionEvidence = []
    }
    private(set) var questionBusy = false
    /// The question in flight may use the cloud route: consent on, not on-device only, route configured.
    private(set) var cloudQuestionActive = false
    private var cloudConsentWithdrawn = false
    private var questionTask: Task<Void, Never>?
    private var analysisConsent: OSAllocatedUnfairLock<Bool>?
    private(set) var automaticAnalysisActive = false
    private var processingAutomaticMedia = false
    private var automaticMediaForeground = true
    private var automaticMediaObservedActive = false
    private var automaticMediaObservedConsent: Bool?
    private var automaticMediaObservedMode = AppServices.QuestionMode.current
    private var automaticMediaConditionsRecovered = false
    private var lastAnalysisPhase = AppServices.AutomaticMediaPhase.failed
    private(set) var automaticMediaStates: [String: AppServices.AutomaticMediaState] = [:]
    var confirmAutomaticMediaAnalysis = false
    /// The in-app "Withdraw cloud consent" button (D-18) shows only while a cloud question runs.
    var offersCloudWithdrawal: Bool { questionBusy && cloudQuestionActive && !cloudConsentWithdrawn }
    /// The server scope of the question in flight exists (its `register_scope` response arrived).
    var cloudScopeReady: Bool {
        // Read the observed set first, so the view redraws on registration even when it
        // rendered before the run ID was assigned.
        let registered = IOSCloudScopeStatus.shared.registeredRunIDs
        guard let runID = services?.questionRunID else { return false }
        return registered.contains(runID)
    }

    /// The withdrawal button's accessibility value, read by operator automation (IOS-REVOKE).
    nonisolated static func withdrawalScopeValue(scopeReady: Bool) -> String {
        scopeReady ? "scope_ready" : "scope_pending"
    }

    /// Whether a new question may take the cloud route (the button's precondition).
    nonisolated static func cloudQuestionPossible(routeConfigured: Bool, consent: Bool,
                                                  mode: AppServices.QuestionMode) -> Bool {
        routeConfigured && consent && mode != .onDeviceOnly
    }
    private var voiceReady = false
    private var voiceStart: Task<Void, Never>?
    private var voiceStartedByHold = false
    var hasPendingSelectedMedia: Bool { pendingSelection != nil }
    private var pendingSelection: MediaSelection?

    var tab = Tab.capture
    var query = ""
    var editor: Editor? {
        didSet {
            if editor?.id != oldValue?.id {
                editorMessage = nil
                editorNeedsCurrentEvidence = false
            }
        }
    }
    private(set) var editorMessage: LocalizedStringKey?
    private(set) var editorNeedsCurrentEvidence = false
    var opened: Opened?
    var sharePreview: AppServices.SharePreview? {
        didSet {
            if sharePreview?.id != oldValue?.id { approvedShare = nil }
        }
    }
    var approvedShare: AppServices.ApprovedShare?
    private(set) var shareBusy = false
    private var shareEpoch = UUID()
    private var canReviewShare: Bool {
        ready && !withholdsResults && !captureActive && !saving && tab != .preparation && editor == nil && opened == nil
    }
    private(set) var entries: [AppServices.Record] = []
    private(set) var nextLibraryPage: AppServices.LibraryCursor?
    private(set) var loadingOlder = false
    private(set) var searchScope: AppServices.SearchScope = .all
    private(set) var lookup: AppServices.Lookup?
    private(set) var preparation: [AppServices.Preparation] = []
    private(set) var preparationPlans: [AppServices.Plan] = []
    var preparationReviewCount: Int {
        withholdsResults ? 0 : preparationPlans.reduce(0) { $0 + $1.needsReviewCount }
    }
    private(set) var message: LocalizedStringKey?
    private(set) var saving = false {
        didSet {
            if saving {
                localChangeEpoch = UUID()
            } else {
                resumeReconnectAfterLocalWrites()
            }
        }
    }
    private(set) var ready = false
    private(set) var loading = false
    private var searchToken = UUID()
    private var pendingSearch: (token: UUID, text: String)?
    private var completedSearch: String?
    private var libraryViewEpoch = UUID()
    private var localChangeEpoch = UUID()
    private var pendingPreparations = 0
    private var reconnectWriteWaiters: [CheckedContinuation<Void, Never>] = []
    private var localWriteInProgress: Bool { saving || pendingPreparations > 0 }
    private var services: AppServices?
    private var connection = ConnectionPhase.available
    private var connected: Bool?
    private var connectionEpoch = UUID()
    private var revalidationTask: Task<Void, Never>?
    private(set) var withholdsResults = false
    private(set) var lastStoreCheck: Date?
    var isOffline: Bool { connection == .offline }
    var connectionNeedsRetry: Bool { connection == .failed }
    var connectionStatus: LocalizedStringKey? {
        switch connection {
        case .available: nil
        case .offline: "Offline"
        case .checking: "Checking for changes"
        case .failed: "Could not check for changes"
        }
    }

    #if DEBUG
    let reconnectFixtureEnabled =
        UserDefaults.standard.bool(forKey: "MemoedUITestReconnect") &&
        UserDefaults.standard.string(forKey: "MemoedUITestStore").flatMap(UUID.init(uuidString:)) != nil
    private(set) var reconnectFixtureComplete = false
    private(set) var applyingReconnectFixture = false
    private var fixtureReply: AsyncStream<Bool>.Continuation?
    let purposeFixtureEnabled =
        UserDefaults.standard.bool(forKey: "MemoedUITestPurpose") &&
        UserDefaults.standard.string(forKey: "MemoedUITestStore").flatMap(UUID.init(uuidString:)) != nil
    private(set) var purposeFixtureRunning = false
    private(set) var purposeFixtureReport: AppServices.PurposeFixtureReport?
    private(set) var purposeFixtureFailed = false

    func runPurposeFixture() async {
        guard purposeFixtureEnabled, let services, ready, !purposeFixtureRunning else { return }
        purposeFixtureRunning = true
        purposeFixtureFailed = false
        purposeFixtureReport = nil
        defer { purposeFixtureRunning = false }
        do {
            purposeFixtureReport = try await services.runPurposeFixture()
        } catch {
            purposeFixtureFailed = true
        }
    }

    func deliverReconnectFixture(confirmed: Bool) {
        guard connection == .checking, !applyingReconnectFixture, let fixtureReply else { return }
        applyingReconnectFixture = confirmed
        fixtureReply.yield(confirmed)
    }
    #endif

    func load() async {
        guard services == nil, !loading else { return }
        loading = true
        defer { loading = false }
        OriginalView.removeAbandonedPlaybackFiles()
        do {
            let root: URL
            if let storeRoot {
                root = storeRoot
            } else {
                let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                       appropriateFor: nil, create: true)
                root = Self.libraryRoot(in: base)
            }
            let services = try await Task.detached { [questionRoute, localQuestionRoute] in
                try AppServices(root: root, questionRoute: questionRoute, localQuestionRoute: localQuestionRoute)
            }.value
            #if DEBUG
            if reconnectFixtureEnabled { try await services.seedReconnectFixture() }
            if UserDefaults.standard.bool(forKey: "MemoedUITestAudio"),
               UserDefaults.standard.string(forKey: "MemoedUITestStore").flatMap(UUID.init(uuidString:)) != nil {
                try await services.seedAudioPlaybackFixture()
            }
            #endif
            apply(try await services.presentation())
            lastStoreCheck = .now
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
            if withholdsResults { revalidateAfterReconnect() }
            await automaticMediaPreferencesChanged()
        } catch {
            message = "Your protected memories could not be opened. Unlock your device and try again."
        }
    }

    func connectivityChanged(_ available: Bool) {
        guard connected != available else { return }
        let wasOffline = connected == false
        connected = available
        if !available {
            if !ready {
                withholdsResults = false
            } else if connection == .checking {
                revalidationTask?.cancel()
                connectionEpoch = UUID()
            }
            connection = .offline
        } else if wasOffline {
            if ready { revalidateAfterReconnect() }
            else { withholdsResults = true }
        } else {
            connection = .available
        }
        if available {
            if wasOffline { automaticMediaConditionsRecovered = true }
            Task { await self.automaticMediaPreferencesChanged() }
        }
    }

    func revalidateAfterReconnect() {
        guard let services, connected == true, connection != .checking else { return }
        connection = .checking
        withholdsResults = true
        clearQuestionAnswer()
        let epoch = UUID()
        connectionEpoch = epoch
        searchToken = UUID()
        let suspendedSearch = searchToken
        lookup = nil
        libraryViewEpoch = UUID()
        opened = nil
        dismissSharePreview()
        if editor?.evidence != nil { editorNeedsCurrentEvidence = true }
        revalidationTask = Task {
            do {
                try await revalidateStore(services)
                while connectionEpoch == epoch && !Task.isCancelled {
                    if localWriteInProgress {
                        await withCheckedContinuation { reconnectWriteWaiters.append($0) }
                        continue
                    }
                    let localChanges = localChangeEpoch
                    let view = try await services.presentation()
                    let pendingEdit = editor
                    let editIsCurrent: Bool
                    if let evidence = pendingEdit?.evidence {
                        editIsCurrent = await services.canEdit(evidence)
                    } else {
                        editIsCurrent = true
                    }
                    guard connectionEpoch == epoch, !Task.isCancelled else { return }
                    if localWriteInProgress || localChanges != localChangeEpoch { continue }
                    apply(view)
                    if editor?.id == pendingEdit?.id { editorNeedsCurrentEvidence = !editIsCurrent }
                    lastStoreCheck = .now
                    withholdsResults = false
                    connection = .available
                    Task { await self.processAutomaticMedia() }
                    if searchToken == suspendedSearch,
                       completedSearch == query.trimmingCharacters(in: .whitespacesAndNewlines) {
                        await search()
                    }
                    return
                }
            } catch {
                guard connectionEpoch == epoch, !Task.isCancelled else { return }
                connection = .failed
            }
        }
    }

    private func revalidateStore(_ services: AppServices) async throws {
        #if DEBUG
        if reconnectFixtureEnabled {
            let epoch = connectionEpoch
            let (responses, reply) = AsyncStream<Bool>.makeStream(bufferingPolicy: .bufferingNewest(1))
            fixtureReply = reply
            defer {
                reply.finish()
                if connectionEpoch == epoch {
                    fixtureReply = nil
                    applyingReconnectFixture = false
                }
            }
            var iterator = responses.makeAsyncIterator()
            guard let confirmed = await iterator.next() else { throw CancellationError() }
            try Task.checkCancellation()
            try await services.applyReconnectFixture(confirmed: confirmed)
            reconnectFixtureComplete = true
            return
        }
        #endif
        try await services.revalidateLocalStore()
    }

    func changeSearchScope(_ newScope: AppServices.SearchScope) {
        guard newScope != searchScope, !withholdsResults else { return }
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let refresh = completedSearch == text || pendingSearch?.text == text
        searchScope = newScope
        searchToken = UUID()
        pendingSearch = nil
        lookup = nil
        completedSearch = nil
        if refresh { Task { await search() } }
    }

    func search() async {
        guard let services, !withholdsResults else { return }
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let token = UUID()
        searchToken = token
        lookup = nil
        completedSearch = nil
        guard !text.isEmpty else { return }
        pendingSearch = (token, text)
        defer {
            if pendingSearch?.token == token { pendingSearch = nil }
        }
        do {
            let result = try await services.search(text, scope: searchScope)
            guard token == searchToken, !Task.isCancelled else { return }
            lookup = result
            completedSearch = text
            message = nil
        } catch {
            if token == searchToken { message = "Search could not be completed." }
        }
    }

    func clearSearch() {
        query = ""
        searchToken = UUID()
        pendingSearch = nil
        lookup = nil
        completedSearch = nil
        message = nil
    }

    func edit(_ evidence: AppServices.Evidence) async {
        guard let services, !withholdsResults, !captureActive else { return }
        let epoch = connectionEpoch
        let canEdit = await services.canEdit(evidence)
        guard !withholdsResults, epoch == connectionEpoch, editor == nil else { return }
        guard canEdit else {
            message = "Search again before saving a correction."
            return
        }
        editor = .init(purpose: evidence.purpose, evidence: evidence)
    }

    func save(_ text: String, editor: Editor) async {
        guard let services, self.editor?.id == editor.id, !saving else { return }
        if editor.evidence != nil, withholdsResults || editorNeedsCurrentEvidence { return }
        saving = true
        editorMessage = nil
        defer { saving = false }
        do {
            if let evidence = editor.evidence {
                searchToken = UUID()
                lookup = nil
                completedSearch = nil
                clearQuestionAnswer()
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
        guard let services, !captureActive, !withholdsResults else { return }
        let epoch = connectionEpoch
        do {
            let record = try await services.evidenceOriginal(evidence)
            let content: Opened.Content
            if evidence.kind == .note || evidence.kind == .web {
                let bytes = try await readLibraryOriginal(record)
                guard let text = String(data: bytes, encoding: .utf8) else {
                    throw AppServices.Error.missingOriginal
                }
                content = .text(text)
            } else {
                content = .media(record)
            }
            guard !captureActive, !Task.isCancelled, epoch == connectionEpoch else { return }
            let start = try await services.mediaOriginalPosition(evidence)
            guard epoch == connectionEpoch, !Task.isCancelled else { return }
            opened = Opened(content: content, source: .search(evidence), audioStartAtMs: start)
        } catch {
            message = "This original is unavailable. Search again for the latest memory."
        }
    }

    func open(_ record: AppServices.Record) async {
        guard !captureActive, !withholdsResults else { return }
        let epoch = connectionEpoch
        switch record.kind {
        case .note, .web:
            do {
                let bytes = try await readLibraryOriginal(record)
                guard epoch == connectionEpoch else { return }
                guard let text = String(data: bytes, encoding: .utf8) else { throw AppServices.Error.missingOriginal }
                opened = Opened(content: .text(text), source: .library(record))
            } catch {
                message = "The original could not be opened."
            }
        case .audio, .photo, .video:
            opened = Opened(content: .media(record), source: .library(record))
        }
    }

    func readLibraryOriginal(_ record: AppServices.Record) async throws -> Data {
        guard let services, !captureActive, !withholdsResults else { throw AppServices.Error.missingOriginal }
        let epoch = connectionEpoch
        let bytes = try await services.original(record)
        guard !captureActive, !Task.isCancelled, epoch == connectionEpoch else { throw AppServices.Error.missingOriginal }
        return bytes
    }

    func currentOriginal(_ item: Opened) -> Opened {
        // Library originals may observe an in-place attachment. Search originals retain
        // their exact verified evidence version and audio anchor until a new search.
        guard case let .library(saved) = item.source,
              case let .media(displayed) = item.content,
              displayed.mediaVersionKey == saved.mediaVersionKey,
              displayed.canRefreshOriginal(saved),
              let record = entries.first(where: { $0.canRefreshOriginal(saved) }) else { return item }
        var current = item
        current.content = .media(record)
        current.source = .library(record)
        return current
    }

    func openPreparationSource(_ item: AppServices.Preparation) async {
        await open(item.record)
    }

    func createPlan(title: String, goal: String, records: [AppServices.Record]) async -> Bool {
        let id = UUID()
        return await updatePlans { try await $0.createPlan(id: id, title: title, goal: goal, records: records) }
    }

    func addSources(_ records: [AppServices.Record], toPlanID id: String) async -> Bool {
        await updatePlans { try await $0.addSources(records, toPlanID: id) }
    }

    func updatePlan(id: String, title: String, goal: String) async -> Bool {
        await updatePlans { try await $0.updatePlan(id: id, title: title, goal: goal) }
    }

    func removeSource(_ sourceID: String, fromPlanID id: String) async -> Bool {
        await updatePlans { try await $0.removeSource(sourceID, fromPlanID: id) }
    }

    func deletePlan(id: String) async -> Bool {
        await updatePlans { try await $0.deletePlan(id: id) }
    }

    private func updatePlans(_ change: (AppServices) async throws -> Void) async -> Bool {
        guard let services, ready, !saving, !captureActive, !withholdsResults else { return false }
        let epoch = connectionEpoch
        saving = true
        defer { saving = false }
        do {
            try await change(services)
        } catch {
            message = "The plan could not be saved. Check the selected originals and try again."
            return false
        }
        do {
            let plans = try await services.plans()
            if epoch == connectionEpoch && !withholdsResults { preparationPlans = plans }
        } catch {
            message = "Saved on this device. The library could not be refreshed."
        }
        return true
    }

    func previewPhotoData(_ record: AppServices.Record) async throws -> Data {
        guard record.kind == .photo else { throw AppServices.Error.invalidInput }
        return try await readLibraryOriginal(record)
    }

    func previewShare(_ evidence: AppServices.Evidence) async {
        guard let services, canReviewShare, sharePreview == nil, !shareBusy else { return }
        let epoch = shareEpoch
        let changes = localChangeEpoch
        shareBusy = true
        defer { shareBusy = false }
        do {
            let preview = try await services.previewShare(evidence)
            guard shareEpoch == epoch, localChangeEpoch == changes, canReviewShare else { return }
            message = nil
            sharePreview = preview
        } catch {
            if shareEpoch == epoch { message = "Search again to share this excerpt." }
        }
    }

    func approveShare(_ preview: AppServices.SharePreview) async {
        guard let services, canReviewShare, sharePreview?.id == preview.id,
              approvedShare == nil, !shareBusy else { return }
        let changes = localChangeEpoch
        shareBusy = true
        defer { shareBusy = false }
        do {
            let approved = try await services.approveShare(preview)
            guard sharePreview?.id == preview.id, canReviewShare, localChangeEpoch == changes else { return }
            approvedShare = approved
        } catch {
            if sharePreview?.id == preview.id {
                dismissSharePreview()
                message = "Search again to share this excerpt."
            }
        }
    }

    func dismissSharePreview() {
        shareEpoch = UUID()
        sharePreview = nil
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
        clearQuestionAnswer()
        beginCloudQuestion()
        let task = Task {
            defer { finishQuestionTask() }
            do {
                let question = try await services.startQuestion(.text(text), locale: .current)
                if cloudConsentWithdrawn { throw IOSAuthorityError.client("consent_withdrawn") }
                showQuestion(question)
            } catch _ where cloudConsentWithdrawn {
                questionMessage = "Cloud consent withdrawn."
            } catch is CancellationError {
                questionMessage = "Question cancelled."
            } catch {
                questionMessage = "The question could not be saved."
            }
        }
        questionTask = task
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    func analyzeOriginal(_ record: AppServices.Record) async -> Bool {
        guard let services, ready, !questionBusy, !saving, !withholdsResults else { return false }
        questionBusy = true
        clearQuestionAnswer()
        beginCloudQuestion()
        let consent = OSAllocatedUnfairLock(initialState: true)
        analysisConsent = consent
        cloudQuestionActive = true
        var attached = false
        let task = Task {
            defer { finishQuestionTask() }
            do {
                let result = try await services.analyzeMedia(record, locale: .current, consent: { consent.withLock { $0 } })
                if cloudConsentWithdrawn { throw IOSAuthorityError.client("consent_withdrawn") }
                attached = result.attached
                try await refresh(services)
                await search()
            } catch { attached = false }
        }
        questionTask = task
        await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
        return attached
    }

    private func analyzeAutomaticOriginal(_ record: AppServices.Record) async {
        lastAnalysisPhase = .interrupted
        guard let services, ready, automaticMediaForeground, readAutomaticMediaConsent() == true,
              !saving, !withholdsResults else { questionBusy = false; return }
        // Reuse the existing cancellation/single-flight slot, preserving the last question and evidence.
        questionBusy = true
        beginCloudQuestion()
        automaticAnalysisActive = true
        cloudQuestionActive = true
        let consent = OSAllocatedUnfairLock(initialState: true)
        let preference = readAutomaticMediaConsent
        analysisConsent = consent
        let task = Task {
            defer { finishQuestionTask() }
            do {
                let result = try await services.analyzeMedia(record, locale: .current, automatic: true, consent: {
                    consent.withLock { $0 } && preference() == true &&
                        AppServices.QuestionMode.current != .onDeviceOnly
                })
                if cloudConsentWithdrawn { throw IOSAuthorityError.client("consent_withdrawn") }
                lastAnalysisPhase = result.attached ? .completed : .failed
                try await refresh(services)
            } catch {
                lastAnalysisPhase = (Task.isCancelled || cloudConsentWithdrawn) ? .interrupted : .failed
            }
        }
        questionTask = task
        await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }

    func hideQuestionAnswer() { clearQuestionAnswer() }

    func cancelQuestion() {
        analysisConsent?.withLock { $0 = false }
        questionTask?.cancel()
    }

    /// D-18: turns Cloud AI consent off, revokes the server scope and stops the SDK call.
    /// The question ends as withdrawn; an answer that arrives later is not shown.
    func withdrawCloudConsent() {
        guard offersCloudWithdrawal, let services else { return }
        if automaticAnalysisActive {
            automaticMediaRevocations.withLock { $0 &+= 1 }
            writeAutomaticMediaConsent(false)
        }
        if let analysisConsent { analysisConsent.withLock { $0 = false } }
        else { IOSCloudQuestions.withdrawConsent() }
        cloudConsentWithdrawn = true
        if !automaticAnalysisActive { clearQuestionAnswer() }
        services.withdrawCloudQuestion()
        questionTask?.cancel()
    }

    private func beginCloudQuestion() {
        cloudConsentWithdrawn = false
        cloudQuestionActive = Self.cloudQuestionPossible(routeConfigured: questionRoute != nil,
                                                         consent: IOSCloudQuestions.consentGranted,
                                                         mode: AppServices.QuestionMode.current)
    }

    private func finishQuestionTask() {
        questionTask = nil
        questionBusy = false
        cloudQuestionActive = false
        analysisConsent = nil
        automaticAnalysisActive = false
        Task { await self.processAutomaticMedia() }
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
        beginCloudQuestion()
        questionTask = Task {
            defer { finishQuestionTask() }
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
                try Task.checkCancellation()
                let question = try await services.startQuestion(.voice(audio), locale: .current,
                                                                expectedGeneration: generation)
                if cloudConsentWithdrawn { throw IOSAuthorityError.client("consent_withdrawn") }
                showQuestion(question)
            } catch _ where cloudConsentWithdrawn {
                questionMessage = "Cloud consent withdrawn."
            } catch is CancellationError {
                questionMessage = "Question cancelled."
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
        guard !Task.isCancelled else { return }
        clearQuestionAnswer()
        if !withholdsResults {
            questionAnswer = question.answer
            questionEvidence = question.evidence
        }
        switch question.status {
        case "completed":
            questionMessage = "Question analysis finished."
        case "cancelled":
            questionMessage = "Question cancelled."
        case "awaiting_input_measurement", "awaiting_reservation", "in_flight", "awaiting_host", "cancelling", "cleanup_failed":
            questionMessage = "Question result is unconfirmed."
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
        let automaticEligible = readAutomaticMediaConsent() != false
        let automaticRevocationGeneration = automaticMediaRevocations.withLock { $0 }
        saving = true
        defer { saving = false }
        var savedID: String?
        do {
            let id = UUID(uuidString: url.deletingPathExtension().lastPathComponent)
            guard let id else { throw CaptureCoordinator.CaptureError.unsupportedMedia }
            let audio = try CaptureCoordinator.readMedia(url)
            let recordedAt = try? url.resourceValues(forKeys: [.creationDateKey]).creationDate
            guard let player = try? AVAudioPlayer(data: audio), player.duration > 0 else {
                throw CaptureCoordinator.CaptureError.unsupportedMedia
            }
            savedID = try await services.saveMedia(audio, kind: .audio, ownRecording: true, captureID: id,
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
        saving = false
        if let savedID {
            await enrollAndAnalyzeMedia(savedID, eligible: automaticEligible, revocationGeneration: automaticRevocationGeneration)
        }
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
        let automaticEligible = readAutomaticMediaConsent() != false
        let automaticRevocationGeneration = automaticMediaRevocations.withLock { $0 }
        saving = true
        defer { saving = false }
        let savedID: String
        do {
            savedID = try await services.saveMedia(selection.media.bytes, kind: selection.media.kind,
                                             cameraCapture: selection.media.isCameraCapture,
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
        saving = false
        await enrollAndAnalyzeMedia(savedID, eligible: automaticEligible, revocationGeneration: automaticRevocationGeneration)
    }

    private func enrollAndAnalyzeMedia(_ id: String, eligible: Bool, revocationGeneration: UInt64) async {
        guard let services else { return }
        let stillEligible = eligible && automaticMediaRevocations.withLock { $0 == revocationGeneration }
        do { try await services.enrollAutomaticMedia(id, eligible: stillEligible) }
        catch {
            message = "Saved on this device. Automatic analysis could not be scheduled."
            return
        }
        await processAutomaticMedia()
    }

    func automaticMediaSceneChanged(_ active: Bool) {
        if active && (!automaticMediaObservedActive || !automaticMediaForeground) {
            automaticMediaConditionsRecovered = true
            automaticMediaObservedActive = true
        }
        automaticMediaForeground = active
        if !active && automaticAnalysisActive {
            analysisConsent?.withLock { $0 = false }
            cloudConsentWithdrawn = true
            services?.withdrawCloudQuestion()
            questionTask?.cancel()
        }
    }

    func chooseAutomaticMediaAnalysis(_ allowed: Bool) async {
        writeAutomaticMediaConsent(allowed)
        confirmAutomaticMediaAnalysis = false
        if !allowed, automaticAnalysisActive { withdrawCloudConsent() }
        await automaticMediaPreferencesChanged()
    }

    func automaticMediaPreferencesChanged() async {
        let choice = readAutomaticMediaConsent()
        let mode = AppServices.QuestionMode.current
        let changed = choice != automaticMediaObservedConsent || mode != automaticMediaObservedMode ||
            automaticMediaConditionsRecovered
        automaticMediaObservedConsent = choice
        automaticMediaObservedMode = mode
        // Retain an observed active event that arrives before asynchronous Store load.
        if services != nil { automaticMediaConditionsRecovered = false }
        if automaticAnalysisActive && (choice != true || mode == .onDeviceOnly) {
            analysisConsent?.withLock { $0 = false }
            cloudConsentWithdrawn = true
            services?.withdrawCloudQuestion()
            questionTask?.cancel()
        }
        if let services {
            do {
                if choice == false { try await services.excludeUnstartedAutomaticMedia() }
                else if choice == true && changed { try await services.resumeUnstartedAutomaticMedia() }
            } catch {
                message = "Automatic analysis status could not be opened. Your originals are unchanged."
                return
            }
        }
        await processAutomaticMedia()
    }

    func processAutomaticMedia() async {
        guard let services, ready else { return }
        do {
            if readAutomaticMediaConsent() == false { try await services.excludeUnstartedAutomaticMedia() }
            automaticMediaStates = try await services.automaticMediaStates()
        }
        catch { message = "Automatic analysis status could not be opened. Your originals are unchanged."; return }
        guard automaticMediaForeground,
              automaticMediaStates.values.contains(where: { $0.phase == .pending }) else { return }
        guard let allowed = readAutomaticMediaConsent() else {
            confirmAutomaticMediaAnalysis = true
            return
        }
        guard allowed, connected != false, !withholdsResults, !questionBusy, !saving,
              !captureActive, questionRoute != nil, AppServices.QuestionMode.current != .onDeviceOnly,
              !processingAutomaticMedia else { return }
        processingAutomaticMedia = true
        defer {
            processingAutomaticMedia = false
            if questionTask == nil { questionBusy = false }
        }
        do {
            // Only IDs enrolled by a successful normal save, never an old-library scan.
            while let id = automaticMediaStates.keys.sorted().first(where: { automaticMediaStates[$0]?.phase == .pending }) {
                guard automaticMediaForeground, readAutomaticMediaConsent() == true, connected != false, !withholdsResults,
                      !captureActive, !saving, !questionBusy,
                      AppServices.QuestionMode.current != .onDeviceOnly, !Task.isCancelled else { break }
                // Reserve the existing single-flight UI slot before awaiting the source claim.
                questionBusy = true
                guard let record = try await services.beginAutomaticMedia(id) else {
                    questionBusy = false
                    automaticMediaStates = try await services.automaticMediaStates()
                    if automaticMediaStates[id]?.phase == .pending { break }
                    continue
                }
                automaticMediaStates = try await services.automaticMediaStates()
                lastAnalysisPhase = .interrupted
                await analyzeAutomaticOriginal(record)
                try await services.finishAutomaticMedia(id, phase: lastAnalysisPhase)
                if readAutomaticMediaConsent() == false { try await services.excludeUnstartedAutomaticMedia() }
                automaticMediaStates = try await services.automaticMediaStates()
                try await refresh(services)
                switch automaticMediaStates[id]?.phase {
                case .held: message = "Analysis has not started. Waiting for Cloud AI availability."
                case .declined: message = "Automatic analysis was not allowed for this original."
                case .completed: message = "Analysis saved. Your original is unchanged."
                case .interrupted: message = "Analysis stopped. The original is saved; no automatic retry."
                default: message = "Analysis failed. The original is saved; no automatic retry."
                }
                if lastAnalysisPhase != .completed { break }
            }
        } catch {
            if questionTask == nil { questionBusy = false }
            message = "Automatic analysis could not be confirmed. Your originals are unchanged."
        }
    }

    func mediaAnalysisDescription(_ record: AppServices.Record) -> String {
        if record.extractedBody != nil { return String(localized: "Analysis complete") }
        if record.kind == .video { return String(localized: "Automatic analysis is unavailable for video") }
        switch automaticMediaStates[record.id]?.phase {
        case .held: return String(localized: "Analysis has not started. Waiting for Cloud AI availability.")
        case .declined: return String(localized: "Automatic analysis was not allowed for this original.")
        case .running: return String(localized: "Analysing saved original")
        case .failed: return String(localized: "Analysis failed. The original is saved; no automatic retry.")
        case .interrupted: return String(localized: "Analysis stopped. The original is saved; no automatic retry.")
        case .completed: return String(localized: "Analysis complete")
        case .pending:
            if !automaticMediaForeground { return String(localized: "Waiting for the app to open") }
            if readAutomaticMediaConsent() == nil { return String(localized: "Waiting for automatic analysis permission") }
            if readAutomaticMediaConsent() != true { return String(localized: "Automatic analysis is off") }
            if isOffline { return String(localized: "Waiting for a connection") }
            if AppServices.QuestionMode.current == .onDeviceOnly { return String(localized: "On-device only is holding cloud analysis") }
            if questionRoute == nil { return String(localized: "Cloud analysis is unavailable on this build") }
            return String(localized: "Waiting to analyse saved original")
        case nil: return String(localized: "Awaiting analysis")
        }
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
        #if DEBUG
        await mediaSaveCheckpointForTesting?()
        #endif
        do {
            clearSearch()
            try await refresh(services)
            message = nextMessage
        } catch {
            message = "Saved on this device. The library could not be refreshed."
        }
    }

    func prepare(_ evidence: AppServices.Evidence) async {
        _ = await prepareSource(.search(evidence))
    }

    func prepareSource(_ source: Opened.Source) async -> Bool {
        guard let services, !captureActive, !withholdsResults else { return false }
        let epoch = connectionEpoch
        localChangeEpoch = UUID()
        pendingPreparations += 1
        defer {
            pendingPreparations -= 1
            resumeReconnectAfterLocalWrites()
        }
        do {
            switch source {
            case let .search(evidence): _ = try await services.prepare(evidence)
            case let .library(record): try await services.prepare(record)
            }
            let updated = try await services.preparations()
            guard epoch == connectionEpoch else { return false }
            preparation = updated
            opened = nil
            tab = .preparation
            return true
        } catch {
            message = "This memory changed. Search again before adding it."
            return false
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
        guard let services, let cursor = nextLibraryPage, !loadingOlder, !saving, !withholdsResults else { return }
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
        guard !withholdsResults else { return }
        let epoch = connectionEpoch
        let view = try await services.presentation()
        guard epoch == connectionEpoch, !withholdsResults else { return }
        apply(view)
    }

    private func resumeReconnectAfterLocalWrites() {
        guard !localWriteInProgress else { return }
        let waiters = reconnectWriteWaiters
        reconnectWriteWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
    }

    private func apply(_ view: AppServices.Presentation) {
        libraryViewEpoch = UUID()
        entries = view.library.entries
        nextLibraryPage = view.library.next
        preparation = view.preparation
        preparationPlans = view.plans
    }
}
