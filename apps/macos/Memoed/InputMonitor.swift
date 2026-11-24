import AppKit

/// Session boundaries only. The capture controls receive their own gestures
/// and this app never installs a global event tap or requests Input Monitoring.
@MainActor
final class InputMonitor: NSObject {
    static let screenLocked = Notification.Name("com.apple.screenIsLocked")
    private let workspace: NotificationCenter
    private let lockCenter: NotificationCenter
    private let onInterrupt: @MainActor @Sendable () -> Void
    private var observations: [any NSObjectProtocol] = []

    init(workspace: NotificationCenter = NSWorkspace.shared.notificationCenter,
         lockCenter: NotificationCenter = DistributedNotificationCenter.default(),
         onInterrupt: @escaping @MainActor @Sendable () -> Void) {
        self.workspace = workspace
        self.lockCenter = lockCenter
        self.onInterrupt = onInterrupt
        super.init()
        observations = [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification,
                        NSWorkspace.screensDidSleepNotification].map {
            workspace.addObserver(forName: $0, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { onInterrupt() }
            }
        }
        if let distributed = lockCenter as? DistributedNotificationCenter {
            distributed.addObserver(self, selector: #selector(screenDidLock(_:)), name: Self.screenLocked,
                                    object: nil, suspensionBehavior: .deliverImmediately)
        } else {
            lockCenter.addObserver(self, selector: #selector(screenDidLock(_:)), name: Self.screenLocked, object: nil)
        }
    }

    // Distributed notifications are delivered on the main thread on macOS.
    // The notification is only a stop signal. Its payload is ignored.
    @objc private func screenDidLock(_ notification: Notification) { onInterrupt() }

    isolated deinit {
        observations.forEach { workspace.removeObserver($0) }
        lockCenter.removeObserver(self, name: Self.screenLocked, object: nil)
    }
}
