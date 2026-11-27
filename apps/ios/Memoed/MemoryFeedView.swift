import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct MemoryFeedView: View {
    let model: MemoryModel

    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    @State private var selectedFilter: FeedScopeFilter = .all

    private var gutter: CGFloat { horizontalSizeClass == .regular ? 32 : 20 }
    private var increasedContrast: Bool { colorSchemeContrast == .increased }
    private var hairlineColor: Color {
        increasedContrast ? MemoedStyle.ink.opacity(0.45) : MemoedStyle.line
    }

    private var filteredEntries: [AppServices.Record] {
        guard !model.withholdsResults else { return [] }
        return model.entries.filter { selectedFilter.matches($0) }
    }

    private var dayGroups: [FeedDayGroup] {
        FeedDayGroup.build(from: filteredEntries)
    }

    private var entryVersionKeys: [String] {
        model.entries.map(\.mediaVersionKey)
    }

    var body: some View {
        let entries = filteredEntries
        let groups = dayGroups
        let paginationTriggerIDs = Set(model.entries.suffix(4).map(\.id))

        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if model.withholdsResults {
                    withheldState
                } else if !model.ready {
                    unreadyState
                } else {
                    if let message = model.message {
                        statusNotice(message)
                            .padding(.bottom, 10)
                    }

                    if selectedFilter != .all {
                        activeFilterChip
                            .padding(.bottom, 10)
                    }

                    if model.entries.isEmpty {
                        emptyLibraryState
                    } else if entries.isEmpty {
                        filteredEmptyState
                    } else {
                        ForEach(Array(groups.enumerated()), id: \.element.id) { groupIndex, group in
                            dayAnchor(group, isFirst: groupIndex == 0)

                            ForEach(Array(group.records.enumerated()), id: \.element.id) { recordIndex, record in
                                if recordIndex > 0 {
                                    hairline
                                }
                                feedRow(record)
                                    .onAppear {
                                        if paginationTriggerIDs.contains(record.id) {
                                            triggerOlderMemoriesLoadIfNeeded()
                                        }
                                    }
                            }
                        }

                        paginationFooter
                    }
                }
            }
            .frame(maxWidth: 660, alignment: .leading)
            .padding(.horizontal, gutter)
            .padding(.top, 8)
            .padding(.bottom, 32)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .accessibilityIdentifier("feed.scroll")
        .background(MemoedStyle.paper.ignoresSafeArea())
        .navigationTitle("Memories")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(MemoedStyle.paper, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                toolbarMenu
            }
        }
        .onChange(of: model.withholdsResults) { _, withheld in
            if withheld {
                FeedMediaCache.shared.invalidateAll()
                Task { await FeedMediaLoader.shared.invalidateAll() }
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .background {
                FeedMediaCache.shared.invalidateAll()
                Task { await FeedMediaLoader.shared.invalidateAll() }
            }
        }
        .onChange(of: entryVersionKeys) { _, keys in
            let valid = Set(keys)
            FeedMediaCache.shared.retain(keys: valid)
            Task { await FeedMediaLoader.shared.retain(keys: valid) }
        }
    }

    // MARK: - Toolbar Menu & Filter Chip

    private var toolbarMenu: some View {
        Menu {
            Picker("Scope", selection: $selectedFilter) {
                ForEach(FeedScopeFilter.allCases) { filter in
                    Text(filter.labelKey).tag(filter)
                }
            }

            Divider()

            Button {
                model.editor = .init(purpose: .record)
            } label: {
                Label("Write a note", systemImage: "square.and.pencil")
            }
            .disabled(!canCreateMemory)

            Button {
                model.editor = .init(purpose: .reference)
            } label: {
                Label("Save a reference", systemImage: "book.closed")
            }
            .disabled(!canCreateMemory)

            Button {
                model.tab = .capture
            } label: {
                Label("Capture", systemImage: "plus.circle")
            }
        } label: {
            Image(systemName: selectedFilter == .all ? "ellipsis" : "line.3.horizontal.decrease.circle")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(selectedFilter == .all ? MemoedStyle.ink : MemoedStyle.accent)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Circle())
                .accessibilityHidden(true)
        }
        .accessibilityLabel("Feed options")
        .accessibilityIdentifier("feed.menu")
    }

    private var canCreateMemory: Bool {
        model.ready && !model.saving && !model.captureActive && !model.withholdsResults
    }

    private var activeFilterChip: some View {
        Button {
            if reduceMotion {
                selectedFilter = .all
            } else {
                withAnimation(.easeOut(duration: 0.16)) {
                    selectedFilter = .all
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text(selectedFilter.labelKey)
                    .font(.caption.weight(.semibold))
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(MemoedStyle.accent)
            .padding(.horizontal, 11)
            .frame(minHeight: 32)
            .background(FeedColors.filterActiveBackground, in: Capsule(style: .continuous))
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(FeedColors.filterActiveBorder, lineWidth: 1)
            )
        }
        .buttonStyle(FeedRowPressStyle(reduceMotion: reduceMotion))
        .accessibilityLabel("Clear filter")
        .accessibilityValue(Text(selectedFilter.labelKey))
        .accessibilityIdentifier("feed.filter.clear")
    }

    // MARK: - Date Anchor & Hairline

    private func dayAnchor(_ group: FeedDayGroup, isFirst: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if !isFirst {
                hairline
                    .padding(.top, 4)
            }
            dayHeadingText(for: group.dayStart)
                .font(.footnote.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(MemoedStyle.muted)
                .padding(.top, isFirst ? 2 : 16)
                .padding(.bottom, 4)
                .accessibilityAddTraits(.isHeader)
        }
        .accessibilityIdentifier("feed.day.\(group.id)")
    }

    @ViewBuilder
    private func dayHeadingText(for dayStart: Date) -> some View {
        let formatted = dayStart.formatted(date: .long, time: .omitted)
        if Calendar.current.isDateInToday(dayStart) {
            Text("Today · \(formatted)")
        } else if Calendar.current.isDateInYesterday(dayStart) {
            Text("Yesterday · \(formatted)")
        } else {
            Text(verbatim: formatted)
        }
    }

    private var hairline: some View {
        Rectangle()
            .fill(hairlineColor.opacity(0.75))
            .frame(height: 0.75)
            .accessibilityHidden(true)
    }

    // MARK: - Feed Row

    private func feedRow(_ record: AppServices.Record) -> some View {
        Button {
            Task { await model.open(record) }
        } label: {
            VStack(alignment: .leading, spacing: 10) {
                rowHeader(record)
                rowBody(record)
                if let cue = discreetCue(for: record) {
                    HStack(spacing: 5) {
                        Image(systemName: cue.symbol)
                            .font(.caption2.weight(.semibold))
                            .accessibilityHidden(true)
                        Text(cue.label)
                            .font(.caption)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .foregroundStyle(cue.color)
                }
            }
            .padding(.vertical, 14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(FeedRowPressStyle(reduceMotion: reduceMotion))
        .disabled(model.captureActive || model.withholdsResults)
        .accessibilityLabel(accessibilitySummary(for: record))
        .accessibilityHint("View original")
        .accessibilityIdentifier("feed.row.\(record.id)")
    }

    private func rowHeader(_ record: AppServices.Record) -> some View {
        let origin = FeedOriginDescriptor(record: record)

        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                HStack(spacing: 5) {
                    Image(systemName: origin.symbol)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(origin.color)
                        .accessibilityHidden(true)
                    Text(origin.labelKey)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(origin.color)
                }
                Spacer(minLength: 8)
                rowTimeText(for: record, origin: origin)
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
            }

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: origin.symbol)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(origin.color)
                        .accessibilityHidden(true)
                    Text(origin.labelKey)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(origin.color)
                }
                rowTimeText(for: record, origin: origin)
                    .font(.caption)
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
            }
        }
    }

    @ViewBuilder
    private func rowTimeText(for record: AppServices.Record, origin: FeedOriginDescriptor) -> some View {
        let clock = record.recordedAt.formatted(date: .omitted, time: .shortened)
        if origin.isReading {
            Text("Saved \(clock)")
        } else if origin.isImportedMedia {
            Text("Imported \(clock)")
        } else {
            Text(verbatim: clock)
        }
    }

    // MARK: - Per-Kind Bodies

    @ViewBuilder
    private func rowBody(_ record: AppServices.Record) -> some View {
        if record.kind == .web || record.purpose == .reference {
            readingCardBody(record)
        } else {
            switch record.kind {
            case .photo:
                photoBody(record)
            case .video:
                videoBody(record)
            case .audio:
                audioBody(record)
            case .note, .web:
                noteBody(record)
            }
        }
    }

    private func photoBody(_ record: AppServices.Record) -> some View {
        let caption = record.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 9) {
            FeedPhotoFrame(model: model, record: record, borderColor: hairlineColor)

            if !caption.isEmpty {
                passageText(caption)
            }
        }
    }

    private func videoBody(_ record: AppServices.Record) -> some View {
        let caption = record.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 9) {
            FeedVideoFrame(model: model, record: record, borderColor: hairlineColor)

            if !caption.isEmpty {
                passageText(caption)
            }
        }
    }

    private func audioBody(_ record: AppServices.Record) -> some View {
        let transcript = record.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        return VStack(alignment: .leading, spacing: 9) {
            if !transcript.isEmpty {
                passageText(transcript)

                HStack(spacing: 6) {
                    Image(systemName: "waveform")
                        .font(.caption2.weight(.semibold))
                        .accessibilityHidden(true)
                    Text("Audio")
                        .font(.caption)
                }
                .foregroundStyle(MemoedStyle.muted)
            } else {
                HStack(spacing: 10) {
                    Image(systemName: "waveform")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(MemoedStyle.accent)
                        .accessibilityHidden(true)

                    VStack(alignment: .leading, spacing: 2) {
                        Text(record.isOwnCapture ? "Voice recording" : "Audio")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(MemoedStyle.ink)
                        Text(verbatim: model.mediaAnalysisDescription(record))
                            .font(.caption)
                            .foregroundStyle(MemoedStyle.muted)
                    }

                    Spacer(minLength: 8)

                    Image(systemName: "play.circle")
                        .font(.title3)
                        .foregroundStyle(MemoedStyle.muted)
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(FeedColors.fieldBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(hairlineColor, lineWidth: 0.75)
                )
            }
        }
    }

    private func noteBody(_ record: AppServices.Record) -> some View {
        let raw = record.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let split = FeedTextLayout.splitLeadAndBody(raw)

        return VStack(alignment: .leading, spacing: 5) {
            if let lead = split.lead {
                Text(verbatim: lead)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(MemoedStyle.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !split.body.isEmpty {
                passageText(split.body, lineLimit: 8)
            } else {
                Text(verbatim: model.mediaAnalysisDescription(record))
                    .font(.subheadline)
                    .foregroundStyle(MemoedStyle.muted)
            }
        }
    }

    private func readingCardBody(_ record: AppServices.Record) -> some View {
        let raw = record.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let parsed = FeedTextLayout.parseReading(raw)

        return VStack(alignment: .leading, spacing: 7) {
            if let title = parsed.title {
                Text(verbatim: title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(MemoedStyle.ink)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if !parsed.excerpt.isEmpty {
                passageText(parsed.excerpt, lineLimit: 8)
            } else {
                Text(verbatim: model.mediaAnalysisDescription(record))
                    .font(.subheadline)
                    .foregroundStyle(MemoedStyle.muted)
            }

            HStack(spacing: 4) {
                if let host = parsed.host {
                    Text(verbatim: host)
                    Text(verbatim: "·")
                }
                Text("Reference")
            }
            .font(.caption)
            .foregroundStyle(MemoedStyle.muted)
            .padding(.top, 1)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(MemoedStyle.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
                .strokeBorder(hairlineColor, lineWidth: 0.75)
        )
    }

    private func passageText(_ text: String, lineLimit: Int? = nil) -> some View {
        Text(verbatim: text)
            .font(MemoedStyle.passageFont(for: locale))
            .foregroundStyle(MemoedStyle.ink)
            .lineSpacing(6)
            .lineLimit(lineLimit)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
    }

    // MARK: - Discreet Cue

    private struct DiscreetCue {
        let symbol: String
        let label: LocalizedStringKey
        let color: Color
    }

    private func discreetCue(for record: AppServices.Record) -> DiscreetCue? {
        guard record.kind != .web, record.purpose != .reference else { return nil }
        if record.purpose == .plan {
            return DiscreetCue(symbol: "calendar", label: "Plan", color: MemoedStyle.muted)
        }
        if (record.kind == .photo || record.kind == .video), record.body == nil {
            return DiscreetCue(symbol: "clock", label: LocalizedStringKey(model.mediaAnalysisDescription(record)), color: MemoedStyle.muted)
        }
        return nil
    }

    // MARK: - Pagination & States

    @ViewBuilder
    private var paginationFooter: some View {
        if model.nextLibraryPage != nil {
            VStack(alignment: .center, spacing: 10) {
                if model.loadingOlder {
                    ProgressView()
                        .tint(MemoedStyle.muted)
                        .padding(.vertical, 16)
                } else {
                    Button("Show older memories") {
                        Task { await model.loadOlderMemories() }
                    }
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(MemoedStyle.accent)
                    .frame(minHeight: 44)
                    .disabled(model.saving || model.withholdsResults)
                    .accessibilityIdentifier("feed.loadOlder")
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 8)
            .onAppear {
                triggerOlderMemoriesLoadIfNeeded()
            }
        }
    }

    private func triggerOlderMemoriesLoadIfNeeded() {
        guard model.nextLibraryPage != nil, !model.loadingOlder, !model.saving, !model.withholdsResults else { return }
        Task { await model.loadOlderMemories() }
    }

    private var withheldState: some View {
        VStack(spacing: 12) {
            ProgressView()
                .tint(MemoedStyle.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 48)
    }

    @ViewBuilder
    private var unreadyState: some View {
        if model.loading {
            VStack(spacing: 12) {
                ProgressView()
                    .tint(MemoedStyle.muted)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 48)
        } else {
            VStack(alignment: .leading, spacing: 12) {
                if let message = model.message {
                    Text(message)
                        .font(.body)
                        .foregroundStyle(MemoedStyle.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button("Try opening memories again") {
                    Task { await model.load() }
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .frame(minHeight: 44)
            }
            .padding(.top, 20)
        }
    }

    private var emptyLibraryState: some View {
        VStack(alignment: .leading, spacing: 14) {
            Rectangle()
                .fill(MemoedStyle.ink)
                .frame(height: 1)
                .accessibilityHidden(true)

            Text("Your memories start here")
                .font(.title3.weight(.semibold))
                .foregroundStyle(MemoedStyle.ink)
                .padding(.top, 12)

            Text("Write a note you can find again when you need it.")
                .font(.body)
                .foregroundStyle(MemoedStyle.muted)
                .fixedSize(horizontal: false, vertical: true)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    writeNoteEmptyButton
                    captureEmptyButton
                }
                VStack(alignment: .leading, spacing: 8) {
                    writeNoteEmptyButton
                    captureEmptyButton
                }
            }
            .padding(.top, 4)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feed.empty")
    }

    private var writeNoteEmptyButton: some View {
        Button {
            model.editor = .init(purpose: .record)
        } label: {
            Label("Write a note", systemImage: "square.and.pencil")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.paper)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .background(Capsule(style: .continuous).fill(MemoedStyle.ink))
        }
        .disabled(!canCreateMemory)
        .accessibilityIdentifier("feed.empty.writeNote")
    }

    private var captureEmptyButton: some View {
        Button {
            model.tab = .capture
        } label: {
            Text("Capture")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(MemoedStyle.accent)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
        }
        .accessibilityIdentifier("feed.empty.capture")
    }

    private var filteredEmptyState: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("No memories in this filter.")
                .font(.body.weight(.medium))
                .foregroundStyle(MemoedStyle.ink)
                .padding(.top, 16)

            HStack(spacing: 14) {
                Button("Show all") {
                    selectedFilter = .all
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .frame(minHeight: 44)
                .accessibilityIdentifier("feed.empty.showAll")

                if model.nextLibraryPage != nil {
                    Button("Show older memories") {
                        Task { await model.loadOlderMemories() }
                    }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(MemoedStyle.muted)
                    .frame(minHeight: 44)
                    .disabled(model.loadingOlder || model.saving)
                    .accessibilityIdentifier("feed.loadOlder")
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feed.empty")
    }

    private func statusNotice(_ message: LocalizedStringKey) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Rectangle()
                .fill(MemoedStyle.accent)
                .frame(width: 2)
                .accessibilityHidden(true)

            Text(message)
                .font(.footnote)
                .foregroundStyle(MemoedStyle.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func accessibilitySummary(for record: AppServices.Record) -> String {
        let origin = FeedOriginDescriptor(record: record)
        var parts: [String] = [origin.localizedLabel]
        if let body = record.body?.trimmingCharacters(in: .whitespacesAndNewlines), !body.isEmpty {
            parts.append(body)
        } else {
            parts.append(model.mediaAnalysisDescription(record))
        }
        parts.append(record.recordedAt.formatted(date: .abbreviated, time: .shortened))
        return parts.joined(separator: ", ")
    }
}

// MARK: - Feed Scope Filter & Date Grouping

private enum FeedScopeFilter: String, CaseIterable, Identifiable {
    case all
    case mine
    case reference

    var id: String { rawValue }

    var labelKey: LocalizedStringKey {
        switch self {
        case .all: "All records"
        case .mine: "Your record"
        case .reference: "Saved reading"
        }
    }

    func matches(_ record: AppServices.Record) -> Bool {
        let isReading = record.kind == .web || record.purpose == .reference
        switch self {
        case .all: return true
        case .mine: return !isReading
        case .reference: return isReading
        }
    }
}

private struct FeedDayGroup: Identifiable {
    let id: String
    let dayStart: Date
    let records: [AppServices.Record]

    static func build(from records: [AppServices.Record], calendar: Calendar = .current) -> [FeedDayGroup] {
        var groups: [FeedDayGroup] = []
        var currentID: String?
        var currentStart: Date?
        var bucket: [AppServices.Record] = []

        func flush() {
            guard let id = currentID, let start = currentStart, !bucket.isEmpty else { return }
            groups.append(FeedDayGroup(id: id, dayStart: start, records: bucket))
            bucket = []
        }

        for record in records {
            let comps = calendar.dateComponents([.year, .month, .day], from: record.recordedAt)
            let dayID = String(format: "%04d-%02d-%02d", comps.year ?? 0, comps.month ?? 0, comps.day ?? 0)
            if dayID != currentID {
                flush()
                currentID = dayID
                currentStart = calendar.startOfDay(for: record.recordedAt)
            }
            bucket.append(record)
        }
        flush()
        return groups
    }
}

// MARK: - Authentic Provenance Descriptor

private struct FeedOriginDescriptor {
    let symbol: String
    let labelKey: LocalizedStringKey
    let localizedLabel: String
    let color: Color
    let isReading: Bool
    let isImportedMedia: Bool

    init(record: AppServices.Record) {
        if record.kind == .web || record.purpose == .reference {
            self.symbol = "book.closed"
            self.labelKey = "Saved reading"
            self.localizedLabel = String(localized: "Saved reading")
            self.color = MemoedStyle.accent
            self.isReading = true
            self.isImportedMedia = false
            return
        }

        self.isReading = false
        switch record.kind {
        case .note, .web:
            if record.purpose == .plan {
                self.symbol = "calendar"
                self.labelKey = "Plan"
                self.localizedLabel = String(localized: "Plan")
            } else {
                self.symbol = "square.and.pencil"
                self.labelKey = "My note"
                self.localizedLabel = String(localized: "My note")
            }
            self.color = MemoedStyle.ink
            self.isImportedMedia = false
        case .audio:
            self.symbol = "mic"
            if record.isOwnCapture {
                self.labelKey = "My recording"
                self.localizedLabel = String(localized: "My recording")
                self.color = MemoedStyle.ink
                self.isImportedMedia = false
            } else {
                self.labelKey = "Imported audio"
                self.localizedLabel = String(localized: "Imported audio")
                self.color = MemoedStyle.muted
                self.isImportedMedia = true
            }
        case .photo:
            if record.isOwnCapture {
                self.symbol = "camera"
                self.labelKey = "My photo"
                self.localizedLabel = String(localized: "My photo")
                self.color = MemoedStyle.ink
                self.isImportedMedia = false
            } else {
                self.symbol = "photo.on.rectangle"
                self.labelKey = "Imported photo"
                self.localizedLabel = String(localized: "Imported photo")
                self.color = MemoedStyle.muted
                self.isImportedMedia = true
            }
        case .video:
            if record.isOwnCapture {
                self.symbol = "video"
                self.labelKey = "My video"
                self.localizedLabel = String(localized: "My video")
                self.color = MemoedStyle.ink
                self.isImportedMedia = false
            } else {
                self.symbol = "film"
                self.labelKey = "Imported video"
                self.localizedLabel = String(localized: "Imported video")
                self.color = MemoedStyle.muted
                self.isImportedMedia = true
            }
        }
    }
}

// MARK: - Honest Text & Reading Layout Helpers

private enum FeedTextLayout {
    static func splitLeadAndBody(_ text: String) -> (lead: String?, body: String) {
        let lines = text.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard lines.count >= 2, let first = lines.first, first.count <= 44 else {
            return (nil, text)
        }
        return (first, lines.dropFirst().joined(separator: "\n"))
    }

    static func parseReading(_ text: String) -> (title: String?, excerpt: String, host: String?) {
        let lines = text.components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }

        var detectedHost: String?
        var nonURLLines: [String] = []
        for line in lines {
            if detectedHost == nil, let host = extractHost(from: line) {
                detectedHost = host
                if isStandaloneURL(line) { continue }
            }
            nonURLLines.append(line)
        }

        let effectiveLines = nonURLLines.isEmpty ? lines : nonURLLines
        if effectiveLines.count >= 2, let first = effectiveLines.first, first.count <= 60 {
            return (first, effectiveLines.dropFirst().joined(separator: "\n"), detectedHost)
        }
        return (nil, effectiveLines.joined(separator: "\n"), detectedHost)
    }

    private static func isStandaloneURL(_ line: String) -> Bool {
        guard !line.contains(" "),
              let url = URL(string: line),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              url.host != nil else { return false }
        return true
    }

    private static func extractHost(from line: String) -> String? {
        for token in line.split(whereSeparator: \.isWhitespace) {
            let trimmed = token.trimmingCharacters(in: CharacterSet(charactersIn: "()[]<>.,;\"'"))
            guard let url = URL(string: trimmed),
                  let scheme = url.scheme?.lowercased(),
                  scheme == "http" || scheme == "https",
                  let host = url.host, !host.isEmpty else { continue }
            return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        }
        return nil
    }
}

// MARK: - Spanning Photo & Video Poster Frames (Protected Bytes, Lazy, Off-Main-Thread)

private struct FeedPhotoFrame: View {
    let model: MemoryModel
    let record: AppServices.Record
    let borderColor: Color

    @State private var loadedImage: UIImage?
    @State private var loadedKey: String?
    @State private var loadState: FeedMediaLoadState = .idle

    private var displayedImage: UIImage? {
        guard !model.withholdsResults else { return nil }
        let local = loadedKey == record.mediaVersionKey ? loadedImage : nil
        return local ?? FeedMediaCache.shared.image(for: record.mediaVersionKey)
    }

    private var taskKey: String {
        "\(record.mediaVersionKey):\(model.withholdsResults):\(model.captureActive)"
    }

    var body: some View {
        FeedMediaBox(
            image: displayedImage,
            isLoading: loadState == .loading || (loadState == .idle && displayedImage == nil && !model.captureActive),
            borderColor: borderColor,
            fallbackSymbol: "photo.badge.exclamationmark",
            fallbackLabel: "Original photo unavailable"
        ) {
            EmptyView()
        }
        .task(id: taskKey) {
            await loadPhoto()
        }
    }

    private func loadPhoto() async {
        let key = record.mediaVersionKey
        guard !model.withholdsResults else {
            loadedImage = nil
            loadedKey = nil
            loadState = .idle
            return
        }
        if let cached = FeedMediaCache.shared.image(for: key) {
            loadedImage = cached
            loadedKey = key
            loadState = .loaded
            return
        }
        guard !model.captureActive else {
            loadState = .idle
            return
        }

        loadState = .loading
        do {
            let bytes = try await model.previewPhotoData(record)
            try Task.checkCancellation()
            guard !model.withholdsResults, record.mediaVersionKey == key else { return }
            let decoded = await FeedMediaLoader.shared.decodePhoto(data: bytes, key: key)
            try Task.checkCancellation()
            guard !model.withholdsResults, record.mediaVersionKey == key else { return }
            if let decoded {
                let uiImage = UIImage(cgImage: decoded.image)
                FeedMediaCache.shared.store(image: uiImage, duration: nil, for: key)
                loadedImage = uiImage
                loadedKey = key
                loadState = .loaded
            } else {
                FeedMediaCache.shared.remove(for: key)
                loadedImage = nil
                loadedKey = nil
                loadState = .unavailable
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled else { return }
            FeedMediaCache.shared.remove(for: key)
            loadedImage = nil
            loadedKey = nil
            loadState = .unavailable
        }
    }
}

private struct FeedVideoFrame: View {
    let model: MemoryModel
    let record: AppServices.Record
    let borderColor: Color

    @State private var posterImage: UIImage?
    @State private var durationSeconds: TimeInterval?
    @State private var loadedKey: String?
    @State private var loadState: FeedMediaLoadState = .idle

    private var displayedImage: UIImage? {
        guard !model.withholdsResults else { return nil }
        let local = loadedKey == record.mediaVersionKey ? posterImage : nil
        return local ?? FeedMediaCache.shared.image(for: record.mediaVersionKey)
    }

    private var displayedDuration: TimeInterval? {
        guard !model.withholdsResults else { return nil }
        let local = loadedKey == record.mediaVersionKey ? durationSeconds : nil
        return local ?? FeedMediaCache.shared.duration(for: record.mediaVersionKey)
    }

    private var taskKey: String {
        "\(record.mediaVersionKey):\(model.withholdsResults):\(model.captureActive)"
    }

    var body: some View {
        FeedMediaBox(
            image: displayedImage,
            isLoading: loadState == .loading || (loadState == .idle && displayedImage == nil && !model.captureActive),
            borderColor: borderColor,
            fallbackSymbol: "film",
            fallbackLabel: "Open video"
        ) {
            ZStack {
                Circle()
                    .fill(.black.opacity(0.52))
                    .frame(width: 48, height: 48)
                    .overlay {
                        Image(systemName: "play.fill")
                            .font(.headline)
                            .foregroundStyle(.white)
                            .offset(x: 2)
                    }

                VStack {
                    Spacer()
                    HStack {
                        Spacer()
                        HStack(spacing: 4) {
                            Image(systemName: "speaker.slash.fill")
                                .font(.system(size: 10, weight: .semibold))
                            if let duration = displayedDuration, duration > 0 {
                                Text(verbatim: Self.formattedDuration(duration))
                                    .font(.caption2.weight(.semibold))
                                    .monospacedDigit()
                            } else {
                                Text("Video")
                                    .font(.caption2.weight(.semibold))
                            }
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .background(.black.opacity(0.66), in: Capsule(style: .continuous))
                    }
                }
                .padding(10)
            }
        }
        .task(id: taskKey) {
            await loadPoster()
        }
    }

    private func loadPoster() async {
        let key = record.mediaVersionKey
        guard !model.withholdsResults else {
            posterImage = nil
            durationSeconds = nil
            loadedKey = nil
            loadState = .idle
            return
        }
        if let cached = FeedMediaCache.shared.image(for: key) {
            posterImage = cached
            durationSeconds = FeedMediaCache.shared.duration(for: key)
            loadedKey = key
            loadState = .loaded
            return
        }
        guard !model.captureActive else {
            loadState = .idle
            return
        }

        loadState = .loading
        let decoded = await FeedMediaLoader.shared.loadVideoPoster(key: key) { [model, record] in
            try await model.readLibraryOriginal(record)
        }
        guard !Task.isCancelled, !model.withholdsResults, record.mediaVersionKey == key else { return }
        if let decoded {
            let uiImage = UIImage(cgImage: decoded.image)
            FeedMediaCache.shared.store(image: uiImage, duration: decoded.durationSeconds, for: key)
            posterImage = uiImage
            durationSeconds = decoded.durationSeconds
            loadedKey = key
            loadState = .loaded
        } else {
            FeedMediaCache.shared.remove(for: key)
            posterImage = nil
            durationSeconds = nil
            loadedKey = nil
            loadState = .unavailable
        }
    }

    private static func formattedDuration(_ seconds: TimeInterval) -> String {
        let clamped = max(0, Int(seconds.rounded(.down)))
        return String(format: "%02d:%02d", clamped / 60, clamped % 60)
    }
}

private enum FeedMediaLoadState {
    case idle
    case loading
    case loaded
    case unavailable
}

private struct FeedMediaBox<Overlay: View>: View {
    let image: UIImage?
    let isLoading: Bool
    let borderColor: Color
    let fallbackSymbol: String
    let fallbackLabel: LocalizedStringKey
    @ViewBuilder let overlay: () -> Overlay

    var body: some View {
        Group {
            if let image {
                ZStack {
                    Color.clear
                        .aspectRatio(4.0 / 5.0, contentMode: .fit)
                        .overlay {
                            Image(uiImage: image)
                                .resizable()
                                .scaledToFill()
                        }
                        .clipped()
                    overlay()
                }
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: 0.75)
                )
            } else if isLoading {
                ZStack {
                    FeedColors.fieldBackground
                    ProgressView().tint(MemoedStyle.muted)
                }
                .aspectRatio(4.0 / 5.0, contentMode: .fit)
                .frame(maxWidth: .infinity)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: 0.75)
                )
            } else {
                HStack(spacing: 10) {
                    Image(systemName: fallbackSymbol)
                        .font(.subheadline)
                        .foregroundStyle(MemoedStyle.muted)
                    Text(fallbackLabel)
                        .font(.footnote)
                        .foregroundStyle(MemoedStyle.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(13)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(FeedColors.fieldBackground, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .strokeBorder(borderColor, lineWidth: 0.75)
                )
            }
        }
        .accessibilityHidden(true)
    }
}

// MARK: - Bounded Cache & Background Media Loader (Swift 6 Safe)

@MainActor
private final class FeedMediaCache {
    static let shared = FeedMediaCache()

    private let imageCache = NSCache<NSString, UIImage>()
    private var durationCache: [String: TimeInterval] = [:]
    private var keys: Set<String> = []

    private init() {
        imageCache.countLimit = 24
        imageCache.totalCostLimit = 24 * 1_024 * 1_024
    }

    func image(for key: String) -> UIImage? {
        imageCache.object(forKey: key as NSString)
    }

    func duration(for key: String) -> TimeInterval? {
        durationCache[key]
    }

    func store(image: UIImage, duration: TimeInterval?, for key: String) {
        let pixelCost = Int(image.size.width * image.scale * image.size.height * image.scale * 4)
        imageCache.setObject(image, forKey: key as NSString, cost: max(1, pixelCost))
        if let duration { durationCache[key] = duration }
        keys.insert(key)
    }

    func remove(for key: String) {
        imageCache.removeObject(forKey: key as NSString)
        durationCache.removeValue(forKey: key)
        keys.remove(key)
    }

    func retain(keys validKeys: Set<String>) {
        let obsolete = keys.subtracting(validKeys)
        for key in obsolete {
            remove(for: key)
        }
    }

    func invalidateAll() {
        imageCache.removeAllObjects()
        durationCache.removeAll()
        keys.removeAll()
    }
}

private actor FeedMediaLoader {
    struct DecodedMedia: Sendable {
        let image: CGImage
        let durationSeconds: TimeInterval?
    }

    static let shared = FeedMediaLoader()

    private var decodedCache: [String: DecodedMedia] = [:]
    private var lruOrder: [String] = []
    private var activeVideoDecode = false
    private var videoWaiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []
    private var invalidationEpoch: UInt64 = 0
    private let maxEntries = 24

    func decodePhoto(data: Data, key: String) async -> DecodedMedia? {
        if let cached = decodedCache[key] { return cached }
        let epoch = invalidationEpoch
        let cgImage = await Task.detached(priority: .utility) {
            Self.downsamplePhoto(data, maxPixelSize: 1_200)
        }.value
        guard epoch == invalidationEpoch, !Task.isCancelled, let cgImage else { return nil }
        let media = DecodedMedia(image: cgImage, durationSeconds: nil)
        store(media, for: key)
        return media
    }

    func loadVideoPoster(key: String, fetchBytes: @Sendable () async throws -> Data) async -> DecodedMedia? {
        if let cached = decodedCache[key] { return cached }
        guard await acquireVideoSlot() else { return nil }
        defer { releaseVideoSlot() }

        if let cached = decodedCache[key] { return cached }
        let epoch = invalidationEpoch
        guard !Task.isCancelled else { return nil }
        guard let data = try? await fetchBytes(), epoch == invalidationEpoch, !Task.isCancelled else { return nil }
        let media = await Task.detached(priority: .utility) {
            await Self.extractVideoPoster(from: data)
        }.value
        guard epoch == invalidationEpoch, !Task.isCancelled, let media else { return nil }
        store(media, for: key)
        return media
    }

    func retain(keys validKeys: Set<String>) {
        decodedCache = decodedCache.filter { validKeys.contains($0.key) }
        lruOrder.removeAll { !validKeys.contains($0) }
    }

    func invalidateAll() {
        invalidationEpoch &+= 1
        decodedCache.removeAll()
        lruOrder.removeAll()
        let pending = videoWaiters
        videoWaiters.removeAll()
        for waiter in pending {
            waiter.continuation.resume(returning: false)
        }
    }

    private func store(_ media: DecodedMedia, for key: String) {
        decodedCache[key] = media
        lruOrder.removeAll { $0 == key }
        lruOrder.append(key)
        while lruOrder.count > maxEntries {
            let oldest = lruOrder.removeFirst()
            decodedCache.removeValue(forKey: oldest)
        }
    }

    private func acquireVideoSlot() async -> Bool {
        if !activeVideoDecode {
            activeVideoDecode = true
            return true
        }
        let waiterID = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(returning: false)
                } else if !activeVideoDecode {
                    activeVideoDecode = true
                    continuation.resume(returning: true)
                } else {
                    videoWaiters.append((id: waiterID, continuation: continuation))
                }
            }
        } onCancel: {
            Task { await self.cancelVideoWaiter(waiterID) }
        }
    }

    private func cancelVideoWaiter(_ id: UUID) {
        guard let index = videoWaiters.firstIndex(where: { $0.id == id }) else { return }
        let waiter = videoWaiters.remove(at: index)
        waiter.continuation.resume(returning: false)
    }

    private func releaseVideoSlot() {
        if let next = videoWaiters.first {
            videoWaiters.removeFirst()
            next.continuation.resume(returning: true)
        } else {
            activeVideoDecode = false
        }
    }

    nonisolated private static func downsamplePhoto(_ data: Data, maxPixelSize: Int) -> CGImage? {
        let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
        guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
            return nil
        }
        let thumbOptions: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixelSize,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOptions as CFDictionary)
    }

    nonisolated private static func extractVideoPoster(from data: Data) async -> DecodedMedia? {
        guard !data.isEmpty, !Task.isCancelled else { return nil }
        let format = sniffVideoFormat(data)
        let resource = FeedVideoMemoryResource(data: data, contentType: format.contentType, pathExtension: format.fileExtension)
        let asset = AVURLAsset(url: resource.url, options: [
            AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
            AVURLAssetOverrideMIMETypeKey: format.mimeType,
        ])
        let queue = DispatchQueue(label: "memoed.feed.video-poster")
        asset.resourceLoader.setDelegate(resource, queue: queue)
        defer {
            asset.cancelLoading()
            withExtendedLifetime(resource) {}
        }

        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 960, height: 960)
        generator.requestedTimeToleranceBefore = .positiveInfinity
        generator.requestedTimeToleranceAfter = .positiveInfinity
        defer { generator.cancelAllCGImageGeneration() }

        do {
            let durationTime = try? await asset.load(.duration)
            try Task.checkCancellation()
            let result = try await generator.image(at: .zero)
            try Task.checkCancellation()
            let seconds: TimeInterval? = {
                guard let durationTime, durationTime.isNumeric else { return nil }
                let value = CMTimeGetSeconds(durationTime)
                return value.isFinite && value > 0 ? value : nil
            }()
            return DecodedMedia(image: result.image, durationSeconds: seconds)
        } catch {
            return nil
        }
    }

    nonisolated private static func sniffVideoFormat(_ data: Data) -> (contentType: String, mimeType: String, fileExtension: String) {
        if data.count >= 12,
           data.dropFirst(4).prefix(4).elementsEqual("ftyp".utf8),
           data.dropFirst(8).prefix(4).elementsEqual("qt  ".utf8) {
            return (UTType.quickTimeMovie.identifier, "video/quicktime", "mov")
        }
        return (UTType.mpeg4Movie.identifier, "video/mp4", "mp4")
    }
}

private final class FeedVideoMemoryResource: NSObject, AVAssetResourceLoaderDelegate, @unchecked Sendable {
    let url: URL
    private let data: Data
    private let contentType: String

    init(data: Data, contentType: String, pathExtension: String) {
        self.data = data
        self.contentType = contentType
        self.url = URL(string: "memoed-feed-video://poster/\(UUID().uuidString).\(pathExtension)")!
    }

    func resourceLoader(_ resourceLoader: AVAssetResourceLoader,
                        shouldWaitForLoadingOfRequestedResource loadingRequest: AVAssetResourceLoadingRequest) -> Bool {
        guard loadingRequest.request.url == url else { return false }
        if let info = loadingRequest.contentInformationRequest {
            info.contentType = contentType
            info.contentLength = Int64(data.count)
            info.isByteRangeAccessSupported = true
            info.isEntireLengthAvailableOnDemand = true
        }
        if let range = loadingRequest.dataRequest {
            let requested = range.requestedOffset
            let offset = max(requested, range.currentOffset)
            guard requested >= 0, offset <= data.count, range.requestedLength >= 0 else { return false }
            let remaining = range.requestsAllDataToEndOfResource
                ? data.count - Int(offset)
                : range.requestedLength - Int(offset - requested)
            guard remaining >= 0 else { return false }
            let count = min(remaining, data.count - Int(offset))
            let start = data.startIndex + Int(offset)
            range.respond(with: data.subdata(in: start..<(start + count)))
        }
        loadingRequest.finishLoading()
        return true
    }
}

// MARK: - Feed Styling Helpers (Native Light & Dark)

private enum FeedColors {
    static let fieldBackground = adaptive(light: 0xF6F7F5, dark: 0x20231F)
    static let filterActiveBackground = adaptive(light: 0xE9EFFA, dark: 0x212D46)
    static let filterActiveBorder = adaptive(light: 0xB8C8ED, dark: 0x4E6EB0)

    private static func adaptive(light: UInt32, dark: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat((rgb >> 16) & 255) / 255,
                green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255,
                alpha: 1
            )
        })
    }
}

private struct FeedRowPressStyle: ButtonStyle {
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.74 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
