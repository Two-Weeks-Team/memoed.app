import SwiftUI

struct MemoryView: View {
    @Bindable var model: MemoryModel

    var body: some View {
        List {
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
            }
            if let lookup = model.lookup {
                results(lookup)
            } else if model.ready && model.entries.isEmpty {
                ContentUnavailableView("Your memories start here", systemImage: "tray",
                                       description: Text("Write a note you can find again when you need it."))
                    .accessibilityIdentifier("memory.empty")
            } else if model.ready {
                Section("On this device") {
                    ForEach(model.entries) { record in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(record.body ?? String(localized: "Awaiting analysis"))
                                .lineLimit(2)
                            HStack {
                                Text(record.purpose.label)
                                Text(record.recordedAt, style: .date)
                            }
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            if record.kind == .note || record.kind == .web {
                                Button("View original", systemImage: "doc.text") { Task { await model.open(record) } }
                                    .buttonStyle(.borderless)
                            }
                        }
                    }
                    if model.nextLibraryPage != nil {
                        Button("Show older memories") { Task { await model.loadOlderMemories() } }
                            .disabled(model.loadingOlder || model.saving)
                    }
                }
            }
            if let message = model.message { Text(message).foregroundStyle(.secondary) }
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
                    Button("Write a note", systemImage: "square.and.pencil") {
                        model.editor = .init(purpose: .record)
                    }
                    Button("Save a reference", systemImage: "text.quote") {
                        model.editor = .init(purpose: .reference)
                    }
                }
                .disabled(!model.ready || model.saving)
                .accessibilityIdentifier("memory.capture")
            }
        }
        .sheet(item: $model.editor) { editor in CorrectionView(model: model, editor: editor) }
        .sheet(item: $model.opened) { item in OriginalView(item: item) }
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
                    Button("Correct", systemImage: "pencil") {
                        model.editor = .init(purpose: evidence.purpose, evidence: evidence)
                    }
                    .accessibilityIdentifier("memory.result.correct")
                }
                .buttonStyle(.borderless)
            }
            if lookup.withoutText > 0 { Text("Some originals are awaiting analysis.") }
            if lookup.truncated { Text("Search results cover a limited set of recent memories.") }
        }
    }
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
