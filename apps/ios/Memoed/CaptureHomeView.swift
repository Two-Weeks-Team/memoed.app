import AVFoundation
import ImageIO
import SwiftUI
import UIKit

struct CaptureHomeView: View {
    private enum HomeSheet: String, Identifiable {
        case settings
        case scopeFilter

        var id: String { rawValue }
    }

    @Bindable var model: MemoryModel

    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.openURL) private var openURL

    @ScaledMetric(relativeTo: .largeTitle) private var headingSize: CGFloat = 32
    @FocusState private var isSearchFocused: Bool
    @State private var mediaAction: CaptureMediaAction?
    @State private var activeSheet: HomeSheet?
    @State private var discardAudio = false
    @State private var micDeniedNotice = false

    private var gutter: CGFloat { horizontalSizeClass == .regular ? 32 : 22 }
    private var increasedContrast: Bool { colorSchemeContrast == .increased }
    private var borderColor: Color { increasedContrast ? MemoedStyle.ink : MemoedStyle.line }
    private var usesStackedLayout: Bool { dynamicTypeSize >= .xxLarge }

    private var trimmedQuery: String {
        model.query.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var isSearchMode: Bool {
        isSearchFocused
            || !trimmedQuery.isEmpty
            || model.lookup != nil
            || model.questionBusy
    }

    private var canCaptureBase: Bool {
        model.ready && !model.saving && !model.captureActive && model.editor == nil
            && model.opened == nil && activeSheet == nil
    }

    private var canCaptureAudio: Bool {
        canCaptureBase && model.capture.pending == nil
    }

    private var canCaptureMedia: Bool {
        canCaptureBase && !model.hasPendingSelectedMedia && mediaAction == nil
    }

    private var hasStatusContent: Bool {
        if model.loading || !model.ready || model.saving || model.message != nil
            || model.capture.pending != nil || model.hasPendingSelectedMedia {
            return true
        }
        #if DEBUG
        if model.purposeFixtureEnabled { return true }
        #endif
        return false
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                if !isSearchMode {
                    landingHeader
                        .padding(.bottom, 16)
                }

                if hasStatusContent {
                    statusAndRecoverySection
                        .padding(.bottom, 14)
                }

                if !isSearchMode {
                    captureDeck
                        .padding(.bottom, 22)
                }

                // Keep the real search TextField and VoiceQuestionControl in a single
                // structural slot across Idle <-> Search so Korean IME composition and
                // press-and-hold voice gestures never lose state mid-interaction.
                searchBarControl
                    .padding(.bottom, isSearchMode ? 12 : 0)

                if isSearchMode {
                    searchDrillInSection
                } else {
                    if let status = model.questionMessage {
                        idleQuestionStatus(status)
                            .padding(.top, 10)
                    }
                    if !model.withholdsResults, let answer = model.questionAnswer {
                        Text(verbatim: answer).textSelection(.enabled)
                            .accessibilityIdentifier("memory.question.answer")
                        ForEach(model.questionEvidence) { evidence in
                            Button { Task { await model.open(evidence) } } label: {
                                Label(evidence.excerpt, systemImage: "doc.text.magnifyingglass")
                            }
                            .accessibilityIdentifier("memory.question.original." + evidence.sourceID)
                        }
                    }
                    recentRecordSection
                        .padding(.top, 22)
                }
            }
            .frame(maxWidth: 740, alignment: .leading)
            .padding(.horizontal, gutter)
            .padding(.top, 8)
            .padding(.bottom, 28)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .accessibilityIdentifier(isSearchMode ? "results.screen" : "capture.landing")
        .background(MemoedStyle.paper.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Capture")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(MemoedStyle.paper, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            brandToolbarItem
            ToolbarItem(placement: .principal) {
                Text(verbatim: "")
                    .accessibilityHidden(true)
            }
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    isSearchFocused = false
                    activeSheet = .settings
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(MemoedStyle.ink)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Circle())
                        .accessibilityHidden(true)
                }
                .disabled(model.captureActive || mediaAction != nil)
                .accessibilityLabel(Text("Settings"))
                .accessibilityIdentifier("settings.open")
            }
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .settings:
                ProductSettingsSheet()
            case .scopeFilter:
                CaptureScopeFilterSheet(model: model)
            }
        }
        .captureMediaPicker(action: $mediaAction, model: model)
        .alert("Discard this temporary recording?", isPresented: $discardAudio) {
            Button("Discard temporary recording", role: .destructive) { model.discardPendingAudio() }
            Button("Cancel", role: .cancel) {}
        }
        .onChange(of: model.saving) { _, saving in
            if !saving { micDeniedNotice = false }
        }
        .onChange(of: model.tab) { _, tab in
            if tab != .capture {
                isSearchFocused = false
                activeSheet = nil
            }
        }
        .onChange(of: model.captureActive) { _, active in
            if active {
                isSearchFocused = false
                activeSheet = nil
            }
        }
        .onChange(of: model.withholdsResults) { _, withheld in
            if withheld && activeSheet == .scopeFilter {
                activeSheet = nil
            }
        }
    }

    // MARK: - Navigation Chrome

    @ToolbarContentBuilder
    private var brandToolbarItem: some ToolbarContent {
        if #available(iOS 26.0, *) {
            ToolbarItem(placement: .topBarLeading) {
                brandWordmark
            }
            .sharedBackgroundVisibility(.hidden)
        } else {
            ToolbarItem(placement: .topBarLeading) {
                brandWordmark
            }
        }
    }

    private var brandWordmark: some View {
        Text(verbatim: "Memoed")
            .font(.system(size: 21, weight: .bold))
            .tracking(-0.85)
            .foregroundStyle(MemoedStyle.ink)
            .fixedSize()
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("header.brand")
    }

    // MARK: - Quiet Journal Header

    private var landingHeader: some View {
        let todayLabel = Date.now.formatted(
            .dateTime
                .month()
                .day()
                .weekday(.abbreviated)
                .locale(locale)
        )

        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                headingTitle
                Spacer(minLength: 8)
                Text(todayLabel)
                    .font(.footnote.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
                    .lineLimit(1)
            }

            VStack(alignment: .leading, spacing: 3) {
                headingTitle
                Text(todayLabel)
                    .font(.footnote.weight(.medium))
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
            }
        }
        .padding(.top, 4)
    }

    private var headingTitle: some View {
        Text("Capture")
            .font(.system(size: headingSize, weight: .bold))
            .tracking(-0.5)
            .foregroundStyle(MemoedStyle.ink)
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("home.heading")
    }

    // MARK: - Real Status, Errors, Recovery & Debug Fixtures

    private var statusAndRecoverySection: some View {
        VStack(alignment: .leading, spacing: 10) {
            #if DEBUG
            if model.purposeFixtureEnabled {
                statusCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Sync / Cloud AI / Share")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(MemoedStyle.muted)
                        MemoryPurposeFixtureContent(model: model)
                    }
                }
            }
            #endif

            if model.loading {
                statusCard {
                    ProgressView()
                }
            } else if !model.ready {
                statusCard {
                    VStack(alignment: .leading, spacing: 8) {
                        if let message = model.message {
                            Text(message)
                                .font(.footnote)
                                .foregroundStyle(MemoedStyle.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Button("Try opening memories again") {
                            Task { await model.load() }
                        }
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(MemoedStyle.accent)
                    }
                }
            }

            if model.saving {
                statusCard {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Saving on this device")
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(MemoedStyle.muted)
                    }
                }
            }

            if model.ready, let message = model.message {
                statusCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(message)
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(MemoedStyle.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        if micDeniedNotice && AVAudioApplication.shared.recordPermission == .denied {
                            Button("Open Settings", systemImage: "gearshape") {
                                if let url = URL(string: UIApplication.openSettingsURLString) {
                                    openURL(url)
                                }
                            }
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(MemoedStyle.accent)
                        }
                    }
                }
            }

            if model.capture.pending != nil {
                statusCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Unsaved recording")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(MemoedStyle.muted)
                        MemoryPendingAudioActions(model: model, requestDiscard: { discardAudio = true })
                            .font(.subheadline.weight(.medium))
                    }
                }
            }

            if model.hasPendingSelectedMedia {
                statusCard {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Unsaved media")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(MemoedStyle.muted)
                        MemoryPendingMediaActions(model: model)
                            .font(.subheadline.weight(.medium))
                    }
                }
            }
        }
    }

    private func statusCard<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        content()
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(MemoedStyle.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: 1)
            )
    }

    // MARK: - Fast One-Tap Capture Deck (3 Primary + 3 Compact Secondary)

    private var captureDeck: some View {
        VStack(alignment: .leading, spacing: 10) {
            voiceHeroButton

            if usesStackedLayout {
                VStack(spacing: 10) {
                    photoPrimaryButton
                    notePrimaryButton
                }
            } else {
                HStack(spacing: 10) {
                    photoPrimaryButton
                    notePrimaryButton
                }
            }

            secondaryCaptureRow
                .padding(.top, 2)
        }
    }

    private var voiceHeroButton: some View {
        Button {
            startAudioRecording()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "mic.fill")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(MemoedStyle.paper)
                    .frame(width: 36, height: 36)
                    .background(Circle().fill(MemoedStyle.paper.opacity(0.14)))
                    .accessibilityHidden(true)

                Text("Record audio")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(MemoedStyle.paper)
                    .lineLimit(2)
                    .minimumScaleFactor(0.9)
                    .multilineTextAlignment(.leading)

                Spacer(minLength: 8)

                Image(systemName: "waveform")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(MemoedStyle.paper.opacity(0.58))
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 62, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(MemoedStyle.ink)
            )
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(!canCaptureAudio)
        .opacity(canCaptureAudio ? 1.0 : 0.48)
        .accessibilityIdentifier("capture.start")
    }

    private var photoPrimaryButton: some View {
        primaryTileButton(
            title: "Take photo",
            symbol: "camera.fill",
            identifier: "home.photo",
            enabled: canCaptureMedia
        ) {
            triggerMediaAction(.photo)
        }
    }

    private var notePrimaryButton: some View {
        primaryTileButton(
            title: "Write a note",
            symbol: "square.and.pencil",
            identifier: "home.note",
            enabled: canCaptureBase
        ) {
            openEditor(purpose: .record)
        }
    }

    private func primaryTileButton(
        title: LocalizedStringKey,
        symbol: String,
        identifier: String,
        enabled: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(MemoedStyle.ink)
                    .frame(width: 32, height: 32)
                    .background(Circle().fill(MemoedStyle.paper))
                    .overlay(
                        Circle().strokeBorder(MemoedStyle.line.opacity(0.8), lineWidth: 0.75)
                    )
                    .accessibilityHidden(true)

                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(MemoedStyle.ink)
                    .lineLimit(2)
                    .minimumScaleFactor(0.85)
                    .multilineTextAlignment(.leading)

                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .fill(MemoedStyle.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(!enabled)
        .opacity(enabled ? 1.0 : 0.48)
        .accessibilityIdentifier(identifier)
    }

    private var secondaryCaptureRow: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                secondaryCapturePills(expandsWidth: true)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    secondaryCapturePills(expandsWidth: false)
                }
            }
        }
    }

    @ViewBuilder
    private func secondaryCapturePills(expandsWidth: Bool) -> some View {
        secondaryCapturePill(
            title: "Video",
            symbol: "video",
            identifier: "home.video",
            enabled: canCaptureMedia,
            expandsWidth: expandsWidth
        ) {
            triggerMediaAction(.video)
        }
        secondaryCapturePill(
            title: "Library",
            symbol: "photo.on.rectangle",
            identifier: "home.library",
            enabled: canCaptureMedia,
            expandsWidth: expandsWidth
        ) {
            triggerMediaAction(.library)
        }
        secondaryCapturePill(
            title: "Reading",
            symbol: "link",
            identifier: "home.reading",
            enabled: canCaptureBase,
            expandsWidth: expandsWidth
        ) {
            openEditor(purpose: .reference)
        }
    }

    private func secondaryCapturePill(
        title: LocalizedStringKey,
        symbol: String,
        identifier: String,
        enabled: Bool,
        expandsWidth: Bool,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: symbol)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(MemoedStyle.muted)
                    .accessibilityHidden(true)

                Text(title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(MemoedStyle.ink)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 11)
            .frame(maxWidth: expandsWidth ? .infinity : nil, minHeight: 44)
            .background(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .fill(MemoedStyle.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                    .strokeBorder(borderColor.opacity(0.85), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(!enabled)
        .opacity(enabled ? 1.0 : 0.48)
        .accessibilityIdentifier(identifier)
    }

    // MARK: - Compact Real Search, Voice & Scope Filter Control

    private var searchBarControl: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                searchFieldPill
                if !usesStackedLayout {
                    scopeFilterCircleButton
                }
            }

            if usesStackedLayout || (isSearchFocused && !model.questionBusy) || model.searchScope != .all {
                searchSecondaryRow
            }
        }
    }

    private var searchFieldPill: some View {
        HStack(spacing: 4) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(MemoedStyle.muted)
                .padding(.leading, 13)
                .accessibilityHidden(true)

            TextField(
                "",
                text: $model.query,
                prompt: Text("Find something you remember").foregroundStyle(MemoedStyle.muted)
            )
            .textFieldStyle(.plain)
            .font(.body)
            .foregroundStyle(MemoedStyle.ink)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .submitLabel(.search)
            .focused($isSearchFocused)
            .disabled(model.withholdsResults)
            .onSubmit { submitSearch() }
            .frame(minHeight: 44)
            .accessibilityLabel(Text("Find something you remember"))
            .accessibilityIdentifier("memory.search.input")

            if model.lookup != nil || !model.query.isEmpty {
                Button {
                    isSearchFocused = false
                    model.clearSearch()
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 17))
                        .foregroundStyle(MemoedStyle.muted)
                        .frame(width: 40, height: 44)
                        .contentShape(Circle())
                        .accessibilityHidden(true)
                }
                .disabled(model.withholdsResults)
                .accessibilityLabel(Text("Clear search"))
                .accessibilityIdentifier("memory.search.clear")
            }

            VoiceQuestionControl(
                isRecording: model.voiceQuestionActive,
                isEnabled: model.canUseVoiceQuestion && !model.withholdsResults && mediaAction == nil && activeSheet == nil,
                style: .compactIcon,
                tintColor: UIColor(MemoedStyle.accent),
                onTap: model.toggleVoiceQuestion,
                onHold: model.holdVoiceQuestion,
                onCancelledHold: model.cancelHeldVoiceQuestion
            )
            .frame(width: 44, height: 44)
            .padding(.trailing, 2)
        }
        .frame(maxWidth: .infinity, minHeight: 46)
        .background(
            Capsule(style: .continuous)
                .fill(MemoedStyle.surface)
        )
        .overlay(
            Capsule(style: .continuous)
                .strokeBorder(
                    isSearchFocused ? MemoedStyle.accent : borderColor,
                    lineWidth: 1
                )
        )
    }

    private var scopeFilterDisabled: Bool {
        model.withholdsResults || model.captureActive || mediaAction != nil
    }

    private var scopeFilterCircleButton: some View {
        let isFiltered = model.searchScope != .all

        return Button {
            isSearchFocused = false
            activeSheet = .scopeFilter
        } label: {
            Image(systemName: "slider.horizontal.3")
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(isFiltered ? MemoedStyle.accent : MemoedStyle.ink)
                .frame(width: 46, height: 46)
                .background(
                    Circle()
                        .fill(isFiltered ? MemoedStyle.accent.opacity(0.12) : MemoedStyle.paper)
                )
                .overlay(
                    Circle()
                        .strokeBorder(
                            isFiltered
                                ? (increasedContrast ? MemoedStyle.accent : MemoedStyle.accent.opacity(0.45))
                                : borderColor,
                            lineWidth: 1
                        )
                )
                .contentShape(Circle())
                .accessibilityHidden(true)
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(scopeFilterDisabled)
        .opacity(scopeFilterDisabled ? 0.48 : 1.0)
        .accessibilityLabel(Text("Search scope"))
        .accessibilityValue(Text(model.searchScope.title))
        .accessibilityIdentifier("button.filter")
    }

    private var scopeFilterPillButton: some View {
        let isFiltered = model.searchScope != .all

        return Button {
            isSearchFocused = false
            activeSheet = .scopeFilter
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "slider.horizontal.3")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(isFiltered ? MemoedStyle.accent : MemoedStyle.ink)
                    .accessibilityHidden(true)

                Text(model.searchScope.title)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(isFiltered ? MemoedStyle.accent : MemoedStyle.ink)
                    .lineLimit(1)
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 46)
            .background(
                Capsule(style: .continuous)
                    .fill(isFiltered ? MemoedStyle.accent.opacity(0.12) : MemoedStyle.paper)
            )
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(
                        isFiltered
                            ? (increasedContrast ? MemoedStyle.accent : MemoedStyle.accent.opacity(0.45))
                            : borderColor,
                        lineWidth: 1
                    )
            )
            .contentShape(Capsule(style: .continuous))
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(scopeFilterDisabled)
        .opacity(scopeFilterDisabled ? 0.48 : 1.0)
        .accessibilityLabel(Text("Search scope"))
        .accessibilityValue(Text(model.searchScope.title))
        .accessibilityIdentifier("button.filter")
    }

    @ViewBuilder
    private var searchSecondaryRow: some View {
        if usesStackedLayout {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    scopeFilterPillButton
                    if model.searchScope != .all {
                        activeScopeChip
                    }
                    Spacer(minLength: 4)
                    if isSearchFocused && !model.questionBusy {
                        dismissKeyboardButton
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        scopeFilterPillButton
                        if isSearchFocused && !model.questionBusy {
                            Spacer(minLength: 4)
                            dismissKeyboardButton
                        }
                    }
                    if model.searchScope != .all {
                        activeScopeChip
                    }
                }

                VStack(alignment: .leading, spacing: 8) {
                    scopeFilterPillButton
                    if model.searchScope != .all {
                        activeScopeChip
                    }
                    if isSearchFocused && !model.questionBusy {
                        dismissKeyboardButton
                    }
                }
            }
        } else {
            HStack(spacing: 8) {
                if model.searchScope != .all {
                    activeScopeChip
                }
                Spacer(minLength: 0)
                if isSearchFocused && !model.questionBusy {
                    dismissKeyboardButton
                }
            }
        }
    }

    private var activeScopeChip: some View {
        Button {
            model.changeSearchScope(.all)
        } label: {
            HStack(spacing: 5) {
                Text(model.searchScope.title)
                    .font(.caption.weight(.semibold))
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(MemoedStyle.accent)
            .padding(.horizontal, 11)
            .frame(minHeight: 36)
            .background(MemoedStyle.accent.opacity(0.12), in: Capsule())
            .overlay(
                Capsule().strokeBorder(
                    increasedContrast ? MemoedStyle.accent : MemoedStyle.accent.opacity(0.45),
                    lineWidth: 1
                )
            )
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(model.withholdsResults)
        .accessibilityLabel(Text("Clear filter"))
        .accessibilityValue(Text(model.searchScope.title))
        .accessibilityIdentifier("search.clearScope")
    }

    private var dismissKeyboardButton: some View {
        Button(model.query.isEmpty ? LocalizedStringKey("Cancel") : LocalizedStringKey("Done")) {
            isSearchFocused = false
        }
        .font(.subheadline.weight(.medium))
        .foregroundStyle(MemoedStyle.accent)
        .frame(minHeight: 44)
        .accessibilityIdentifier("memory.search.dismissKeyboard")
    }

    private func idleQuestionStatus(_ status: LocalizedStringKey) -> some View {
        Text(status)
            .font(.footnote)
            .foregroundStyle(MemoedStyle.muted)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("memory.question.status")
    }

    // MARK: - Focused Search Drill-In (Real Search, Ask, Results, Actions)

    private var searchDrillInSection: some View {
        VStack(alignment: .leading, spacing: 14) {
            searchActionButtons
                .disabled(model.withholdsResults)

            VStack(alignment: .leading, spacing: 8) {
                MemoryQuestionStatusView(model: model, showUnavailableNotice: true)
            }
            .font(.footnote)

            if !model.withholdsResults, let lookup = model.lookup {
                searchResultsSection(lookup)
            } else if model.withholdsResults {
                Text("Checking for changes")
                    .font(.footnote)
                    .foregroundStyle(MemoedStyle.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private var searchActionButtons: some View {
        let searchDisabled = trimmedQuery.isEmpty || !model.ready || model.withholdsResults
        let askDisabled = !model.ready || model.questionBusy || model.captureActive
            || model.withholdsResults || trimmedQuery.isEmpty

        if usesStackedLayout {
            VStack(spacing: 8) {
                searchSubmitButton(disabled: searchDisabled)
                askQuestionButton(disabled: askDisabled)
            }
        } else {
            HStack(spacing: 8) {
                searchSubmitButton(disabled: searchDisabled)
                askQuestionButton(disabled: askDisabled)
            }
        }
    }

    private func searchSubmitButton(disabled: Bool) -> some View {
        Button {
            submitSearch()
        } label: {
            Label("Search", systemImage: "magnifyingglass")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.paper)
                .frame(maxWidth: .infinity, minHeight: 44)
                .padding(.horizontal, 12)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(MemoedStyle.ink)
                )
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.42 : 1.0)
        .accessibilityIdentifier("memory.search.submit")
    }

    private func askQuestionButton(disabled: Bool) -> some View {
        Button {
            isSearchFocused = false
            Task { await model.submitTextQuestion() }
        } label: {
            Label("Ask a question", systemImage: "questionmark.bubble")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.ink)
                .frame(maxWidth: .infinity, minHeight: 44)
                .padding(.horizontal, 12)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(MemoedStyle.surface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: 1)
                )
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.42 : 1.0)
        .accessibilityIdentifier("memory.question.submit")
    }

    private func searchResultsSection(_ lookup: AppServices.Lookup) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Rectangle()
                .fill(MemoedStyle.line.opacity(0.8))
                .frame(height: 1)
                .accessibilityHidden(true)

            Text("Search results")
                .font(.caption.weight(.semibold))
                .foregroundStyle(MemoedStyle.muted)
                .accessibilityAddTraits(.isHeader)

            if lookup.cards.isEmpty {
                Text("No matching memories.")
                    .font(.body)
                    .foregroundStyle(MemoedStyle.muted)
                    .padding(.vertical, 8)
            } else {
                VStack(alignment: .leading, spacing: 12) {
                    ForEach(lookup.cards) { evidence in
                        evidenceCard(evidence)
                    }
                }
            }

            if lookup.withoutText > 0 {
                Text("Some originals are awaiting analysis.")
                    .font(.footnote)
                    .foregroundStyle(MemoedStyle.muted)
            }
            if lookup.truncated {
                Text("Search results cover a limited set of recent memories.")
                    .font(.footnote)
                    .foregroundStyle(MemoedStyle.muted)
            }
        }
    }

    private func evidenceCard(_ evidence: AppServices.Evidence) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Image(systemName: evidence.kind.symbolName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(MemoedStyle.muted)
                    .accessibilityHidden(true)
                Text(evidence.purpose.label)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(MemoedStyle.muted)
            }

            Text(evidence.excerpt)
                .font(MemoedStyle.passageFont(for: locale))
                .foregroundStyle(MemoedStyle.ink)
                .lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("memory.result.excerpt")

            Rectangle()
                .fill(MemoedStyle.line.opacity(0.65))
                .frame(height: 1)
                .accessibilityHidden(true)

            evidenceActionLayout(evidence)
                .disabled(model.captureActive)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(MemoedStyle.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(borderColor, lineWidth: 1)
        )
    }

    @ViewBuilder
    private func evidenceActionLayout(_ evidence: AppServices.Evidence) -> some View {
        if usesStackedLayout {
            VStack(alignment: .leading, spacing: 6) {
                Button("View original", systemImage: "doc.text") {
                    Task { await model.open(evidence) }
                }
                .foregroundStyle(MemoedStyle.accent)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .accessibilityIdentifier("memory.result.original")

                Button("Use in preparation", systemImage: "bookmark") {
                    Task { await model.prepare(evidence) }
                }
                .foregroundStyle(MemoedStyle.ink)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .accessibilityIdentifier("memory.result.prepare")

                Button("Share excerpt", systemImage: "square.and.arrow.up") {
                    Task { await model.previewShare(evidence) }
                }
                .disabled(model.shareBusy || model.saving)
                .foregroundStyle(MemoedStyle.muted)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .accessibilityIdentifier("memory.result.share")

                Button("Correct", systemImage: "pencil") {
                    Task { await model.edit(evidence) }
                }
                .foregroundStyle(MemoedStyle.muted)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .accessibilityIdentifier("memory.result.correct")
            }
            .font(.subheadline.weight(.medium))
        } else {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 12) {
                    Button("View original", systemImage: "doc.text") {
                        Task { await model.open(evidence) }
                    }
                    .foregroundStyle(MemoedStyle.accent)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("memory.result.original")

                    Spacer(minLength: 8)

                    Button("Use in preparation", systemImage: "bookmark") {
                        Task { await model.prepare(evidence) }
                    }
                    .foregroundStyle(MemoedStyle.ink)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("memory.result.prepare")
                }
                .font(.subheadline.weight(.medium))

                HStack(spacing: 12) {
                    Button("Share excerpt", systemImage: "square.and.arrow.up") {
                        Task { await model.previewShare(evidence) }
                    }
                    .disabled(model.shareBusy || model.saving)
                    .foregroundStyle(MemoedStyle.muted)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("memory.result.share")

                    Spacer(minLength: 8)

                    Button("Correct", systemImage: "pencil") {
                        Task { await model.edit(evidence) }
                    }
                    .foregroundStyle(MemoedStyle.muted)
                    .frame(minHeight: 44)
                    .accessibilityIdentifier("memory.result.correct")
                }
                .font(.footnote.weight(.medium))
            }
        }
    }

    // MARK: - Single Last Real Record (No Demo When Empty)

    private var recentRecordSection: some View {
        VStack(alignment: .leading, spacing: 0) {
            Rectangle()
                .fill(MemoedStyle.line.opacity(0.8))
                .frame(height: 1)
                .padding(.bottom, 14)
                .accessibilityHidden(true)

            HStack(alignment: .center, spacing: 8) {
                Text("Latest record")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(MemoedStyle.muted)
                    .accessibilityAddTraits(.isHeader)

                Spacer(minLength: 8)

                Button {
                    isSearchFocused = false
                    model.tab = .memory
                } label: {
                    HStack(spacing: 3) {
                        Text("See all")
                            .font(.caption.weight(.medium))
                        Image(systemName: "chevron.right")
                            .font(.system(size: 10, weight: .semibold))
                            .accessibilityHidden(true)
                    }
                    .foregroundStyle(MemoedStyle.accent)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(CapturePressButtonStyle())
                .accessibilityIdentifier("home.recent.viewAll")
            }
            .padding(.bottom, 4)

            if model.withholdsResults {
                Text("Checking for changes")
                    .font(.footnote)
                    .foregroundStyle(MemoedStyle.muted)
                    .padding(.vertical, 10)
            } else if model.ready, let latest = model.entries.first {
                recentRecordRow(latest)
            } else if model.ready {
                emptyRecentState
            }
        }
    }

    private var emptyRecentState: some View {
        Text("Your memories start here")
            .font(.footnote)
            .foregroundStyle(MemoedStyle.muted)
            .padding(.vertical, 10)
            .accessibilityIdentifier("memory.empty")
    }

    private func recentRecordRow(_ record: AppServices.Record) -> some View {
        let lines = splitBody(record.body)

        return Button {
            isSearchFocused = false
            Task { await model.open(record) }
        } label: {
            HStack(alignment: .center, spacing: 12) {
                CaptureRecentLeadingView(model: model, record: record)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 4) {
                        Text(record.kind.libraryLabel ?? record.purpose.label)
                        Text(verbatim: "·")
                            .accessibilityHidden(true)
                        Text(record.recordedAt, style: .date)
                            .monospacedDigit()
                    }
                    .font(.caption)
                    .foregroundStyle(MemoedStyle.muted)
                    .lineLimit(1)

                    if let headline = lines.headline {
                        Text(headline)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(MemoedStyle.ink)
                            .lineLimit(lines.detail == nil ? 2 : 1)
                            .multilineTextAlignment(.leading)
                    } else {
                        Text("Awaiting analysis")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(MemoedStyle.ink)
                            .lineLimit(1)
                    }

                    if let detail = lines.detail {
                        Text(detail)
                            .font(.footnote)
                            .foregroundStyle(MemoedStyle.muted)
                            .lineLimit(1)
                            .multilineTextAlignment(.leading)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(MemoedStyle.muted)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 13)
            .padding(.vertical, 11)
            .frame(maxWidth: .infinity, minHeight: 58, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .fill(MemoedStyle.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(borderColor.opacity(0.88), lineWidth: 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        .buttonStyle(CapturePressButtonStyle())
        .disabled(model.captureActive)
        .accessibilityHint(Text("View original"))
        .accessibilityIdentifier("home.recent")
    }

    // MARK: - Actions & Formatting

    private func startAudioRecording() {
        isSearchFocused = false
        micDeniedNotice = false
        Task {
            await model.startRecording()
            if !model.capture.isRecording, AVAudioApplication.shared.recordPermission == .denied {
                micDeniedNotice = true
            }
        }
    }

    private func triggerMediaAction(_ action: CaptureMediaAction) {
        isSearchFocused = false
        micDeniedNotice = false
        mediaAction = action
    }

    private func openEditor(purpose: AppServices.Purpose) {
        isSearchFocused = false
        micDeniedNotice = false
        model.editor = .init(purpose: purpose)
    }

    private func submitSearch() {
        isSearchFocused = false
        Task { await model.search() }
    }

    private func splitBody(_ raw: String?) -> (headline: String?, detail: String?) {
        guard let raw else { return (nil, nil) }
        let lines = raw
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        guard let first = lines.first else { return (nil, nil) }
        let rest = lines.dropFirst().joined(separator: " ")
        return (first, rest.isEmpty ? nil : rest)
    }
}

// MARK: - Local Original Search Scope Sheet

private struct CaptureScopeFilterSheet: View {
    @Bindable var model: MemoryModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        NavigationStack {
            List {
                Section {
                    ForEach(Array(AppServices.SearchScope.allCases), id: \.self) { scope in
                        Button {
                            model.changeSearchScope(scope)
                            dismiss()
                        } label: {
                            HStack(spacing: 12) {
                                Text(scope.title)
                                    .font(.body)
                                    .foregroundStyle(MemoedStyle.ink)

                                Spacer()

                                if model.searchScope == scope {
                                    Image(systemName: "checkmark")
                                        .font(.body.weight(.semibold))
                                        .foregroundStyle(MemoedStyle.accent)
                                        .accessibilityHidden(true)
                                }
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .accessibilityAddTraits(model.searchScope == scope ? .isSelected : [])
                        .accessibilityIdentifier(scopeIdentifier(scope))
                        .listRowBackground(MemoedStyle.surface)
                    }
                } footer: {
                    Text("Filters local original search on this device.")
                        .foregroundStyle(MemoedStyle.muted)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(MemoedStyle.paper)
            .navigationTitle("Search scope")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(MemoedStyle.ink)
                            .frame(minWidth: 44, minHeight: 44)
                            .accessibilityHidden(true)
                    }
                    .accessibilityLabel(Text("Close"))
                    .accessibilityIdentifier("sheet.close")
                }
            }
        }
        .presentationDetents(dynamicTypeSize >= .xxLarge ? [.medium, .large] : [.height(310), .medium])
        .presentationDragIndicator(.visible)
        .presentationBackground(MemoedStyle.paper)
    }

    private func scopeIdentifier(_ scope: AppServices.SearchScope) -> String {
        switch scope {
        case .all: "filter.scope.all"
        case .mine: "filter.scope.mine"
        case .saved: "filter.scope.saved"
        }
    }
}

// MARK: - Protected On-Demand Photo Thumbnail

private struct CaptureRecentLeadingView: View {
    private struct ThumbnailRequest: Hashable, Sendable {
        let key: String
        let canLoad: Bool
    }

    let model: MemoryModel
    let record: AppServices.Record
    @Environment(\.scenePhase) private var scenePhase
    @State private var thumbnail: UIImage?

    private var canLoadThumbnail: Bool {
        record.kind == .photo && scenePhase == .active && !model.withholdsResults && !model.captureActive
    }

    var body: some View {
        Group {
            if let thumbnail, record.kind == .photo, !model.withholdsResults {
                Image(uiImage: thumbnail)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 44, height: 44)
                    .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8, style: .continuous)
                            .strokeBorder(MemoedStyle.line, lineWidth: 0.75)
                    )
            } else {
                Image(systemName: record.kind.symbolName)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(MemoedStyle.ink)
                    .frame(width: 38, height: 38)
                    .background(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .fill(MemoedStyle.paper)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 9, style: .continuous)
                            .strokeBorder(MemoedStyle.line.opacity(0.85), lineWidth: 0.75)
                    )
            }
        }
        .accessibilityHidden(true)
        .task(id: ThumbnailRequest(key: record.mediaVersionKey, canLoad: canLoadThumbnail)) {
            guard canLoadThumbnail else {
                thumbnail = nil
                return
            }
            do {
                let data = try await model.previewPhotoData(record)
                guard !Task.isCancelled else { return }
                let decoded = await Task.detached(priority: .utility) {
                    Self.makeThumbnail(from: data)
                }.value
                guard !Task.isCancelled, canLoadThumbnail else { return }
                thumbnail = decoded
            } catch {
                thumbnail = nil
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { thumbnail = nil }
        }
    }

    nonisolated private static func makeThumbnail(from data: Data) -> UIImage? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                  kCGImageSourceCreateThumbnailFromImageAlways: true,
                  kCGImageSourceCreateThumbnailWithTransform: true,
                  kCGImageSourceThumbnailMaxPixelSize: 160,
              ] as CFDictionary) else { return nil }
        return UIImage(cgImage: cgImage)
    }
}

private struct CapturePressButtonStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.72 : 1.0)
            .scaleEffect(reduceMotion ? 1.0 : (configuration.isPressed ? 0.992 : 1.0))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
