import AppKit
import SwiftUI

@main
struct MemoedApp: App {
    @NSApplicationDelegateAdaptor(DesktopLifecycle.self) private var lifecycle
    @State private var model = MacModel()

    var body: some Scene {
        Window("Memoed", id: "memoed") {
            MemoryView(model: model)
                .frame(minWidth: 780, minHeight: 560)
        }
        .defaultSize(width: 1_040, height: 710)
        .commands {
            CommandGroup(after: .newItem) {
                Button(model.capture.canEnd ? "Stop recording" : "Start recording") {
                    Task { await model.capture.toggle() }
                }
                .keyboardShortcut("r", modifiers: [.command, .shift])
                .disabled(!model.capture.canStart && !model.capture.canEnd)
            }
        }
    }
}

@MainActor
final class DesktopLifecycle: NSObject, NSApplicationDelegate {
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}
