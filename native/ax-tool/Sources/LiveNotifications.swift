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
    let pid: pid_t
    let window: AXUIElement

    let windowID: CGWindowID
    let ocrCache = LiveOcrCache()
    // Only the command thread accesses these. Retain one observation, never across windows.
    private(set) var elements: [AXUIElement] = []
    private var rows: [[String: Any]] = []
    private var values: [String?] = []
    /// The window's own children at the last observation. A sheet that opened later is not among them.
    private var topLevel: Set<AXUIElement> = []

    private(set) var observation: SnapshotToken?
    var checkedImage: String?

    func remember(_ tree: ObservedTreeData, token: SnapshotToken) {
        observation = token
        checkedImage = nil
        elements = tree.elements
        rows = tree.rows
        topLevel = Set(zip(tree.elements, tree.rows).filter { $0.1["depth"] as? Int == 1 }.map(\.0))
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
        self.pid = pid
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
        // One per window the session visited, and few of them. The run loops die with the worker.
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
        let start = revision
        pollWhileUnchanged(milliseconds: milliseconds, interrupted: { revision != start }, unchanged: { timeout in
            // 0 puts the process default back: a later action on this reference needs the longer timeout.
            AXUIElementSetMessagingTimeout(element, timeout)
            defer { AXUIElementSetMessagingTimeout(element, 0) }
            guard let raw = axAttribute(element, "AXValue") else { return false }
            return snapshotValue(raw) == prior
        }, signalled: { waitForSignal(milliseconds: $0) != start })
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

/// The three facts a `tap` must find unchanged. The label rule is `elementLabel` in
/// src/control/lib/decision/observation.ts, so a caller compares with the label it was shown.
struct TapIdentity: Equatable {
    let role: String
    let label: String
    let identifier: String

    init(role: String?, title: String?, description: String?, identifier: String?, value: String?) {
        self.role = role ?? ""
        self.identifier = identifier ?? ""
        label = [title, description, identifier, role == "AXStaticText" ? value : nil, role]
            .compactMap { $0 }.first { !$0.isEmpty } ?? ""
    }

    init(row: [String: Any]) {
        self.init(role: row["role"] as? String, title: row["AXTitle"] as? String, description: row["AXDescription"] as? String,
                  identifier: row["AXIdentifier"] as? String, value: row["AXValue"] as? String)
    }
}

/// `tap <index> --role r --label l --identifier i [--ax-action name | --value text]`.
struct TapRequest: Equatable {
    enum Effect: Equatable {
        case perform(String)
        case write(String)
    }

    let index: Int
    let effect: Effect
    private let role: String?
    private let label: String?
    private let identifier: String?

    /// nil when the arguments are not a tap: an unknown or repeated flag, a missing value, no role, or both effects.
    init?(_ argv: [String]) {
        guard let first = argv.first, let index = Int(first), index >= 0, argv.count % 2 == 1 else { return nil }
        var values: [String: String] = [:]
        for position in stride(from: 1, to: argv.count, by: 2) {
            guard ["--role", "--label", "--identifier", "--ax-action", "--value"].contains(argv[position]),
                  values.updateValue(argv[position + 1], forKey: argv[position]) == nil else { return nil }
        }
        guard let role = values["--role"], !role.isEmpty, values["--ax-action"] == nil || values["--value"] == nil else { return nil }
        self.index = index
        self.role = role
        label = values["--label"]
        identifier = values["--identifier"].flatMap { $0.isEmpty ? nil : $0 }
        effect = values["--value"].map(Effect.write) ?? .perform(values["--ax-action"] ?? "AXPress")
    }

    /// Whether the caller means the element this session retained at `index`.
    func names(_ observed: TapIdentity) -> Bool {
        role == observed.role && (label == nil || label == observed.label)
            && (identifier == nil || identifier == observed.identifier)
    }
}

/// Why a tap sent nothing. The caller observes again; the session stays open.
struct TapChanged: Error {
    let message: String
}

extension LiveNotifications {
    /// One action on an element of the last observation, after a check of that element only: no tree walk, no
    /// digest, no new token, so any number of taps can follow one observation. The gate is the user's: it is
    /// checked first and again right before the action.
    func tap(_ request: TapRequest, pid: pid_t, launch: Double, gate: SyntheticInputGate) -> [String: Any] {
        do {
            try gate.check()
            let element = try tapTarget(request, pid: pid, launch: launch)
            defer { AXUIElementSetMessagingTimeout(element, 0) }
            try gate.check()
            var reply: [String: Any]
            switch request.effect {
            case .perform(let action): reply = perform(action, on: element, role: rows[request.index]["role"] as? String)
            case .write(let value): reply = try write(value, to: element)
            }
            if reply["ok"] as? Bool == true {
                // After the action, so that the person sees it and the action does not wait for the picture of it.
                if let unshown = feedback(request.effect == .perform("AXPress") ? "press" : "set", index: request.index,
                                          afterDispatch: true) {
                    reply["cursorFeedback"] = unshown
                }
            }
            return reply
        } catch {
            return refusal(error)
        }
    }

    /// Points the drawn cursor at an observed element. The real pointer stays where it is, and nothing is pressed.
    func show(_ index: Int) -> [String: Any] {
        guard rows.indices.contains(index) else {
            return refusal(TapChanged(message: "the last observation has no element \(index)"))
        }
        feedback("move", index: index)
        return ["ok": true, "shown": ActionCursor.enabled]
    }

    /// Reads the observation only. A control without a frame has no place to show.
    @discardableResult
    private func feedback(_ verb: String, index: Int, afterDispatch: Bool = false) -> String? {
        let row = rows[index]
        let frame = ["x", "y", "width", "height"].compactMap { (row[$0] as? NSNumber)?.doubleValue }
        guard ActionCursor.enabled, frame.count == 4, frame[2] > 0, frame[3] > 0 else { return nil }

        let identity = TapIdentity(row: row)
        ActionCursor.describe(role: identity.role, subrole: row["AXSubrole"] as? String, name: identity.label, pid: pid)
        return ActionCursor.emit(verb, point: CGPoint(x: frame[0] + frame[2] / 2, y: frame[1] + frame[3] / 2),
                                 background: true, afterDispatch: afterDispatch)
    }

    /// Nothing was sent. The caller reads the window again, and the session stays open.
    func refusal(_ error: Error) -> [String: Any] {
        if let takeover = error as? UserTakeoverError {
            return ["ok": false, "dispatchState": takeover.dispatched ? "uncertain" : "not_started",
                    "refusal": takeover.refusal, "error": takeover.localizedDescription, "sequence": revision]
        }
        let message = (error as? TapChanged)?.message ?? error.localizedDescription
        return ["ok": false, "dispatchState": "not_started", "refusal": "tap_changed",
                "error": message + "; observe again", "sequence": revision]
    }

    private func tapTarget(_ request: TapRequest, pid: pid_t, launch: Double) throws -> AXUIElement {
        guard elements.indices.contains(request.index) else {
            throw TapChanged(message: "the last observation has no element \(request.index)")
        }
        let observed = TapIdentity(row: rows[request.index])
        guard request.names(observed) else {
            throw TapChanged(message: "element \(request.index) of the last observation is \(observed.role) \"\(observed.label)\", not the one named")
        }
        try validateModalTarget(rows: rows, target: request.index)
        guard (try? observedLaunch(pid)) == launch else {
            throw TapChanged(message: "the application instance changed")
        }

        // A tap is a hand on a control that is there. An application that needs a second to say so is busy.
        let element = elements[request.index]
        let app = AXUIElementCreateApplication(pid)
        for reference in [element, window, app] { AXUIElementSetMessagingTimeout(reference, 1) }
        defer { AXUIElementSetMessagingTimeout(window, 0) }
        guard nativeAXWindowID(window) == windowID, let children = axAttribute(window, "AXChildren") as? [AXUIElement] else {
            throw TapChanged(message: "the window changed or closed")
        }
        for child in children where !topLevel.contains(child) {
            guard axStringAttribute(child, "AXRole") != "AXSheet" else { throw TapChanged(message: "a sheet opened over the window") }
        }
        for other in axWindows(app) where !CFEqual(other, window) {
            guard (axAttribute(other, "AXModal") as? NSNumber)?.boolValue != true else {
                throw TapChanged(message: "a modal window is open")
            }
        }
        try checkElement(element, observed: observed)
        try checkEffect(request.effect, row: rows[request.index])
        return element
    }

    /// What the element can do comes from the observation, which saves a round trip: an application that no longer
    /// offers it answers the action itself with an error, and nothing happens.
    private func checkEffect(_ effect: TapRequest.Effect, row: [String: Any]) throws {
        switch effect {
        case .perform(let action):
            guard (row["actions"] as? [String])?.contains(action) == true else {
                throw TapChanged(message: "the element does not expose \(action)")
            }
        case .write:
            guard row["AXSubrole"] as? String != "AXSecureTextField" else {
                throw TapChanged(message: "a secure field takes no value from a tap")
            }
            guard row["valueSettable"] as? Bool == true else {
                throw TapChanged(message: "the value of the element is not settable")
            }
        }
    }

    private func checkElement(_ element: AXUIElement, observed: TapIdentity) throws {
        var names = ["AXRole", "AXTitle", "AXDescription", "AXIdentifier", "AXEnabled", "AXWindow"]
        // Read only where it is the label: the value of a text area can be a whole document.
        if observed.role == "AXStaticText" { names.append("AXValue") }
        var raw: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &raw) == .success,
              let read = raw as? [AnyObject], read.count == names.count else {
            throw TapChanged(message: "the element is gone")
        }
        let values = Dictionary(uniqueKeysWithValues: zip(names, read))
        func text(_ name: String) -> String? { values[name].flatMap { snapshotValue($0) } }
        let live = TapIdentity(role: text("AXRole"), title: text("AXTitle"), description: text("AXDescription"),
                               identifier: text("AXIdentifier"), value: text("AXValue"))
        guard !live.role.isEmpty else { throw TapChanged(message: "the element is gone") }
        guard live == observed else {
            throw TapChanged(message: "the element is now \(live.role) \"\(live.label)\"")
        }
        // A view that left the window (a tab that was switched away) still answers, but belongs to no window.
        guard let owner = values["AXWindow"], CFGetTypeID(owner) == AXUIElementGetTypeID(),
              CFEqual(owner, window) || elements.contains(where: { CFEqual($0, owner) }) else {
            throw TapChanged(message: "the element left the window")
        }
        guard (values["AXEnabled"] as? NSNumber)?.boolValue != false else {
            throw TapChanged(message: "the element is disabled")
        }
    }

    private func perform(_ action: String, on element: AXUIElement, role: String?) -> [String: Any] {
        let before = revision
        let start = ProcessInfo.processInfo.systemUptime
        let result: AXError
        if pressOpensMenu(role: role, axAction: action) {
            // The menu tracks inside the call, so the call returns only when the menu closes. An early error is
            // the only answer to wait for; whether the menu is there is the caller's next observation.
            let outcome = showContextMenu(perform: { AXUIElementPerformAction(element, action as CFString) },
                                          returnWaitMs: 150, menuAppeared: { true })
            if case .failed(let code) = outcome { result = AXError(rawValue: code) ?? .failure } else { result = .success }
        } else {
            return press(element, action: action, sequence: before)
        }
        return outcome(result, of: action, since: start, sequence: before)
    }

    /// The press of a control or a menu item that may answer with a dialog.
    func press(_ element: AXUIElement, action: String = "AXPress", sequence before: Int) -> [String: Any] {
        let start = ProcessInfo.processInfo.systemUptime
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
        let known = Set(axWindows(app) + axChildren(window))
        let result = pressWatching(perform: {
            AXUIElementSetMessagingTimeout(element, 2)
            return AXUIElementPerformAction(element, action as CFString)
        }, opened: { [window] in
            axWindows(app).contains { !known.contains($0) }
                || axChildren(window).contains { !known.contains($0) && axStringAttribute($0, "AXRole") == "AXSheet" }
        })
        switch result {
        case .returned(let error): return outcome(error, of: action, since: start, sequence: before)
        case .opened:
            var reply = outcome(.success, of: action, since: start, sequence: before)
            reply["opened"] = "dialog"
            return reply
        }
    }

    private func write(_ value: String, to element: AXUIElement) throws -> [String: Any] {
        var written: CFTypeRef = value as CFString
        if axAttribute(element, "AXValue") is NSNumber {
            // A slider or a stepper holds a number and refuses text.
            guard let number = Double(value), number.isFinite else {
                throw TapChanged(message: "the element holds a number and \"\(value.prefix(40))\" is none")
            }
            written = number as CFNumber
        }
        let before = revision
        let start = ProcessInfo.processInfo.systemUptime
        AXUIElementSetMessagingTimeout(element, 2)
        let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, written)
        var reply = outcome(result, of: "AXValue", since: start, sequence: before)
        // The caller decides what a different value means: a field may format or complete what it was given.
        if result == .success, let read = axAttribute(element, "AXValue").flatMap({ snapshotValue($0) }) {
            reply["value"] = read
        }
        return reply
    }

    func outcome(_ result: AXError, of name: String, since start: TimeInterval, sequence: Int) -> [String: Any] {
        var reply: [String: Any] = ["dispatchMs": (ProcessInfo.processInfo.systemUptime - start) * 1000, "sequence": sequence]
        switch result {
        case .success:
            reply["ok"] = true
            reply["dispatchState"] = "dispatched"
        case .invalidUIElement, .actionUnsupported, .attributeUnsupported, .illegalArgument, .notImplemented:
            reply["ok"] = false
            reply["dispatchState"] = "not_started"
            reply["refusal"] = "tap_changed"
            reply["error"] = "the application refused \(name) (AX \(result.rawValue)); observe again"
        default:
            reply["ok"] = false
            reply["dispatchState"] = "uncertain"
            reply["refusal"] = SnapshotRefusal.refused.rawValue
            reply["error"] = "\(name) failed or did not return (AX \(result.rawValue)). A control that opens a dialog holds "
                + "its press until the dialog closes. Observe before you act again"
        }
        return reply
    }
}
