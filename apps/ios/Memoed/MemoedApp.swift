import SwiftUI

@main
struct MemoedApp: App {
    @State private var model = MemoryModel()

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
            .task { await model.load() }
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
        let id = UUID()
        let text: String
    }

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
        do {
            let base = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                                   appropriateFor: nil, create: true)
            let root = Self.libraryRoot(in: base)
            let services = try await Task.detached { try AppServices(root: root) }.value
            try await refresh(services)
            self.services = services
            ready = true
            message = nil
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
        guard let services else { return }
        do {
            opened = Opened(text: try await services.openOriginalText(evidence))
        } catch {
            message = "This original is unavailable. Search again for the latest memory."
        }
    }

    func open(_ record: AppServices.Record) async {
        guard let services else { return }
        do {
            let bytes = try await services.original(record)
            guard let text = String(data: bytes, encoding: .utf8), record.kind == .note || record.kind == .web else {
                throw AppServices.Error.missingOriginal
            }
            opened = Opened(text: text)
        } catch {
            message = "The original could not be opened."
        }
    }

    func prepare(_ evidence: AppServices.Evidence) async {
        guard let services else { return }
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
