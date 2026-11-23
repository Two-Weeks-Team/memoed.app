import SwiftUI
import UIKit

private enum PreparationRoute: Hashable {
    case plan(String)
    case source(String)
}

struct PreparationView: View {
    let model: MemoryModel

    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var isCreateSheetPresented = false
    @State private var isSettingsSheetPresented = false
    @State private var selectedRoute: PreparationRoute?

    private var gutter: CGFloat { horizontalSizeClass == .regular ? 32 : 22 }
    private var increasedContrast: Bool { colorSchemeContrast == .increased }
    private var hairlineColor: Color {
        increasedContrast ? MemoedStyle.ink.opacity(0.45) : MemoedStyle.line
    }

    private var livePlans: [AppServices.Plan] {
        model.withholdsResults ? [] : model.preparationPlans
    }

    private var livePreparations: [AppServices.Preparation] {
        model.withholdsResults ? [] : model.preparation
    }

    private var totalNeedsReviewCount: Int {
        model.preparationReviewCount
    }

    private var firstAttentionPlan: AppServices.Plan? {
        livePlans.first { $0.needsReviewCount > 0 }
    }

    private var correctedCount: Int {
        livePreparations.filter(\.corrected).count
    }

    private var canCreatePlan: Bool {
        model.ready && !model.withholdsResults && !model.captureActive && !model.saving
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                headingBlock

                if model.withholdsResults {
                    withheldBlock
                } else if !model.ready {
                    unreadyBlock
                } else {
                    if let message = model.message {
                        editorialNoticeLine(message: message, accent: MemoedStyle.accent, symbol: "info.circle")
                            .padding(.bottom, 16)
                    }

                    if livePlans.isEmpty && livePreparations.isEmpty {
                        emptyStateBlock
                    } else {
                        if let attentionPlan = firstAttentionPlan {
                            attentionCallout(for: attentionPlan)
                                .padding(.bottom, 20)
                        }

                        if correctedCount > 0 {
                            correctedNoticeBlock
                                .padding(.bottom, 20)
                        }

                        if !livePlans.isEmpty {
                            plansListBlock
                                .padding(.bottom, livePreparations.isEmpty ? 0 : 24)
                        }

                        if !livePreparations.isEmpty {
                            preparedItemsBlock
                        }

                        utilityFooterBlock
                            .padding(.top, 24)
                    }
                }
            }
            .frame(maxWidth: 740, alignment: .leading)
            .padding(.horizontal, gutter)
            .padding(.top, 10)
            .padding(.bottom, 36)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .accessibilityIdentifier("prep.home")
        .background(MemoedStyle.paper.ignoresSafeArea())
        .navigationTitle("Preparation")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(MemoedStyle.paper, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            brandToolbarItem
            ToolbarItem(placement: .principal) {
                Text(verbatim: "")
                    .accessibilityHidden(true)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button {
                    isCreateSheetPresented = true
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(MemoedStyle.ink)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Circle())
                        .accessibilityHidden(true)
                }
                .disabled(!canCreatePlan)
                .accessibilityLabel("Create preparation")
                .accessibilityIdentifier("prep.createButton")

                Button {
                    isSettingsSheetPresented = true
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(MemoedStyle.ink)
                        .frame(minWidth: 44, minHeight: 44)
                        .contentShape(Circle())
                        .accessibilityHidden(true)
                }
                .disabled(model.captureActive)
                .accessibilityLabel("Options")
                .accessibilityIdentifier("settings.open")
            }
        }
        .navigationDestination(item: $selectedRoute) { route in
            switch route {
            case .plan(let planID):
                PreparationPlanDetailView(model: model, planID: planID)
            case .source(let sourceID):
                PreparationSourceDetailView(model: model, sourceID: sourceID)
            }
        }
        .sheet(isPresented: $isCreateSheetPresented) {
            CreatePreparationSheet(model: model) { createdPlanID in
                if let createdPlanID {
                    selectedRoute = .plan(createdPlanID)
                }
            }
        }
        .sheet(isPresented: $isSettingsSheetPresented) {
            ProductSettingsSheet()
        }
    }

    // MARK: - Navigation Chrome & Editorial Header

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
            .accessibilityIdentifier("prep.brand")
    }

    private var headingBlock: some View {
        let headingSize = PrepTypography.scaledPointSize(
            base: 36,
            textStyle: .largeTitle,
            dynamicTypeSize: dynamicTypeSize
        )

        return VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 12) {
                    Text("Preparation")
                        .font(.system(size: headingSize, weight: .bold))
                        .tracking(-0.6)
                        .foregroundStyle(MemoedStyle.ink)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("prep.heading")

                    if !model.withholdsResults && (!livePlans.isEmpty || !livePreparations.isEmpty) {
                        summaryCountsText
                    }
                }

                VStack(alignment: .leading, spacing: 4) {
                    Text("Preparation")
                        .font(.system(size: headingSize, weight: .bold))
                        .tracking(-0.6)
                        .foregroundStyle(MemoedStyle.ink)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("prep.heading")

                    if !model.withholdsResults && (!livePlans.isEmpty || !livePreparations.isEmpty) {
                        summaryCountsText
                    }
                }
            }

            Text("Originals and corrections stay separate. Changes update only affected preparation items.")
                .font(.footnote)
                .foregroundStyle(MemoedStyle.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 6)
        .padding(.bottom, 20)
    }

    private var summaryCountsText: some View {
        HStack(spacing: 6) {
            if !livePlans.isEmpty {
                planCountLabel(livePlans.count)
                if totalNeedsReviewCount > 0 {
                    Text(verbatim: "·")
                    reviewCountLabel(totalNeedsReviewCount)
                        .foregroundStyle(PrepColors.cautionInk)
                }
                if !livePreparations.isEmpty {
                    Text(verbatim: "·")
                }
            }
            if !livePreparations.isEmpty {
                itemCountLabel(livePreparations.count)
            }
            if correctedCount > 0 {
                Text(verbatim: "·")
                correctedCountLabel(correctedCount)
                    .foregroundStyle(MemoedStyle.accent)
            }
        }
        .font(.subheadline)
        .monospacedDigit()
        .foregroundStyle(MemoedStyle.muted)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("prep.summary")
    }

    // MARK: - Authentic Attention & Correction Callouts

    private func attentionCallout(for plan: AppServices.Plan) -> some View {
        Button {
            selectedRoute = .plan(plan.id)
        } label: {
            HStack(alignment: .top, spacing: 12) {
                Rectangle()
                    .fill(PrepColors.cautionInk)
                    .frame(width: 2)
                    .accessibilityHidden(true)

                Image(systemName: "exclamationmark.circle")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(PrepColors.cautionInk)
                    .padding(.top, 1)
                    .accessibilityHidden(true)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Needs review")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PrepColors.cautionInk)
                    Text("Some memories in \(plan.title) changed or were removed.")
                        .font(.subheadline)
                        .foregroundStyle(MemoedStyle.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 8)

                Image(systemName: "chevron.right")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(MemoedStyle.muted)
                    .padding(.top, 3)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(PrepRowPressStyle(reduceMotion: reduceMotion))
        .accessibilityIdentifier("prep.attentionBanner")
    }

    private var correctedNoticeBlock: some View {
        HStack(alignment: .top, spacing: 12) {
            Rectangle()
                .fill(MemoedStyle.accent)
                .frame(width: 2)
                .accessibilityHidden(true)

            Image(systemName: "pencil")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .padding(.top, 2)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                Text("Your correction")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(MemoedStyle.accent)
                Text("Corrected memories show your updated text while original records stay unchanged.")
                    .font(.subheadline)
                    .foregroundStyle(MemoedStyle.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("prep.correctedNotice")
    }

    // MARK: - Persisted Plans Section (`model.preparationPlans`)

    private var plansListBlock: some View {
        VStack(alignment: .leading, spacing: 0) {
            Rectangle()
                .fill(MemoedStyle.ink)
                .frame(height: 1)
                .accessibilityHidden(true)

            ForEach(Array(livePlans.enumerated()), id: \.element.id) { index, plan in
                if index > 0 {
                    Rectangle()
                        .fill(hairlineColor)
                        .frame(height: 1)
                        .accessibilityHidden(true)
                }
                planRow(plan)
            }
        }
    }

    private func planRow(_ plan: AppServices.Plan) -> some View {
        Button {
            selectedRoute = .plan(plan.id)
        } label: {
            VStack(alignment: .leading, spacing: 10) {
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(plan.createdAt.formatted(date: .abbreviated, time: .omitted))
                            .font(.footnote.weight(.medium))
                            .monospacedDigit()
                            .foregroundStyle(MemoedStyle.muted)

                        Spacer(minLength: 8)

                        localBadge
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Text(plan.createdAt.formatted(date: .abbreviated, time: .omitted))
                            .font(.footnote.weight(.medium))
                            .monospacedDigit()
                            .foregroundStyle(MemoedStyle.muted)
                        localBadge
                    }
                }

                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    Text(verbatim: plan.title)
                        .font(.title3.weight(.bold))
                        .tracking(-0.35)
                        .foregroundStyle(MemoedStyle.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)

                    Spacer(minLength: 8)

                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(MemoedStyle.muted)
                        .accessibilityHidden(true)
                }

                if !plan.goal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Text(verbatim: plan.goal)
                        .font(MemoedStyle.passageFont(for: locale))
                        .foregroundStyle(MemoedStyle.ink)
                        .lineSpacing(6)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }

                HStack(spacing: 10) {
                    itemCountLabel(plan.records.count)
                        .font(.footnote)
                        .monospacedDigit()
                        .foregroundStyle(MemoedStyle.muted)

                    if plan.needsReviewCount > 0 {
                        Label {
                            reviewCountLabel(plan.needsReviewCount)
                        } icon: {
                            Image(systemName: "exclamationmark.circle")
                                .accessibilityHidden(true)
                        }
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(PrepColors.cautionInk)
                    }
                }
            }
            .padding(.vertical, 18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(PrepRowPressStyle(reduceMotion: reduceMotion))
        .accessibilityIdentifier("prep.planRow.\(plan.id)")
    }

    private var localBadge: some View {
        Text("On this device")
            .font(.caption.weight(.medium))
            .foregroundStyle(MemoedStyle.muted)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(Capsule(style: .continuous).fill(PrepColors.fieldBackground))
            .overlay(
                Capsule(style: .continuous)
                    .strokeBorder(increasedContrast ? MemoedStyle.ink : PrepColors.fieldBorder, lineWidth: 1)
            )
    }

    // MARK: - Loose Stored Preparation Items (`model.preparation`)

    private var preparedItemsBlock: some View {
        VStack(alignment: .leading, spacing: 0) {
            Rectangle()
                .fill(MemoedStyle.ink)
                .frame(height: 1)
                .accessibilityHidden(true)

            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text("Prepared memories")
                    .font(.callout.weight(.semibold))
                    .tracking(-0.3)
                    .foregroundStyle(MemoedStyle.ink)
                    .accessibilityAddTraits(.isHeader)

                Spacer(minLength: 8)

                itemCountLabel(livePreparations.count)
                    .font(.footnote)
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
            }
            .padding(.top, 14)
            .padding(.bottom, 6)

            ForEach(Array(livePreparations.enumerated()), id: \.element.id) { index, item in
                if index > 0 {
                    Rectangle()
                        .fill(hairlineColor.opacity(0.8))
                        .frame(height: 1)
                        .accessibilityHidden(true)
                }
                preparedItemRow(item)
            }
        }
    }

    private func preparedItemRow(_ item: AppServices.Preparation) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    provenanceLine(for: item)
                    Spacer(minLength: 8)
                    if item.corrected {
                        correctionBadge(for: item)
                    }
                }

                VStack(alignment: .leading, spacing: 4) {
                    provenanceLine(for: item)
                    if item.corrected {
                        correctionBadge(for: item)
                    }
                }
            }

            // Standalone Text keeps exact text or honest media kind name visible (`preparation.excerpt`).
            if item.hasTextExcerpt {
                Text(verbatim: item.trimmedExcerpt)
                    .font(MemoedStyle.passageFont(for: locale))
                    .foregroundStyle(MemoedStyle.ink)
                    .lineSpacing(6)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("preparation.excerpt")
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text(item.record.preparationKindDisplayKey)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(MemoedStyle.ink)
                        .accessibilityIdentifier("preparation.excerpt")
                    Text("Awaiting analysis")
                        .font(.caption)
                        .foregroundStyle(MemoedStyle.muted)
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 14) {
                    openOriginalButton(for: item)
                    itemDetailLink(for: item)
                }
                VStack(alignment: .leading, spacing: 6) {
                    openOriginalButton(for: item)
                    itemDetailLink(for: item)
                }
            }
        }
        .padding(.vertical, 16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("preparation.row.\(item.sourceID)")
    }

    private func provenanceLine(for item: AppServices.Preparation) -> some View {
        HStack(spacing: 5) {
            Image(systemName: item.originSymbol)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(item.isReference ? MemoedStyle.accent : MemoedStyle.ink)
                .accessibilityHidden(true)

            Text(item.purpose.label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(item.isReference ? MemoedStyle.accent : MemoedStyle.ink)

            Text(verbatim: "·")
                .font(.caption)
                .foregroundStyle(MemoedStyle.muted)

            Text(item.record.recordedAt.formatted(date: .abbreviated, time: .shortened))
                .font(.caption)
                .monospacedDigit()
                .foregroundStyle(MemoedStyle.muted)
        }
    }

    private func correctionBadge(for item: AppServices.Preparation) -> some View {
        Label("Your correction", systemImage: "pencil")
            .font(.caption.weight(.semibold))
            .foregroundStyle(MemoedStyle.accent)
            .accessibilityIdentifier("prep.item.corrected.\(item.sourceID)")
    }

    private func openOriginalButton(for item: AppServices.Preparation) -> some View {
        Button {
            Task { await model.openPreparationSource(item) }
        } label: {
            Label("View original", systemImage: "doc.text")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.captureActive || model.withholdsResults)
        .accessibilityIdentifier("preparation.original")
    }

    private func itemDetailLink(for item: AppServices.Preparation) -> some View {
        Button {
            selectedRoute = .source(item.sourceID)
        } label: {
            HStack(spacing: 4) {
                Text("Details")
                    .font(.footnote.weight(.medium))
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(MemoedStyle.muted)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("prep.item.detail.\(item.sourceID)")
    }

    // MARK: - Empty, Withheld, Unready & Footer States

    private var emptyStateBlock: some View {
        VStack(alignment: .leading, spacing: 14) {
            Rectangle()
                .fill(MemoedStyle.ink)
                .frame(height: 1)
                .accessibilityHidden(true)

            Text("No preparation yet")
                .font(.title3.weight(.semibold))
                .foregroundStyle(MemoedStyle.ink)
                .padding(.top, 12)

            Text("Add a memory from your search results to use it here.")
                .font(.body)
                .foregroundStyle(MemoedStyle.muted)
                .fixedSize(horizontal: false, vertical: true)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 10) {
                    emptyCreateButton
                    emptySearchButton
                }
                VStack(alignment: .leading, spacing: 8) {
                    emptyCreateButton
                    emptySearchButton
                }
            }
            .padding(.top, 4)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("prep.emptyState")
    }

    private var emptyCreateButton: some View {
        Button {
            isCreateSheetPresented = true
        } label: {
            Label("Create preparation", systemImage: "plus")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.paper)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .background(Capsule(style: .continuous).fill(MemoedStyle.ink))
        }
        .disabled(!canCreatePlan)
        .accessibilityIdentifier("prep.emptyCreateButton")
    }

    private var emptySearchButton: some View {
        Button {
            model.tab = .capture
        } label: {
            Label("Search memories", systemImage: "magnifyingglass")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(MemoedStyle.accent)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
        }
        .accessibilityIdentifier("prep.emptyOpenMemory")
    }

    private var utilityFooterBlock: some View {
        VStack(alignment: .leading, spacing: 12) {
            Rectangle()
                .fill(hairlineColor)
                .frame(height: 1)
                .accessibilityHidden(true)

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    footerCreateButton
                    footerSearchButton
                }
                VStack(alignment: .leading, spacing: 8) {
                    footerCreateButton
                    footerSearchButton
                }
            }
            .padding(.top, 8)
        }
    }

    private var footerCreateButton: some View {
        Button {
            isCreateSheetPresented = true
        } label: {
            Label("Create preparation", systemImage: "plus")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.ink)
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .background(Capsule(style: .continuous).fill(PrepColors.fieldBackground))
                .overlay(
                    Capsule(style: .continuous)
                        .strokeBorder(increasedContrast ? MemoedStyle.ink : PrepColors.fieldBorder, lineWidth: 1)
                )
        }
        .disabled(!canCreatePlan)
        .accessibilityIdentifier("prep.footerCreateButton")
    }

    private var footerSearchButton: some View {
        Button {
            model.tab = .capture
        } label: {
            Label("Search memories", systemImage: "magnifyingglass")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(MemoedStyle.accent)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
        }
        .accessibilityIdentifier("prep.openMemoryButton")
    }

    private var withheldBlock: some View {
        VStack(spacing: 12) {
            ProgressView()
                .tint(MemoedStyle.muted)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 40)
    }

    @ViewBuilder
    private var unreadyBlock: some View {
        if model.loading {
            VStack(spacing: 12) {
                ProgressView()
                    .tint(MemoedStyle.muted)
            }
            .frame(maxWidth: .infinity)
            .padding(.top, 40)
        } else {
            VStack(alignment: .leading, spacing: 12) {
                if let message = model.message {
                    Text(message)
                        .font(.body)
                        .foregroundStyle(MemoedStyle.muted)
                }
                Button("Try opening memories again") {
                    Task { await model.load() }
                }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .frame(minHeight: 44)
            }
            .padding(.top, 16)
        }
    }

    private func editorialNoticeLine(message: LocalizedStringKey, accent: Color, symbol: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Rectangle()
                .fill(accent)
                .frame(width: 2)
                .accessibilityHidden(true)

            Image(systemName: symbol)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(accent)
                .padding(.top, 2)
                .accessibilityHidden(true)

            Text(message)
                .font(.footnote)
                .foregroundStyle(MemoedStyle.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Persisted Plan Detail View

private struct PreparationPlanDetailView: View {
    let model: MemoryModel
    let planID: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.locale) private var locale
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    @State private var isChooserPresented = false
    @State private var isEditSheetPresented = false
    @State private var isDeleteAlertPresented = false

    private var gutter: CGFloat { horizontalSizeClass == .regular ? 32 : 22 }
    private var increasedContrast: Bool { colorSchemeContrast == .increased }
    private var hairlineColor: Color {
        increasedContrast ? MemoedStyle.ink.opacity(0.45) : MemoedStyle.line
    }

    private var livePlan: AppServices.Plan? {
        guard !model.withholdsResults else { return nil }
        return model.preparationPlans.first { $0.id == planID }
    }

    private var canMutatePlan: Bool {
        model.ready && !model.saving && !model.captureActive && !model.withholdsResults
    }

    var body: some View {
        Group {
            if model.withholdsResults {
                VStack(spacing: 12) {
                    ProgressView()
                        .tint(MemoedStyle.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let plan = livePlan {
                detailScrollView(for: plan)
            } else {
                ContentUnavailableView(
                    "Preparation not found",
                    systemImage: "bookmark",
                    description: Text("Return to your preparations list.")
                )
            }
        }
        .background(MemoedStyle.paper.ignoresSafeArea())
        .navigationTitle(livePlan?.title ?? String(localized: "Preparation"))
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(MemoedStyle.paper, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text(verbatim: "")
                    .accessibilityHidden(true)
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if livePlan != nil && !model.withholdsResults {
                    Button {
                        isChooserPresented = true
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(MemoedStyle.ink)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Circle())
                            .accessibilityHidden(true)
                    }
                    .disabled(!canMutatePlan)
                    .accessibilityLabel("Add memories")
                    .accessibilityIdentifier("prep.detail.toolbarAdd")

                    Menu {
                        Button("Edit details", systemImage: "pencil") {
                            isEditSheetPresented = true
                        }
                        .accessibilityIdentifier("prep.detail.edit")

                        Button("Delete preparation", systemImage: "trash", role: .destructive) {
                            isDeleteAlertPresented = true
                        }
                        .accessibilityIdentifier("prep.detail.delete")
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(MemoedStyle.ink)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Circle())
                            .accessibilityHidden(true)
                    }
                    .disabled(!canMutatePlan)
                    .accessibilityLabel("Preparation options")
                    .accessibilityIdentifier("prep.detail.menu")
                }
            }
        }
        .sheet(isPresented: $isChooserPresented) {
            if let plan = livePlan {
                PreparationSourceChooserSheet(model: model, plan: plan)
            }
        }
        .sheet(isPresented: $isEditSheetPresented) {
            if let plan = livePlan {
                EditPreparationPlanSheet(model: model, plan: plan)
            }
        }
        .alert("Delete this preparation?", isPresented: $isDeleteAlertPresented) {
            Button("Delete preparation", role: .destructive) {
                Task {
                    if await model.deletePlan(id: planID) {
                        dismiss()
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Only this plan grouping is removed. Your saved memories and originals stay on this device.")
        }
    }

    private func detailScrollView(for plan: AppServices.Plan) -> some View {
        let personal = plan.personalRecords
        let references = plan.referenceRecords

        return ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                detailHeader(for: plan)

                if let message = model.message {
                    detailNoticeLine(
                        text: message,
                        accent: MemoedStyle.accent,
                        symbol: "info.circle"
                    )
                    .padding(.top, 14)
                }

                if plan.needsReviewCount > 0 {
                    detailNoticeLine(
                        text: "Some linked memories changed or were removed. Review remaining originals or add updated memories.",
                        accent: PrepColors.cautionInk,
                        symbol: "exclamationmark.circle"
                    )
                    .padding(.top, 14)
                    .accessibilityIdentifier("prep.detail.needsReviewBanner")
                }

                actionBar
                    .padding(.top, 18)

                Rectangle()
                    .fill(MemoedStyle.ink)
                    .frame(height: 1)
                    .padding(.top, 22)
                    .accessibilityHidden(true)

                if plan.records.isEmpty {
                    emptyItemsBlock
                        .padding(.top, 18)
                } else {
                    if !personal.isEmpty {
                        groupedRecordsSection(title: "Your record", records: personal, planID: plan.id)
                            .padding(.top, 16)
                    }
                    if !references.isEmpty {
                        groupedRecordsSection(title: "Saved reading", records: references, planID: plan.id)
                            .padding(.top, personal.isEmpty ? 16 : 26)
                    }
                }

                Text("Originals and corrections stay separate. Removing a memory from this plan keeps your saved original.")
                    .font(.footnote)
                    .foregroundStyle(MemoedStyle.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 28)
            }
            .frame(maxWidth: 680, alignment: .leading)
            .padding(.horizontal, gutter)
            .padding(.top, 16)
            .padding(.bottom, 44)
            .frame(maxWidth: .infinity, alignment: .center)
        }
        .accessibilityIdentifier("prep.detail")
    }

    private func detailHeader(for plan: AppServices.Plan) -> some View {
        let titleSize = PrepTypography.scaledPointSize(
            base: 30,
            textStyle: .title1,
            dynamicTypeSize: dynamicTypeSize
        )

        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(plan.createdAt.formatted(date: .abbreviated, time: .omitted))
                    .font(.subheadline)
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
                Spacer(minLength: 8)
                Text("On this device")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(MemoedStyle.muted)
            }
            .padding(.bottom, 8)

            Text(verbatim: plan.title)
                .font(.system(size: titleSize, weight: .bold))
                .tracking(-0.45)
                .foregroundStyle(MemoedStyle.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("prep.detail.title")

            if !plan.goal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(verbatim: plan.goal)
                    .font(MemoedStyle.passageFont(for: locale))
                    .foregroundStyle(MemoedStyle.ink)
                    .lineSpacing(7)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 10)
            }

            HStack(spacing: 6) {
                itemCountLabel(plan.records.count)
                if plan.needsReviewCount > 0 {
                    Text(verbatim: "·")
                    reviewCountLabel(plan.needsReviewCount)
                        .foregroundStyle(PrepColors.cautionInk)
                }
            }
            .font(.footnote.weight(.medium))
            .monospacedDigit()
            .foregroundStyle(MemoedStyle.muted)
            .padding(.top, 12)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("prep.detail.statusSummary")
        }
    }

    private var actionBar: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) {
                addMemoriesButton
                searchMemoriesButton
            }
            VStack(alignment: .leading, spacing: 8) {
                addMemoriesButton
                searchMemoriesButton
            }
        }
    }

    private var addMemoriesButton: some View {
        Button {
            isChooserPresented = true
        } label: {
            Label("Add memories", systemImage: "plus")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(MemoedStyle.paper)
                .padding(.horizontal, 14)
                .frame(minHeight: 44)
                .background(Capsule(style: .continuous).fill(MemoedStyle.ink))
        }
        .disabled(model.saving || model.captureActive || model.withholdsResults)
        .accessibilityIdentifier("prep.addMaterialButton")
    }

    private var searchMemoriesButton: some View {
        Button {
            model.tab = .capture
        } label: {
            Label("Search memories", systemImage: "magnifyingglass")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(MemoedStyle.accent)
                .padding(.horizontal, 10)
                .frame(minHeight: 44)
        }
        .accessibilityIdentifier("prep.detail.openMemory")
    }

    private func groupedRecordsSection(title: LocalizedStringKey, records: [AppServices.Record], planID: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(title)
                    .font(.callout.weight(.semibold))
                    .foregroundStyle(MemoedStyle.ink)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 8)
                itemCountLabel(records.count)
                    .font(.footnote)
                    .monospacedDigit()
                    .foregroundStyle(MemoedStyle.muted)
            }
            .padding(.bottom, 8)

            ForEach(Array(records.enumerated()), id: \.element.id) { index, record in
                if index > 0 {
                    Rectangle()
                        .fill(hairlineColor.opacity(0.8))
                        .frame(height: 1)
                        .accessibilityHidden(true)
                }
                planRecordRow(record, planID: planID)
            }
        }
    }

    private func planRecordRow(_ record: AppServices.Record, planID: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Image(systemName: record.preparationOriginSymbol)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(record.isPreparationReference ? MemoedStyle.accent : MemoedStyle.ink)
                        .accessibilityHidden(true)
                    Text(record.preparationOriginLabelKey)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(record.isPreparationReference ? MemoedStyle.accent : MemoedStyle.ink)
                    Text(verbatim: "·")
                        .foregroundStyle(MemoedStyle.muted)
                    Text(record.recordedAt.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(MemoedStyle.muted)
                    Spacer(minLength: 6)
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 5) {
                        Image(systemName: record.preparationOriginSymbol)
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(record.isPreparationReference ? MemoedStyle.accent : MemoedStyle.ink)
                            .accessibilityHidden(true)
                        Text(record.preparationOriginLabelKey)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(record.isPreparationReference ? MemoedStyle.accent : MemoedStyle.ink)
                    }
                    Text(record.recordedAt.formatted(date: .abbreviated, time: .shortened))
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(MemoedStyle.muted)
                }
            }

            if let body = record.preparationDisplayText {
                Text(verbatim: body)
                    .font(MemoedStyle.passageFont(for: locale))
                    .foregroundStyle(MemoedStyle.ink)
                    .lineSpacing(5)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } else {
                VStack(alignment: .leading, spacing: 4) {
                    Text(record.preparationKindDisplayKey)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(MemoedStyle.ink)
                    Text("Awaiting analysis")
                        .font(.caption)
                        .foregroundStyle(MemoedStyle.muted)
                }
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 16) {
                    openRecordOriginalButton(record)
                    removeRecordButton(record, planID: planID)
                }
                VStack(alignment: .leading, spacing: 6) {
                    openRecordOriginalButton(record)
                    removeRecordButton(record, planID: planID)
                }
            }
        }
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func openRecordOriginalButton(_ record: AppServices.Record) -> some View {
        Button {
            Task { await model.open(record) }
        } label: {
            Label("View original", systemImage: "doc.text")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(MemoedStyle.accent)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(model.captureActive || model.withholdsResults)
        .accessibilityIdentifier("prep.evidence.\(record.id)")
    }

    private func removeRecordButton(_ record: AppServices.Record, planID: String) -> some View {
        Button {
            Task { _ = await model.removeSource(record.id, fromPlanID: planID) }
        } label: {
            Text("Remove from plan")
                .font(.footnote)
                .foregroundStyle(MemoedStyle.muted)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!canMutatePlan)
        .accessibilityIdentifier("prep.plan.remove.\(record.id)")
    }

    private var emptyItemsBlock: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("No memories added yet.")
                .font(.body.weight(.medium))
                .foregroundStyle(MemoedStyle.ink)
            Text("Add memories from this device to use them in this preparation.")
                .font(.footnote)
                .foregroundStyle(MemoedStyle.muted)
                .fixedSize(horizontal: false, vertical: true)

            Button {
                model.editor = .init(purpose: .plan)
            } label: {
                Label("Write a plan note", systemImage: "square.and.pencil")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(MemoedStyle.accent)
                    .frame(minHeight: 44)
            }
            .disabled(!model.ready || model.saving || model.captureActive || model.withholdsResults)
        }
    }

    private func detailNoticeLine(text: LocalizedStringKey, accent: Color, symbol: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Rectangle()
                .fill(accent)
                .frame(width: 2)
                .accessibilityHidden(true)

            Image(systemName: symbol)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(accent)
                .padding(.top, 2)
                .accessibilityHidden(true)

            Text(text)
                .font(.footnote)
                .foregroundStyle(MemoedStyle.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

// MARK: - Single Loose Preparation Detail View

private struct PreparationSourceDetailView: View {
    let model: MemoryModel
    let sourceID: String

    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass

    private var gutter: CGFloat { horizontalSizeClass == .regular ? 32 : 22 }

    private var liveItem: AppServices.Preparation? {
        guard !model.withholdsResults else { return nil }
        return model.preparation.first { $0.sourceID == sourceID }
    }

    var body: some View {
        Group {
            if model.withholdsResults {
                VStack(spacing: 12) {
                    ProgressView()
                        .tint(MemoedStyle.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if let item = liveItem {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(spacing: 6) {
                                Image(systemName: item.originSymbol)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(item.isReference ? MemoedStyle.accent : MemoedStyle.ink)
                                    .accessibilityHidden(true)
                                Text(item.originLabelKey)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(item.isReference ? MemoedStyle.accent : MemoedStyle.ink)
                                Text(verbatim: "·")
                                    .foregroundStyle(MemoedStyle.muted)
                                Text(item.purpose.label)
                                    .font(.subheadline)
                                    .foregroundStyle(MemoedStyle.muted)
                            }

                            Text(item.record.recordedAt.formatted(date: .long, time: .shortened))
                                .font(.footnote)
                                .monospacedDigit()
                                .foregroundStyle(MemoedStyle.muted)

                            if item.corrected {
                                Label("Your correction", systemImage: "pencil")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(MemoedStyle.accent)
                                    .padding(.top, 2)
                            }
                        }

                        Rectangle()
                            .fill(MemoedStyle.ink)
                            .frame(height: 1)
                            .accessibilityHidden(true)

                        if item.hasTextExcerpt {
                            Text(verbatim: item.trimmedExcerpt)
                                .font(MemoedStyle.passageFont(for: locale))
                                .foregroundStyle(MemoedStyle.ink)
                                .lineSpacing(7)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(item.record.preparationKindDisplayKey)
                                    .font(.title3.weight(.semibold))
                                    .foregroundStyle(MemoedStyle.ink)
                                Text("Awaiting analysis")
                                    .font(.subheadline)
                                    .foregroundStyle(MemoedStyle.muted)
                            }
                        }

                        Button {
                            Task { await model.openPreparationSource(item) }
                        } label: {
                            Label("View original", systemImage: "doc.text")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(MemoedStyle.paper)
                                .padding(.horizontal, 16)
                                .frame(minHeight: 44)
                                .background(Capsule(style: .continuous).fill(MemoedStyle.ink))
                        }
                        .disabled(model.captureActive || model.withholdsResults)
                        .accessibilityIdentifier("prep.source.openOriginal")

                        if let message = model.message {
                            Text(message)
                                .font(.footnote)
                                .foregroundStyle(PrepColors.cautionInk)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if !model.preparationPlans.isEmpty {
                            Rectangle()
                                .fill(MemoedStyle.line)
                                .frame(height: 1)
                                .padding(.top, 4)
                                .accessibilityHidden(true)

                            VStack(alignment: .leading, spacing: 8) {
                                Text("Include in preparation")
                                    .font(.callout.weight(.semibold))
                                    .foregroundStyle(MemoedStyle.ink)
                                    .accessibilityAddTraits(.isHeader)

                                ForEach(model.preparationPlans) { plan in
                                    let isMember = plan.records.contains { $0.id == item.sourceID }
                                    Button {
                                        Task {
                                            if isMember {
                                                _ = await model.removeSource(item.sourceID, fromPlanID: plan.id)
                                            } else {
                                                _ = await model.addSources([item.record], toPlanID: plan.id)
                                            }
                                        }
                                    } label: {
                                        HStack {
                                            Text(verbatim: plan.title)
                                                .font(.subheadline.weight(.medium))
                                                .foregroundStyle(MemoedStyle.ink)
                                            Spacer()
                                            Image(systemName: isMember ? "checkmark.circle.fill" : "circle")
                                                .foregroundStyle(isMember ? MemoedStyle.accent : MemoedStyle.muted)
                                                .accessibilityHidden(true)
                                        }
                                        .frame(minHeight: 44)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!model.ready || model.saving || model.captureActive || model.withholdsResults)
                                    .accessibilityAddTraits(isMember ? .isSelected : [])
                                }
                            }
                        }

                        Text("Originals and corrections stay separate. Changes update only affected preparation items.")
                            .font(.footnote)
                            .foregroundStyle(MemoedStyle.muted)
                            .fixedSize(horizontal: false, vertical: true)
                            .padding(.top, 8)
                    }
                    .frame(maxWidth: 680, alignment: .leading)
                    .padding(.horizontal, gutter)
                    .padding(.top, 16)
                    .padding(.bottom, 36)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .accessibilityIdentifier("prep.source.detail")
            } else {
                ContentUnavailableView(
                    "Preparation item updated",
                    systemImage: "doc.text.magnifyingglass",
                    description: Text("This memory changed or is no longer in your preparation list.")
                )
            }
        }
        .background(MemoedStyle.paper.ignoresSafeArea())
        .navigationTitle("Preparation")
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(MemoedStyle.paper, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
    }
}

// MARK: - Create Persisted Plan Sheet (`model.entries` + `model.createPlan`)

private struct CreatePreparationSheet: View {
    let model: MemoryModel
    let onCreated: (String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var title = ""
    @State private var goal = ""
    @State private var selectedRecordIDs: Set<String> = []
    @State private var failedSave = false

    private var trimmedTitle: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var selectableRecords: [AppServices.Record] {
        model.withholdsResults ? [] : model.entries
    }

    private var canSubmit: Bool {
        !trimmedTitle.isEmpty && !model.saving && !model.withholdsResults && !model.captureActive
    }

    var body: some View {
        NavigationStack {
            List {
                if failedSave, let message = model.message {
                    Section {
                        Text(message)
                            .font(.footnote)
                            .foregroundStyle(PrepColors.cautionInk)
                            .listRowBackground(PrepColors.fieldBackground)
                    }
                }

                Section("Title and goal") {
                    TextField("Preparation name", text: $title)
                        .font(.body)
                        .foregroundStyle(MemoedStyle.ink)
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.create.titleInput")
                        .listRowBackground(PrepColors.fieldBackground)

                    TextField("What you want to prepare (optional)", text: $goal, axis: .vertical)
                        .lineLimit(2...4)
                        .font(.subheadline)
                        .foregroundStyle(MemoedStyle.ink)
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.create.goalInput")
                        .listRowBackground(PrepColors.fieldBackground)
                }

                Section("Memories") {
                    if selectableRecords.isEmpty {
                        Text("You can start with an empty preparation and add memories later.")
                            .font(.footnote)
                            .foregroundStyle(MemoedStyle.muted)
                            .listRowBackground(PrepColors.fieldBackground)
                    } else {
                        ForEach(selectableRecords) { record in
                            selectableRecordRow(
                                record,
                                isSelected: selectedRecordIDs.contains(record.id),
                                identifier: "prep.create.material.\(record.id)"
                            ) {
                                toggleSelection(record.id)
                            }
                        }

                        if model.nextLibraryPage != nil {
                            loadOlderRow
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(MemoedStyle.paper)
            .navigationTitle("Create preparation")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.create.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.saving {
                        ProgressView()
                    } else {
                        Button("Create") {
                            Task { await submitPlan() }
                        }
                        .fontWeight(.semibold)
                        .disabled(!canSubmit)
                        .accessibilityIdentifier("prep.create.submit")
                    }
                }
            }
        }
        .interactiveDismissDisabled(model.saving)
        .accessibilityIdentifier("prep.createSheet")
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MemoedStyle.paper)
    }

    private func toggleSelection(_ id: String) {
        if selectedRecordIDs.contains(id) {
            selectedRecordIDs.remove(id)
        } else {
            selectedRecordIDs.insert(id)
        }
    }

    private func submitPlan() async {
        failedSave = false
        let previousIDs = Set(model.preparationPlans.map(\.id))
        let chosen = selectableRecords.filter { selectedRecordIDs.contains($0.id) }
        let saved = await model.createPlan(
            title: trimmedTitle,
            goal: goal.trimmingCharacters(in: .whitespacesAndNewlines),
            records: chosen
        )
        if saved {
            let newID = model.preparationPlans.first { !previousIDs.contains($0.id) }?.id
            dismiss()
            onCreated(newID)
        } else {
            failedSave = true
        }
    }

    private var loadOlderRow: some View {
        Button {
            Task { await model.loadOlderMemories() }
        } label: {
            HStack {
                if model.loadingOlder {
                    ProgressView()
                } else {
                    Text("Show older memories")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(MemoedStyle.accent)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .center)
        }
        .disabled(model.loadingOlder || model.saving || model.withholdsResults)
        .listRowBackground(PrepColors.fieldBackground)
    }
}

// MARK: - Add Sources Chooser Sheet (`model.entries` + `model.addSources`)

private struct PreparationSourceChooserSheet: View {
    let model: MemoryModel
    let plan: AppServices.Plan

    @Environment(\.dismiss) private var dismiss
    @State private var selectedIDs: Set<String> = []
    @State private var failedSave = false

    private var availableRecords: [AppServices.Record] {
        guard !model.withholdsResults else { return [] }
        let currentPlan = model.preparationPlans.first { $0.id == plan.id } ?? plan
        let existingIDs = Set(currentPlan.records.map(\.id))
        return model.entries.filter { !existingIDs.contains($0.id) }
    }

    private var canAdd: Bool {
        !selectedIDs.isEmpty && !model.saving && !model.withholdsResults && !model.captureActive
    }

    var body: some View {
        NavigationStack {
            List {
                if failedSave, let message = model.message {
                    Section {
                        Text(message)
                            .font(.footnote)
                            .foregroundStyle(PrepColors.cautionInk)
                            .listRowBackground(PrepColors.fieldBackground)
                    }
                }

                Section("Memories") {
                    if availableRecords.isEmpty && model.nextLibraryPage == nil {
                        Text("All saved memories currently loaded are already in this preparation.")
                            .font(.footnote)
                            .foregroundStyle(MemoedStyle.muted)
                            .listRowBackground(PrepColors.fieldBackground)
                    } else {
                        ForEach(availableRecords) { record in
                            selectableRecordRow(
                                record,
                                isSelected: selectedIDs.contains(record.id),
                                identifier: "prep.chooser.material.\(record.id)"
                            ) {
                                if selectedIDs.contains(record.id) {
                                    selectedIDs.remove(record.id)
                                } else {
                                    selectedIDs.insert(record.id)
                                }
                            }
                        }

                        if model.nextLibraryPage != nil {
                            Button {
                                Task { await model.loadOlderMemories() }
                            } label: {
                                HStack {
                                    if model.loadingOlder {
                                        ProgressView()
                                    } else {
                                        Text("Show older memories")
                                            .font(.subheadline.weight(.medium))
                                            .foregroundStyle(MemoedStyle.accent)
                                    }
                                }
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .center)
                            }
                            .disabled(model.loadingOlder || model.saving || model.withholdsResults)
                            .listRowBackground(PrepColors.fieldBackground)
                        }
                    }
                }

                Section {
                    Button {
                        dismiss()
                        model.tab = .capture
                    } label: {
                        Label("Search memories", systemImage: "magnifyingglass")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(MemoedStyle.accent)
                            .frame(minHeight: 44, alignment: .leading)
                    }
                    .disabled(model.saving)
                    .listRowBackground(PrepColors.fieldBackground)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(MemoedStyle.paper)
            .navigationTitle("Add memories")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.chooser.close")
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.saving {
                        ProgressView()
                    } else {
                        Button("Add") {
                            Task { await submitAdd() }
                        }
                        .fontWeight(.semibold)
                        .disabled(!canAdd)
                        .accessibilityIdentifier("prep.chooser.addSelected")
                    }
                }
            }
        }
        .interactiveDismissDisabled(model.saving)
        .accessibilityIdentifier("prep.chooserSheet")
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MemoedStyle.paper)
    }

    private func submitAdd() async {
        failedSave = false
        let chosen = availableRecords.filter { selectedIDs.contains($0.id) }
        guard !chosen.isEmpty else { return }
        let saved = await model.addSources(chosen, toPlanID: plan.id)
        if saved {
            dismiss()
        } else {
            failedSave = true
        }
    }
}

// MARK: - Edit Persisted Plan Sheet (`model.updatePlan`)

private struct EditPreparationPlanSheet: View {
    let model: MemoryModel
    let plan: AppServices.Plan

    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var goal: String
    @State private var failedSave = false

    init(model: MemoryModel, plan: AppServices.Plan) {
        self.model = model
        self.plan = plan
        _title = State(initialValue: plan.title)
        _goal = State(initialValue: plan.goal)
    }

    private var trimmedTitle: String {
        title.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var canSave: Bool {
        !trimmedTitle.isEmpty && !model.saving && !model.withholdsResults && !model.captureActive
    }

    var body: some View {
        NavigationStack {
            List {
                if failedSave, let message = model.message {
                    Section {
                        Text(message)
                            .font(.footnote)
                            .foregroundStyle(PrepColors.cautionInk)
                            .listRowBackground(PrepColors.fieldBackground)
                    }
                }

                Section("Title and goal") {
                    TextField("Preparation name", text: $title)
                        .font(.body)
                        .foregroundStyle(MemoedStyle.ink)
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.edit.titleInput")
                        .listRowBackground(PrepColors.fieldBackground)

                    TextField("What you want to prepare (optional)", text: $goal, axis: .vertical)
                        .lineLimit(2...4)
                        .font(.subheadline)
                        .foregroundStyle(MemoedStyle.ink)
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.edit.goalInput")
                        .listRowBackground(PrepColors.fieldBackground)
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(MemoedStyle.paper)
            .navigationTitle("Edit details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(model.saving)
                        .accessibilityIdentifier("prep.edit.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    if model.saving {
                        ProgressView()
                    } else {
                        Button("Save") {
                            Task { await submitUpdate() }
                        }
                        .fontWeight(.semibold)
                        .disabled(!canSave)
                        .accessibilityIdentifier("prep.edit.submit")
                    }
                }
            }
        }
        .interactiveDismissDisabled(model.saving)
        .accessibilityIdentifier("prep.editSheet")
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MemoedStyle.paper)
    }

    private func submitUpdate() async {
        failedSave = false
        let saved = await model.updatePlan(
            id: plan.id,
            title: trimmedTitle,
            goal: goal.trimmingCharacters(in: .whitespacesAndNewlines)
        )
        if saved {
            dismiss()
        } else {
            failedSave = true
        }
    }
}

// MARK: - Shared Selectable Record Row & Count Helpers

private func selectableRecordRow(
    _ record: AppServices.Record,
    isSelected: Bool,
    identifier: String,
    action: @escaping () -> Void
) -> some View {
    Button(action: action) {
        HStack(alignment: .top, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                if let body = record.preparationDisplayText {
                    Text(verbatim: body)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(MemoedStyle.ink)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                } else {
                    Text(record.preparationKindDisplayKey)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(MemoedStyle.ink)
                }

                HStack(spacing: 5) {
                    Image(systemName: record.preparationOriginSymbol)
                        .font(.caption2)
                        .accessibilityHidden(true)
                    Text(record.preparationOriginLabelKey)
                    Text(verbatim: "·")
                    Text(record.recordedAt.formatted(date: .abbreviated, time: .omitted))
                        .monospacedDigit()
                }
                .font(.caption)
                .foregroundStyle(MemoedStyle.muted)
            }
            Spacer(minLength: 8)
            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                .font(.title3)
                .foregroundStyle(isSelected ? MemoedStyle.accent : MemoedStyle.muted)
                .accessibilityHidden(true)
        }
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
    }
    .accessibilityAddTraits(isSelected ? .isSelected : [])
    .accessibilityIdentifier(identifier)
    .listRowBackground(PrepColors.fieldBackground)
}

@ViewBuilder
private func itemCountLabel(_ count: Int) -> some View {
    if count == 1 {
        Text("1 item")
    } else {
        Text("\(count) items")
    }
}

@ViewBuilder
private func planCountLabel(_ count: Int) -> some View {
    if count == 1 {
        Text("1 plan")
    } else {
        Text("\(count) plans")
    }
}

@ViewBuilder
private func correctedCountLabel(_ count: Int) -> some View {
    if count == 1 {
        Text("1 corrected")
    } else {
        Text("\(count) corrected")
    }
}

@ViewBuilder
private func reviewCountLabel(_ count: Int) -> some View {
    if count == 1 {
        Text("1 to review")
    } else {
        Text("\(count) to review")
    }
}

private enum PrepColors {
    static let fieldBackground = adaptive(light: 0xF6F7F5, dark: 0x20231F)
    static let fieldBorder = adaptive(light: 0xD1D7D1, dark: 0x3E433D)
    static let cautionInk = adaptive(light: 0x7A4B16, dark: 0xF2B86B)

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

private enum PrepTypography {
    static func scaledPointSize(
        base: CGFloat,
        textStyle: UIFont.TextStyle,
        dynamicTypeSize: DynamicTypeSize
    ) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(dynamicTypeSize))
        return UIFontMetrics(forTextStyle: textStyle).scaledValue(for: base, compatibleWith: traits)
    }
}

private struct PrepRowPressStyle: ButtonStyle {
    let reduceMotion: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.74 : 1.0)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: configuration.isPressed)
    }
}
