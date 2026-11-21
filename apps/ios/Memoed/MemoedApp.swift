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
    var editor: Editor?
    var opened: Opened?
    private(set) var entries: [AppServices.Record] = []
    private(set) var lookup: AppServices.Lookup?
    private(set) var preparation: [AppServices.Preparation] = []
    private(set) var message: LocalizedStringKey?
    private(set) var saving = false
    private(set) var ready = false
    private(set) var loading = false
    private var searchToken = UUID()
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

    func save(_ text: String, editor: Editor) async {
        guard let services, !saving else { return }
        saving = true
        defer { saving = false }
        do {
            if let evidence = editor.evidence {
                searchToken = UUID()
                lookup = nil
                try await services.correct(evidence, body: text)
            } else {
                _ = try await services.saveNote(text, purpose: editor.purpose)
            }
            try await refresh(services)
            self.editor = nil
            await search()
            message = "Saved on this device."
        } catch {
            message = "Could not save this change. Check the text or reopen the latest memory."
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
            let bytes = try await services.originalMedia(record)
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

    private func refresh(_ services: AppServices) async throws {
        entries = try await services.library()
        preparation = try await services.preparations()
    }
}
