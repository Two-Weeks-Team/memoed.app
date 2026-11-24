import AppKit
import SwiftUI

@MainActor
final class TrayController: NSObject {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var panel: NSPanel?
    private var pinnedID: String?
    private var openMain: (() -> Void)?
    private var openLatest: (() -> Void)?
    private var toggleCapture: (() -> Void)?

    var installed: Bool { item.button != nil && item.menu === menu }

    func configure(open: @escaping () -> Void, latest: @escaping () -> Void, toggle: @escaping () -> Void) {
        openMain = open
        openLatest = latest
        toggleCapture = toggle
        item.menu = menu
        update(capture: nil, latest: nil)
    }

    func update(capture: CaptureCoordinator?, latest: MemoryEntry?) {
        guard let button = item.button else { return }
        button.image = NSImage(systemSymbolName: capture?.recording == true ? "record.circle.fill" : "pencil.and.outline",
                               accessibilityDescription: "Memoed")
        button.contentTintColor = capture?.recording == true ? .systemRed : nil
        button.toolTip = capture?.status.isEmpty == false ? capture?.status : "Memoed"
        menu.removeAllItems()
        insert(String(localized: "Open Memoed"), action: #selector(showMain))
        let toggleTitle = capture?.canEnd == true ? String(localized: "Stop recording") : String(localized: "Start recording")
        insert(toggleTitle, action: #selector(toggle), enabled: capture?.canEnd == true || capture?.canStart == true)
        insert(String(localized: "Open latest record"), action: #selector(showLatest), enabled: latest != nil)
        if let status = capture?.status, !status.isEmpty {
            menu.addItem(.separator())
            insert(status, action: nil, enabled: false)
        }
    }

    func pin(_ entry: MemoryEntry, showOriginal: @escaping () -> Void) {
        closePin()
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 300, height: 172),
                            styleMask: [.titled, .closable, .utilityWindow, .resizable],
                            backing: .buffered, defer: false)
        panel.title = String(localized: "Pinned memory")
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        panel.contentView = NSHostingView(rootView: VStack(alignment: .leading, spacing: 14) {
            Text(entry.title).font(.headline).lineLimit(4)
            Button("Open original", action: showOriginal)
        }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).padding(16))
        if let screen = NSScreen.main?.visibleFrame {
            panel.setFrameOrigin(NSPoint(x: screen.maxX - 320, y: screen.maxY - 220))
        }
        panel.orderFront(nil)
        pinnedID = entry.id
        self.panel = panel
    }

    func invalidatePin(for id: String) {
        if pinnedID == id { closePin() }
    }

    private func closePin() {
        panel?.close()
        panel = nil
        pinnedID = nil
    }

    private func insert(_ title: String, action: Selector?, enabled: Bool = true) {
        menu.autoenablesItems = false
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        entry.isEnabled = enabled
        menu.addItem(entry)
    }

    @objc private func showMain() { openMain?() }
    @objc private func showLatest() { openLatest?() }
    @objc private func toggle() { toggleCapture?() }
}
