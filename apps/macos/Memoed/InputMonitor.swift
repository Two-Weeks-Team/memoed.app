import AppKit

/// Session boundaries only. The capture controls receive their own gestures
/// and this app never installs a global event tap or requests Input Monitoring.
@MainActor
final class InputMonitor {
    private var observations: [any NSObjectProtocol] = []

    init(onInterrupt: @escaping @MainActor @Sendable () -> Void) {
        let center = NSWorkspace.shared.notificationCenter
        observations = [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification].map {
            center.addObserver(forName: $0, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { onInterrupt() }
            }
        }
    }

    isolated deinit {
        observations.forEach { NSWorkspace.shared.notificationCenter.removeObserver($0) }
    }
}
