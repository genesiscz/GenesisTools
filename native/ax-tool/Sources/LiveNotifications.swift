import ApplicationServices
import Foundation
import SnapshotSupport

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
    // Only the command thread accesses these. Retain one observation, never across windows.
    private var elements: [AXUIElement] = []
    private var values: [String?] = []

    private(set) var observation: SnapshotToken?
    var checkedImage: String?

    func remember(_ tree: ObservedTreeData, token: SnapshotToken) {
        observation = token
        checkedImage = nil
        elements = tree.elements
        values = tree.rows.map { $0["AXValue"] as? String }
    }

    /// Signals that preceded a read are covered by it. Never clear a notification
    /// that arrived during the read, since it can describe a subsequent change.
    func beginRead() {
        condition.lock()
        pending = false
        condition.unlock()
    }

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

    /// A retained value is a wake hint only. The caller must take a full fresh
    /// observation on return, even on timeout, replacement or a failed AX read.
    func wait(milliseconds: Int, valueIndex: Int?) -> Int {
        guard let index = valueIndex, elements.indices.contains(index), let prior = values[index] else {
            return waitForSignal(milliseconds: milliseconds)
        }
        let element = elements[index]
        let end = ProcessInfo.processInfo.systemUptime + Double(milliseconds) / 1000
        let start = revision
        var delay = 16
        while revision == start {
            guard let raw = axAttribute(element, "AXValue"), snapshotValue(raw) == prior else { break }
            let remaining = Int((end - ProcessInfo.processInfo.systemUptime) * 1000)
            if remaining <= 0 { break }
            if waitForSignal(milliseconds: min(delay, remaining)) != start { break }
            delay = min(64, delay * 2)
        }
        return revision
    }

    func changed(milliseconds: Int) -> Bool {
        consumeSignal(milliseconds: milliseconds).changed
    }

    private func waitForSignal(milliseconds: Int) -> Int {
        consumeSignal(milliseconds: milliseconds).sequence
    }

    private func consumeSignal(milliseconds: Int) -> (sequence: Int, changed: Bool) {
        condition.lock()
        defer { condition.unlock() }
        if !pending {
            _ = condition.wait(until: Date().addingTimeInterval(Double(milliseconds) / 1000))
        }
        let changed = pending
        pending = false
        return (sequence, changed)
    }
}
