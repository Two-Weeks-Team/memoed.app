import PhotosUI
import SwiftUI

struct MemoryView: View {
    @Bindable var model: MemoryModel
    @State private var pickerOpen = false
    @State private var importingMedia = false
    @State private var discardAudio = false
    @State private var picked: PhotosPickerItem?

    var body: some View {
        List {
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
                .disabled(model.captureActive)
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
