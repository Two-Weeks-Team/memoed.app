import AppKit
import AVFoundation
import CryptoKit
import MemoedStore
import Observation

@Observable @MainActor
final class MacModel {
    enum Section: Hashable { case memories, preparation }
    enum Editor: Identifiable {
        case note
        case correction(MemoryEntry)
        case plan(MemoryEntry)

        var id: String {
            switch self {
            case .note: "note"
            case .correction(let entry): "correction:\(entry.id)"
            case .plan(let entry): "plan:\(entry.id)"
            }
        }
    }

    let capture = CaptureCoordinator()
    private var tray: TrayController?
    private var monitor: InputMonitor?
    private var library: LocalLibrary?
    private var openMain: (() -> Void)?
    private var player: AVAudioPlayer?
    private var latest: MemoryEntry?
    private var cursor: ProtectedStore.LocalSourceCursor?
    private var started = false

    var section = Section.memories
    var query = ""
    var showCapture = false
    var entries: [MemoryEntry] = []
    var plans: [ProtectedStore.LocalPreparationPlan] = []
    var selected: MemoryEntry?
    var originals: [MemoryOriginal] = []
    var message = ""
    var writing = false
    var ready: Bool { library != nil }
    var hasEarlierMemories: Bool { cursor != nil && query.isEmpty }

    init(library: LocalLibrary? = nil) { self.library = library }

    func launch(open: @escaping () -> Void) async {
        openMain = open
        guard !started else { return }
        started = true
        let tray = TrayController()
        self.tray = tray
        tray.configure(open: { [weak self] in self?.openMain?() },
                       latest: { [weak self] in self?.openLatest() },
                       toggle: { [weak self] in
                           Task { await self?.capture.toggle() }
                       })
        capture.onUpdate = { [weak self] in self?.refreshTray() }
        capture.onSaved = { [weak self] in self?.reload() }
        monitor = InputMonitor { [weak self] in
            self?.capture.interrupt()
        }
        do {
            let library = try makeLibrary()
            self.library = library
            reload()
            await capture.connect(library)
            #if DEBUG
            if let marker = smokeMarker {
                try await checkLaunch(at: marker)
            }
            #endif
        } catch {
            message = String(localized: "The protected local library could not be opened.")
            #if DEBUG
            if smokeMarker != nil {
                FileHandle.standardError.write(Data("M2-04 launch failed: \(error)\n".utf8))
                exit(1)
            }
            #endif
        }
    }

    func reload() {
        guard let library else { return }
        do {
            let page = try library.page(after: nil)
            latest = page.entries.first
            cursor = page.next
            entries = query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? page.entries : try library.search(query)
            plans = try library.plans()
            refreshTray()
        } catch { message = String(localized: "The local library could not be refreshed.") }
    }

    func reveal(_ entry: MemoryEntry) {
        guard let library else { return }
        player?.stop()
        selected = nil
        originals = []
        do {
            originals = try library.open(entry)
            selected = entry
            section = .memories
            showCapture = false
            message = ""
        } catch { message = String(localized: "The current original could not be opened.") }
    }

    func loadEarlier() {
        guard let library, let cursor, query.isEmpty else { return }
        do {
            let page = try library.page(after: cursor)
            let seen = Set(entries.map(\.id))
            entries += page.entries.filter { !seen.contains($0.id) }
            self.cursor = page.next
        } catch { message = String(localized: "The local library could not be refreshed.") }
    }

    func openSource(_ id: String) {
        guard let entry = try? library?.entry(id: id) else {
            message = String(localized: "The current original could not be opened.")
            return
        }
        reveal(entry)
    }

    func hideOriginal() {
        player?.stop()
        player = nil
        originals = []
        selected = nil
    }

    func play(_ original: MemoryOriginal) {
        do {
            player?.stop()
            player = try AVAudioPlayer(data: original.bytes)
            if player?.play() != true { throw CaptureError.unavailable }
        } catch { message = String(localized: "The audio could not be played.") }
    }

    func saveNote(_ body: String) async -> Bool {
        guard let library, !writing else { return false }
        writing = true
        defer { writing = false }
        do {
            let id = try await library.saveNote(body)
            query = ""
            reload()
            openSource(id)
            return true
        } catch {
            message = String(localized: "The note could not be saved.")
            return false
        }
    }

    func commitEdit(_ edit: Editor, draft: String) async -> Bool {
        switch edit {
        case .note: return await saveNote(draft)
        case .correction(let entry): return await correct(entry, body: draft)
        case .plan(let entry): return prepare(entry, title: draft)
        }
    }

    func correct(_ entry: MemoryEntry, body: String) async -> Bool {
        guard let library, !writing else { return false }
        writing = true
        defer { writing = false }
        do {
            try await library.correct(entry, body: body)
            tray?.invalidatePin(for: entry.id)
            reload()
            openSource(entry.id)
            return true
        } catch {
            if selected?.id == entry.id { hideOriginal() }
            message = String(localized: "The correction could not be saved.")
            return false
        }
    }

    func confirmDelete(_ entry: MemoryEntry) async {
        guard let library, !writing else { return }
        writing = true
        defer { writing = false }
        if selected?.id == entry.id { hideOriginal() }
        tray?.invalidatePin(for: entry.id)
        do { try await library.delete(entry); reload() }
        catch { message = String(localized: "The record could not be deleted.") }
    }

    func prepare(_ entry: MemoryEntry, title: String, planID: String? = nil) -> Bool {
        guard let library else { return false }
        do {
            try library.prepare(entry, title: title, planID: planID)
            reload()
            section = .preparation
            return true
        } catch {
            message = String(localized: "The preparation could not be saved.")
            return false
        }
    }

    func pin(_ entry: MemoryEntry) {
        tray?.pin(entry) { [weak self] in self?.openFromTray(entry.id) }
    }

    func openFromTray(_ id: String) {
        openMain?()
        openSource(id)
    }

    func openLatest() {
        if let latest { openFromTray(latest.id) }
        else { openMain?() }
    }

    private func refreshTray() { tray?.update(capture: capture, latest: latest) }

    private func makeLibrary() throws -> LocalLibrary {
        #if DEBUG
        if smokeMarker != nil {
            let root = URL.temporaryDirectory.appendingPathComponent("memoed-ui-" + UUID().uuidString)
            return try LocalLibrary(root: root, keys: SmokeKey())
        }
        #endif
        let root = try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                               appropriateFor: nil, create: true)
            .appendingPathComponent("co.2weeks.memoedagent.mac")
        return try LocalLibrary(root: root)
    }

    #if DEBUG
    private struct SmokeKey: StoreKeyProvider {
        let key = SymmetricKey(size: .bits256)
        func key(version: Int, create: Bool) throws -> SymmetricKey { key }
    }

    private var smokeMarker: URL? {
        guard let index = CommandLine.arguments.firstIndex(of: "--synthetic-ui-smoke"),
              CommandLine.arguments.indices.contains(index + 1) else { return nil }
        return URL(fileURLWithPath: CommandLine.arguments[index + 1])
    }

    private func checkLaunch(at marker: URL) async throws {
        guard let library else { throw CaptureError.storeFailed }
        defer {
            try? library.store.close()
            try? FileManager.default.removeItem(at: library.store.root)
        }
        guard await saveNote("Synthetic lighthouse"), let selected,
              originals.first?.bytes == Data("Synthetic lighthouse".utf8),
              prepare(selected, title: "Synthetic weekend"),
              plans.count == 1, tray?.installed == true, NSApp.windows.contains(where: { $0.title == "Memoed" })
        else { throw CaptureError.storeFailed }
        pin(selected)
        guard NSApp.windows.contains(where: { $0 is NSPanel && $0.title == String(localized: "Pinned memory") }) else {
            throw CaptureError.unavailable
        }
        tray?.invalidatePin(for: selected.id)
        try Data("local window + status menu + pinned panel + synthetic note/preparation: PASS\n".utf8)
            .write(to: marker, options: .atomic)
        Task { @MainActor in NSApp.terminate(nil) }
    }
    #endif
}
