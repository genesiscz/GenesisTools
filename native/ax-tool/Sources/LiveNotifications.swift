import ApplicationServices
import Foundation

/// Notifications are hints. A lost or unsupported event costs one bounded wait,
/// never a successful postcondition. The observer remains armed between JS calls.
final class LiveNotifications: @unchecked Sendable {
    private let condition = NSCondition()
    private var pending = false
    private var sequence = 0
    private let observer: AXObserver?
    let window: AXUIElement

    let windowID: CGWindowID
    let ocrCache = LiveOcrCache()

    init(pid: pid_t, window: AXUIElement, id: CGWindowID) {
        windowID = id
        self.window = window
        var source: AXObserver?
        let status = AXObserverCreate(pid, { _, _, _, context in
            guard let context else { return }
            Unmanaged<LiveNotifications>.fromOpaque(context).takeUnretainedValue().signal()
        }, &source)
        observer = source
        guard status == .success, let source else { return }
        let app = AXUIElementCreateApplication(pid)
        let context = Unmanaged.passUnretained(self).toOpaque()
        for (root, names) in [(window, ["AXLayoutChanged", "AXValueChanged", "AXSelectedChildrenChanged",
                                        "AXTitleChanged", "AXUIElementDestroyed", "AXSheetCreated"]),
                              (app, ["AXFocusedUIElementChanged", "AXWindowCreated", "AXFocusedWindowChanged",
                                     "AXValueChanged", "AXSelectedChildrenChanged"])] {
            for name in names {
                AXObserverAddNotification(source, root, name as CFString, context)
            }
        }
        // Exactly one window for the process lifetime. Its run loop dies with the worker.
        Thread.detachNewThread { [self] in
            guard let observer else { return }
            CFRunLoopAddSource(CFRunLoopGetCurrent(), AXObserverGetRunLoopSource(observer), .defaultMode)
            CFRunLoopRun()
        }
    }

    var revision: Int {
        condition.lock()
        defer { condition.unlock() }
        return sequence
    }

    func signal() {
        condition.lock()
        sequence += 1
        pending = true
        condition.signal()
        condition.unlock()
    }

    func wait(milliseconds: Int) -> Int {
        condition.lock()
        defer { condition.unlock() }
        if !pending {
            _ = condition.wait(until: Date().addingTimeInterval(Double(milliseconds) / 1000))
        }
        pending = false
        return sequence
    }
}
