import ApplicationServices
import AppKit
import Darwin
import Foundation
import SnapshotSupport

/// The per-attribute walk: one AX round trip per attribute per element. It is the ground truth
/// the bulk read is measured against, and the fallback when the bulk read has a gap.
struct LiveHierarchySource: RowSource {
    /// The window the walk starts at: it vanishing is a real failure, never skipped.
    var root: AXUIElement?

    func attribute(_ element: AXUIElement, _ name: String) -> Any? {
        axAttribute(element, name)
    }

    func children(of element: AXUIElement) throws -> [AXUIElement] {
        var raw: CFTypeRef?
        let read = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &raw)
        // An element below the window that went away during the walk (a streaming transcript row, a
        // ticking label) is no longer in the UI: the builder leaves out its row and subtree and counts
        // it, and the snapshot says how many (`vanishedDuringWalk`), instead of the whole read failing.
        if read == .invalidUIElement, let root, !CFEqual(element, root) {
            throw VanishedElement()
        }
        if read == .failure, let root, !CFEqual(element, root) {
            throw UnreadableChildren(read.rawValue)
        }
        try answered(read)
        guard read == .success || read == .attributeUnsupported || read == .noValue else {
            throw ObservedTreeError("AX tree read failed (\(read.rawValue)); refresh instead of assuming an empty subtree",
                                    vanished: read == .invalidUIElement)
        }
        return raw as? [AXUIElement] ?? []
    }

    private func answered(_ read: AXError) throws {
        guard read != .cannotComplete else {
            throw ObservedTreeError("the app did not answer a read of its window in time (AX \(read.rawValue)); it is busy, "
                + "so observe again when it answers. This is no evidence of an empty window")
        }
    }

    func count(_ element: AXUIElement, _ name: String) throws -> Int? {
        var count: CFIndex = 0
        let read = AXUIElementGetAttributeValueCount(element, name as CFString, &count)
        try answered(read)
        return read == .success ? count : nil
    }

    func elements(_ element: AXUIElement, _ name: String, limit: Int) throws -> [AXUIElement] {
        guard limit > 0 else { return [] }
        var values: CFArray?
        let read = AXUIElementCopyAttributeValues(element, name as CFString, 0, limit, &values)
        try answered(read)
        return read == .success ? values as? [AXUIElement] ?? [] : []
    }

    func element(_ element: AXUIElement, _ name: String) throws -> AXUIElement? {
        var raw: CFTypeRef?
        let read = AXUIElementCopyAttributeValue(element, name as CFString, &raw)
        try answered(read)
        guard read == .success, let raw, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }

    func actionNames(of element: AXUIElement) -> [String] {
        axActionNames(element)
    }

    func isValueSettable(_ element: AXUIElement) -> Bool? {
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success else {
            return nil
        }
        return settable.boolValue
    }
}

private let bulkAttributeList = ["AXRole", "AXSubrole", "AXInvalid", kAXPositionAttribute as String, kAXSizeAttribute as String, kAXChildrenAttribute as String] + observedAttributeKeys

/// True when the last tree came from the bulk read; reported by `see` so a slow snapshot can be
/// attributed instead of guessed.
private var workflowBulkUsed = false

private struct ObservedWindow {
    let ax: AXUIElement
    let id: CGWindowID
    let bounds: CGRect
}

private var workflowDispatchState: String?
/// `see --truncate`, or a token from one: every tree walk of this process cuts at the depth instead of
/// refusing, so act re-walks the window exactly as see cut it.
private var workflowTruncate = false

private func workflowFailure(_ message: String, category: SnapshotRefusal = .refused,
                             extras: [String: Any] = [:]) -> Never {
    if let state = workflowDispatchState {
        var payload: [String: Any] = ["ok": false, "error": message, "dispatchState": state, "refusal": category.rawValue]
        payload.merge(extras) { _, new in new }
        jsonOutput(payload)
        exit(1)
    }
    errorExit(message)
}

private func workflowFailure(_ error: Error, extras: [String: Any] = [:]) -> Never {
    if let deadline = error as? ScrollMotion.DeadlineExceeded {
        workflowDispatchState = deadline.dispatched ? "uncertain" : "not_started"
        workflowFailure(deadline.localizedDescription, extras: extras)
    }
    if let active = error as? UserActiveError {
        workflowDispatchState = inputGate.posted > 0 ? "uncertain" : "not_started"
        workflowFailure(active.localizedDescription, category: active.category, extras: extras)
    }
    if let takeover = error as? UserTakeoverError {
        workflowDispatchState = takeover.dispatched ? "uncertain" : "not_started"
        workflowFailure(takeover.localizedDescription, category: takeover.category, extras: extras)
    }

    workflowFailure(error.localizedDescription, category: workflowCategory(error), extras: extras)
}

/// End this command with a refusal. The process exits, except in a live session whose caller can go on: the
/// user took over, or nothing was sent at all. The caller returns right after it.
private func workflowRefuse(_ error: Error, extras: [String: Any] = [:]) {
    guard liveArguments != nil else { workflowFailure(error, extras: extras) }

    var payload: [String: Any] = ["ok": false, "error": error.localizedDescription]
    if let takeover = error as? UserTakeoverError {
        payload["refusal"] = takeover.refusal
        payload["dispatchState"] = takeover.dispatched ? "uncertain" : "not_started"
    } else if workflowDispatchState == "not_started", inputGate.posted == 0, !(error is UserActiveError) {
        payload["refusal"] = "not_started"
        payload["dispatchState"] = "not_started"
        payload["cause"] = workflowCategory(error).rawValue
    } else {
        workflowFailure(error, extras: extras)
    }
    payload.merge(extras) { _, new in new }
    liveReply(payload)
}

private func workflowCategory(_ error: Error) -> SnapshotRefusal {
    (error as? SnapshotError)?.category ?? (error as? SnapshotDispatchError)?.category
        ?? (error as? VisualCaptureError)?.category ?? .refused
}

private var liveInputReported = false

/// Print a reply. The first one of a live session says when macOS gave no event tap, so that the caller knows
/// that only the menu-bar corner stops the session.
private func liveReply(_ payload: [String: Any]) {
    var payload = payload
    if let liveUserInput, !liveInputReported {
        liveInputReported = true
        if !liveUserInput.available { payload["userInput"] = "unavailable" }
    }
    jsonOutput(payload)
}

/// A refusal that omits the rectangle it was compared against sends the caller hunting: a window
/// that repositioned itself between `see` and `act` is indistinguishable from a coordinate that was
/// always wrong. Name the received point, the window and its bounds, so one read settles which.

/// The element an AX hit test returned, with the app that owns it.
private func describeHit(_ hit: AXUIElement?) -> HitElement? {
    guard let hit else { return nil }
    var owner: pid_t = 0
    let pid: Int32? = AXUIElementGetPid(hit, &owner) == .success ? owner : nil
    let app = pid.flatMap { NSRunningApplication(processIdentifier: $0)?.localizedName }
    let title = axStringAttribute(hit, "AXTitle")
    let label = (title?.isEmpty == false ? title : nil) ?? axStringAttribute(hit, "AXDescription")
    return HitElement(app: app, pid: pid, role: axStringAttribute(hit, "AXRole"), label: label)
}

private func describeOutsideWindow(point: CGPoint, window: ObservedWindow) -> String {
    func whole(_ value: Double) -> Int {
        return Int(value.rounded())
    }

    let bounds = window.bounds
    let received = "\(whole(point.x)),\(whole(point.y))"
    let rectangle = "\(whole(bounds.origin.x)),\(whole(bounds.origin.y)) \(whole(bounds.width))x\(whole(bounds.height))"
    return "coordinate \(received) is outside snapshot window \(window.id), whose bounds are \(rectangle); "
        + "both are global logical points, and a window that moved since see needs a fresh see"
}

/// Where a window is right now, while it is on screen and still owned by `pid`; nil once it closed, hid or changed owner.
/// An `--allow-outside` drag reads it at every step: the window may move with the drag, but it must stay this window.
func onscreenWindowBounds(_ id: CGWindowID, pid: pid_t) -> CGRect? {
    let listed = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[CFString: Any]] ?? []
    for info in listed {
        guard (info[kCGWindowNumber] as? CGWindowID) == id, (info[kCGWindowOwnerPID] as? pid_t) == pid,
              (info[kCGWindowIsOnscreen] as? Bool) == true,
              let raw = info[kCGWindowBounds] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw) else { continue }
        return bounds
    }
    return nil
}

private var workflowInput: WorkflowArguments?
private var liveArguments: [String]?
private var liveNotifications: LiveNotifications?
/// Every window this session visited. An observer thread keeps an unowned pointer, so none is released.
private var liveVisited: [LiveNotifications] = []
private var liveFramesRunning = false
/// A single request can verify the same window many times. Share only the
/// permission preflight within that request, never the window evidence itself.
private var livePreflightPassed = false

/// Reuse the CLI parser, snapshot verification, modal checks and dispatch. A refusal that
/// exits the CLI also ends this connection. The owner never replays the failed request.
func cmdLiveSession(appName: String) {
    let pid = resolveApp(appName)
    let launch = workflowLaunch(pid)
    var frames: LiveFrames?
    defer { frames?.stop() }
    // Neither the lifetime nor the caller's SIGTERM may end the process between a down event and its release.
    let shutdown = LiveShutdown(exit: {
        frames?.stop()
        exit(0)
    })
    liveShutdown = shutdown
    let userInput = UserInputMonitor(pid: pid, scope: TakeoverScope(environment: ProcessInfo.processInfo.environment))
    liveUserInput = userInput
    DispatchQueue.global().asyncAfter(deadline: .now() + 300) { shutdown.expire() }
    // A handler, not SIG_IGN: a child process gets the default action back.
    signal(SIGTERM) { _ in }
    let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    terminate.setEventHandler {
        shutdown.cancel()
        // A call stuck in the target application must not keep the process alive.
        DispatchQueue.global().asyncAfter(deadline: .now() + 5) { exit(0) }
    }
    terminate.resume()
    defer { terminate.cancel() }
    while let line = readLine() {
        guard shutdown.begin() else { break }
        defer { shutdown.end() }
        autoreleasepool {
            workflowDispatchState = nil
            livePreflightPassed = false
            workflowTruncate = false
            workflowQuery = nil
            workflowQueryReport = nil
            workflowDeadline = nil
            workflowPhaseDeadline = nil
            workflowInput = nil
            resetLiveInputGates()
            ActionCursor.resetForLiveCommand()
            guard line.utf8.count <= 65536,
                  let request = try? JSONDecoder().decode([String: [String]].self, from: Data(line.utf8)),
                  let argv = request["args"], let op = argv.first else {
                errorExit("invalid live command or application instance changed")
            }
            // Both come before the application check below, which ends the session: a tap compares the
            // instance itself, and a quiet wait reads nothing from the application.
            if op == "tap" {
                liveReply(liveTap(Array(argv.dropFirst()), pid: pid, launch: launch, userInput: userInput))
                fflush(stdout)
                return
            }
            if op == "show", argv.count == 2, let index = Int(argv[1]), let liveNotifications {
                liveReply(liveNotifications.show(index))
                fflush(stdout)
                return
            }
            if op == "menu" || op == "react" || op == "chase" {
                _ = userInput.begin(gate: inputGate)
                defer { userInput.end() }
                let rest = Array(argv.dropFirst())
                guard let liveNotifications else { errorExit("observe the live application before acting") }
                switch op {
                case "menu": liveReply(liveNotifications.menu(rest, launch: launch, gate: inputGate))
                case "react": liveReply(liveNotifications.react(rest, launch: launch, gate: inputGate))
                default: liveReply(liveNotifications.chase(rest, frames: frames, launch: launch, gate: inputGate))
                }
                fflush(stdout)
                return
            }
            if op == "quiet", argv.count == 3, let quiet = Int(argv[1]), let limit = Int(argv[2]),
               (0...5000).contains(quiet), (1...5000).contains(limit) {
                let wait = userInput.waitUntilQuiet(Double(quiet) / 1000, within: Double(limit) / 1000)
                var reply: [String: Any] = ["ok": true, "quiet": wait.quiet, "idleMs": Int(min(wait.idle, 1_000_000) * 1000)]
                if wait.stopped { reply["stopped"] = true }
                liveReply(reply)
                fflush(stdout)
                return
            }
            guard resolveAppPid(appName) == pid, workflowLaunch(pid) == launch else {
                errorExit("invalid live command or application instance changed")
            }
            if argv == ["stop-frames"] {
                frames?.stop()
                frames = nil
                liveFramesRunning = false
                jsonOutput(["ok": true])
                fflush(stdout)
                return
            }
            if argv == ["current"] || argv == ["watch"], let liveNotifications, let token = liveNotifications.observation,
               token.effectiveScope == "window", let visual = token.visual {
                if op == "watch", !liveNotifications.changed(milliseconds: 40) {
                    // Absence of a hint never proves freshness. This reply cannot
                    // release input. The final current check is unconditional.
                    jsonOutput(["ok": true, "idle": true])
                    fflush(stdout)
                    return
                }
                // Inference can outlive a repaint which generated no AX event.
                // Compare without re-encoding a PNG or rotating the snapshot refs.
                do {
                    let window = try observedWindow(liveNotifications.window, pid: pid)
                    guard window.id == liveNotifications.windowID,
                          let image = windowImage(window.id) else {
                        errorExit("Live window unavailable for validation")
                    }
                    workflowTruncate = token.truncates
                    let tree = try observedTree(window.ax, depth: token.depth, scope: token.effectiveScope)
                    let pixels = try visual.comparableHash(of: image, seen: seenWindows)
                    let sameTree = tree.digest == token.digest
                    do {
                        try visual.validate(pid: pid, launch: launch, windowID: Int(window.id), bounds: VisualRect(window.bounds),
                                            pixelHash: pixels, width: image.width, height: image.height, now: Date().timeIntervalSince1970)
                        if op == "current", sameTree {
                            liveNotifications.checkedImage = visual.id
                        }
                        jsonOutput(sameTree ? ["ok": true, "current": true] : ["ok": true, "current": false, "changed": "tree"])
                    } catch VisualCaptureError.stale {
                        // A capture is also stale by age alone, and then nothing in the window changed.
                        let changed = !sameTree ? "tree" : visual.pixelHash != pixels ? "pixels" : "expired"
                        jsonOutput(["ok": true, "current": false, "changed": changed])
                    }
                } catch { errorExit("Cannot verify the live observation") }
                fflush(stdout)
                return
            }
            if op == "frames", let liveNotifications, argv.count == 2,
               let fps = Int(argv[1]), (1...30).contains(fps) {
                let id = liveNotifications.windowID
                if frames == nil {
                    let capture = LiveFrames(wake: liveNotifications)
                    do {
                        try capture.start(pid: pid, id: id, fps: fps)
                    } catch {
                        // The stream only tells early that something moved. The session works without it.
                        jsonOutput(["ok": false, "refusal": "no_frames", "error": error.localizedDescription])
                        fflush(stdout)
                        return
                    }
                    frames = capture
                    liveFramesRunning = true
                }
                guard let frames else { errorExit("window capture unavailable") }
                jsonOutput(frames.report())
                fflush(stdout)
                return
            }
            if op == "wake", (2...3).contains(argv.count), let ms = Int(argv[1]), (1...1000).contains(ms),
               let liveNotifications {
                let valueIndex = argv.count == 3 ? Int(argv[2]) : nil
                jsonOutput(["ok": true, "sequence": liveNotifications.wait(milliseconds: ms, valueIndex: valueIndex)])
                fflush(stdout)
                return
            }
            var parsed: WorkflowArguments?
            if ["see", "act"].contains(op) {
                do { parsed = try WorkflowArguments(Array(argv.dropFirst()), command: op) }
                catch {
                    // A key or a flag that does not exist is a mistake of one step, not the end of the session.
                    liveReply(["ok": false, "dispatchState": "not_started", "refusal": "invalid_arguments",
                               "sequence": liveNotifications?.revision ?? 0, "error": error.localizedDescription])
                    fflush(stdout)
                    return
                }
            }
            guard let parsed, parsed.values["--app"] == appName, op == "see" || (liveNotifications != nil && parsed.values["--snapshot"] != nil) else {
                errorExit("observe the live application before acting")
            }
            liveArguments = Array(argv.dropFirst())
            if op == "see" {
                cmdSee(appName: appName)
            } else {
                // The gate is closed at once when the user touched the target since the last observation.
                if parsed.values["--action"] != "get" { _ = userInput.begin(gate: inputGate) }
                cmdAct(appName: appName)
                userInput.end()
            }
            liveArguments = nil
            fflush(stdout)
        }
    }
}

private func liveTap(_ argv: [String], pid: pid_t, launch: Double, userInput: UserInputMonitor) -> [String: Any] {
    guard let request = TapRequest(argv), let liveNotifications else {
        return ["ok": false, "dispatchState": "not_started", "refusal": "tap_changed", "sequence": liveNotifications?.revision ?? 0,
                "error": "tap needs an observation and <index> --role r [--label l] [--identifier i] [--ax-action name | --value text]"]
    }
    _ = userInput.begin(gate: inputGate)
    defer { userInput.end() }
    return liveNotifications.tap(request, pid: pid, launch: launch, gate: inputGate)
}

/// The caller's deadline (`--budget-ms`), less a margin for printing the result and exiting.
private var workflowDeadline: TimeInterval?
/// A tighter deadline for one phase, such as the post-action refresh.
private var workflowPhaseDeadline: TimeInterval?

private func workflowRemaining() -> TimeInterval? {
    let now = ProcessInfo.processInfo.systemUptime
    let ends = [workflowDeadline, workflowPhaseDeadline].compactMap { $0 }
    return ends.min().map { $0 - now }
}

private func workflowExpired() -> Bool {
    (workflowRemaining() ?? 1) <= 0
}

/// The query of a `query`-scoped observation, from `see --query` or from the token `act` holds.
private var workflowQuery: TreeQuery?
/// What the last query walk read and skipped, reported by `see`.
private var workflowQueryReport: QueryWalkReport?

private func workflowArgument(_ flag: String) -> String? {
    workflowInput?.values[flag]
}

private func workflowFlag(_ flag: String) -> Bool {
    workflowInput?.flags.contains(flag) == true
}

private func workflowParse(_ command: String) -> String {
    do {
        let parsed = try WorkflowArguments(liveArguments ?? Array(args.dropFirst(2)), command: command)
        workflowInput = parsed
        if let budget = parsed.values["--budget-ms"].flatMap(Double.init) {
            workflowDeadline = ProcessInfo.processInfo.systemUptime + budget / 1000 - min(0.35, budget / 4000)
            // One stuck read (a busy app answers nothing for the default 6 s) must not eat the
            // whole budget: bound every AX read of this process.
            AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Float(min(3, max(0.25, budget / 3000))))
        }
        return parsed.values["--app"]!
    } catch {
        workflowFailure(error)
    }
}

private func workflowInteger(_ flag: String, defaultValue: Int? = nil) -> Int {
    guard let raw = workflowArgument(flag) else {
        if let fallback = defaultValue {
            return fallback
        }
        workflowFailure("\(flag) required")
    }
    guard let value = Int(raw), String(value) == raw else {
        workflowFailure("\(flag) must be an integer")
    }
    return value
}

/// Launch identity as a RECOVERABLE error. `workflowSnapshot` runs inside the catch that
/// `act --refresh` uses to fold a refresh failure into `after`, so an app that quit between the
/// dispatch and the refresh — which the action itself may have caused, by closing or quitting
/// it — must throw here. Exiting the process instead reports a dispatched action as failed, and
/// the caller can then retry desktop input that already happened.
func observedLaunch(_ pid: pid_t) throws -> Double {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_start_tvsec > 0 else {
        throw ObservedTreeError("app launch identity unavailable; cannot create or use a snapshot")
    }
    return Double(info.pbi_start_tvsec) + Double(info.pbi_start_tvusec) / 1_000_000
}

/// The same read where there is nothing to recover into: creating a snapshot in the first place.
private func workflowLaunch(_ pid: pid_t) -> Double {
    do {
        return try observedLaunch(pid)
    } catch {
        workflowFailure("app launch identity unavailable; cannot create or use a snapshot")
    }
}

private func workflowWindows(_ pid: pid_t, matching id: CGWindowID? = nil) -> [[CFString: Any]] {
    if liveArguments == nil || !livePreflightPassed {
        guard CGPreflightScreenCaptureAccess() else {
            workflowPermissionFailure(.screenRecording)
        }
        livePreflightPassed = liveArguments != nil
    }
    // Asking for all windows repeatedly is expensive on a busy desktop. An ID query
    // also returns hidden windows, so explicitly require the onscreen bit and owner.
    if let id {
        let rows = CGWindowListCopyWindowInfo([.optionIncludingWindow, .excludeDesktopElements], id)
            as? [[CFString: Any]] ?? []
        return rows.filter {
            ($0[kCGWindowNumber] as? CGWindowID) == id && ($0[kCGWindowOwnerPID] as? pid_t) == pid
                && ($0[kCGWindowIsOnscreen] as? Bool) == true
        }
    }
    return (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[CFString: Any]] ?? []).filter { ($0[kCGWindowOwnerPID] as? Int32) == pid }
}

/// The menu windows (`popUpMenuWindowLayer`) the app has on screen right now.
private func workflowMenuWindows(_ pid: pid_t) -> Set<Int> {
    let windows = workflowWindows(pid).map { info in
        Dictionary(uniqueKeysWithValues: info.map { ($0.key as String, $0.value) })
    }

    return menuWindowIDs(in: windows, pid: pid)
}

/// AXShowMenu on `element` through `showContextMenu` (which says why it must not wait for the call),
/// then up to one second looking for the menu it opened.
private func workflowShowMenu(_ element: AXUIElement, window: ObservedWindow, pid: pid_t, token: SnapshotToken,
                              baseline: ContextMenuBaseline) -> ShowMenuOutcome {
    showContextMenu(perform: { AXUIElementPerformAction(element, "AXShowMenu" as CFString) }, menuAppeared: {
        workflowContextMenuAppears(window: window, pid: pid, depth: token.depth, scope: token.effectiveScope,
                                   baseline: baseline, within: 1)
    })
}

/// What was open before a context-menu dispatch. The window tree's answer comes from the rows the act already
/// observed, so the baseline costs one window-list read and one bounded application read.
private func workflowMenuBaseline(pid: pid_t, rows: [[String: Any]]) -> ContextMenuBaseline {
    ContextMenuBaseline(windows: workflowMenuWindows(pid),
                        applicationMenu: applicationMenuState(pid: pid, timeout: 0.5) ?? true,
                        windowMenu: treeCarriesOpenMenu(rows))
}

/// The first item titles of the app's open context menu: best-effort metadata read AFTER the menu was seen,
/// so it gets its own deadline (half a second, inside what is left of the caller's budget) and returns what it
/// read by then, partial or empty, rather than delay the action result (review of #530).
private func workflowOpenMenuItems(_ pid: pid_t) -> [String] {
    let seconds = min(0.5, max(0, (workflowRemaining() ?? 3) - 0.3))
    guard seconds > 0 else { return [] }

    let source = DeadlineHierarchySource(LiveHierarchySource(), deadline: ProcessInfo.processInfo.systemUptime + seconds,
                                         perRead: 0.25)
    guard let menu = findOpenContextMenu(app: AXUIElementCreateApplication(pid), source: source,
                                         expired: source.expired) else { return [] }

    return menuItemTitles(menu: menu, source: source, expired: source.expired)
}

/// The element of this app under `point`, from a hit test rooted at the app, so the answer is never
/// another app's window on top.
func workflowElement(at point: CGPoint, pid: pid_t) -> AXUIElement? {
    var hit: AXUIElement?
    guard AXUIElementCopyElementAtPosition(AXUIElementCreateApplication(pid), Float(point.x), Float(point.y), &hit) == .success,
          let hit else { return nil }
    var owner: pid_t = 0
    guard AXUIElementGetPid(hit, &owner) == .success, owner == pid else { return nil }

    return hit
}

private func workflowSameFrame(_ first: CGRect, _ second: CGRect) -> Bool {
    abs(first.minX - second.minX) < 1 && abs(first.minY - second.minY) < 1
        && abs(first.width - second.width) < 1 && abs(first.height - second.height) < 1
}


func nativeAXWindowID(_ element: AXUIElement) -> CGWindowID? {
    typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    guard let handle = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY) else { return nil }
    defer { dlclose(handle) }
    guard let symbol = dlsym(handle, "_AXUIElementGetWindow") else { return nil }
    let getWindow = unsafeBitCast(symbol, to: GetWindow.self)
    var id: CGWindowID = 0
    return getWindow(element, &id) == .success && id > 0 ? id : nil
}

private func observedWindow(_ ax: AXUIElement, pid: pid_t) throws -> ObservedWindow {
    let frame = axFrame(ax)
    guard frame.origin.x.isFinite, frame.origin.y.isFinite,
          frame.width.isFinite, frame.height.isFinite, frame.width > 0, frame.height > 0,
          (axAttribute(ax, "AXMinimized") as? Bool) != true else {
        throw ObservedTreeError("selected window is minimized or has no usable geometry; inspect again"
            + (sessionScreenLocked() ? " (the screen is locked, CGSSessionScreenIsLocked, and macOS reports no window geometry until it unlocks)" : ""))
    }
    let nativeID = nativeAXWindowID(ax)
    let matches = workflowWindows(pid, matching: nativeID).filter { info in
        guard let expectedID = info[kCGWindowNumber] as? CGWindowID else { return false }
        guard let raw = info[kCGWindowBounds] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw) else {
            return false
        }
        return matchesNativeWindowIdentity(reportedID: nativeID, expectedID: expectedID,
            frameMatches: workflowSameFrame(bounds, frame))
    }
    guard matches.count == 1, let id = matches[0][kCGWindowNumber] as? CGWindowID else {
        throw ObservedTreeError("selected AX window has \(matches.count) matching on-screen CG windows; refusing an ambiguous or offscreen screenshot",
                                offscreen: matches.isEmpty)
    }
    // Matching a frame is safe only when exactly one AX window owns it too.
    if nativeID == nil {
        let sameFrame = axWindows(AXUIElementCreateApplication(pid)).filter { workflowSameFrame(axFrame($0), frame) }
        guard sameFrame.count == 1 else {
            throw ObservedTreeError("multiple AX windows share the selected frame; cannot prove screenshot ownership")
        }
    }
    return ObservedWindow(ax: ax, id: id, bounds: frame)
}

private func workflowWindow(_ ax: AXUIElement, pid: pid_t) -> ObservedWindow {
    do {
        return try observedWindow(ax, pid: pid)
    } catch {
        workflowFailure(error)
    }
}

private func observedTree(_ window: AXUIElement, depth: Int, scope: String) throws -> ObservedTreeData {
    workflowBulkUsed = false
    let live = LiveHierarchySource(root: window)
    let reader = scope != "chrome" && ProcessInfo.processInfo.environment["AX_TOOL_NO_BULK"] == nil ? BulkHierarchyReader() : nil
    let lists = scope == "chrome" ? nil : try LongLists(in: window, source: live, expired: workflowExpired)
    func partsSource(everyRow: Bool) -> HierarchySource? {
        guard let lists, !lists.isEmpty else { return nil }
        return LongListSource(lists: lists, everyRow: everyRow, live: live) { part in
            guard let reader else { return live }
            return try reader.read(root: part, attributes: bulkAttributeList, maxDepth: depth + 2, maxArrayCount: observedElementLimit)
        }
    }
    if scope == "query" {
        guard let query = workflowQuery else { throw ObservedTreeError("a query scope needs --query") }
        let source = partsSource(everyRow: true) ?? live
        let result = try buildQueryTree(root: window, source: source, depth: depth,
                                        query: query, expired: workflowExpired)
        workflowQueryReport = result.report
        return result.tree
    }
    // The bulk read cannot stop at a web area, so under chrome scope it would fetch the whole
    // page only for the builder to discard it; the walk never descends into it. Measured on
    // Brave 2026-09-11: walk 342-461 ms, bulk 544-911 ms for the same 125 rows.
    guard !workflowExpired() else { throw ObservedTreeError(observationBudgetMessage(walked: 0)) }
    if let source = partsSource(everyRow: false) {
        let tree = try buildObservedTree(root: window, source: source, depth: depth, scope: scope,
                                        truncate: workflowTruncate, expired: workflowExpired)
        workflowBulkUsed = reader != nil
        return tree
    }
    if let reader {
        do {
            let source = try reader.read(root: window, attributes: bulkAttributeList, maxDepth: depth + 2, maxArrayCount: observedElementLimit)
            let tree = try buildObservedTree(root: window, source: source, depth: depth, scope: scope,
                                            truncate: workflowTruncate, expired: workflowExpired)
            workflowBulkUsed = true
            return tree
        } catch is BulkHierarchyError {
            // A structural gap in the bulk result (an element it did not return, a truncated
            // children list) is answered by the per-attribute walk, which is the ground truth.
        }
    }
    return try buildObservedTree(root: window, source: live, depth: depth, scope: scope,
                                 truncate: workflowTruncate, expired: workflowExpired)
}

private func workflowTree(_ window: AXUIElement, depth: Int, scope: String) -> ObservedTreeData {
    do {
        return try observedWholeTree(window, depth: depth, scope: scope)
    } catch {
        workflowFailure(error)
    }
}

/// A streaming window (a hub transcript, a ticking list) drops an element mid-walk: read the
/// whole tree again (bounded by recoverSnapshotRead) instead of refusing the act.
private func observedWholeTree(_ window: AXUIElement, depth: Int, scope: String) throws -> ObservedTreeData {
    try recoverSnapshotRead(isTransient: ObservedTreeError.isVanished) {
        try observedTree(window, depth: depth, scope: scope)
    }.value
}

private struct SnapshotUnstable: Error {
    let message = "UI changed during observation; run see again"
    let changes: [[String: Any]]
}

/// Image snapshots bracket the capture with matching AX reads. AX-only inspection uses one
/// traversal; execution still validates the observed target immediately before input.
/// `settled` reuses a tree that the post-action settle phase already read.
private func workflowSnapshot(appName: String, pid: pid_t, launch: Double, window: ObservedWindow, index: Int,
                              depth: Int, scope: String, path requestedPath: String?,
                              settled: ObservedTreeData?, captureImage: Bool = true, perception: VisualPerceptionOptions? = nil) throws -> [String: Any] {
    var firstRead = true
    let recovered = try recoverSnapshotRead(isTransient: { $0 is SnapshotUnstable || ObservedTreeError.isVanished($0) }) {
        let initialTree = firstRead ? settled : nil
        // The caller just checked the window. Keep the closing geometry check
        // around every capture, and reopen the window on every recovery attempt.
        let currentWindow = try firstRead && liveArguments != nil && settled == nil
            ? window : observedWindow(window.ax, pid: pid)
        firstRead = false
        guard currentWindow.id == window.id, try observedLaunch(pid) == launch else {
            throw SnapshotError.refusal(.scopeChanged, "window or app instance changed during observation recovery")
        }
        return try workflowSnapshotOnce(appName: appName, pid: pid, launch: launch, window: currentWindow, index: index,
            depth: depth, scope: scope, path: requestedPath, settled: initialTree, captureImage: captureImage, perception: perception)
    }
    var result = recovered.value
    if recovered.retries > 0 { result["observationRecovery"] = ["retries": recovered.retries] }
    return result
}

private func workflowSnapshotOnce(appName: String, pid: pid_t, launch: Double, window: ObservedWindow, index: Int,
                                  depth: Int, scope: String, path requestedPath: String?,
                                  settled: ObservedTreeData?, captureImage: Bool, perception: VisualPerceptionOptions?) throws -> [String: Any] {
    if settled == nil { liveNotifications?.beginRead() }
    let tree = try settled ?? observedTree(window.ax, depth: depth, scope: scope)
    let image = captureImage ? windowImage(window.id) : nil
    if captureImage && image == nil {
        throw ObservedTreeError("screenshot failed for the selected window; no snapshot issued")
    }
    let capturedAt = Date().timeIntervalSince1970
    let refreshed = try observedWindow(window.ax, pid: pid)
    let after = try captureImage ? observedTree(window.ax, depth: depth, scope: scope) : tree
    let toleratedDrift = after.digest == tree.digest ? nil : toleratedObservationDrift(before: tree.rows, after: after.rows)
    guard refreshed.id == window.id, refreshed.bounds == window.bounds,
          try observedLaunch(pid) == launch, after.digest == tree.digest || toleratedDrift != nil else {
        var changes: [[String: Any]] = []
        for index in 0..<max(tree.rows.count, after.rows.count) {
            let beforeRow = index < tree.rows.count ? tree.rows[index] : [:]
            let afterRow = index < after.rows.count ? after.rows[index] : [:]
            let fields = Set(beforeRow.keys).union(afterRow.keys).filter { key in
                String(describing: beforeRow[key]) != String(describing: afterRow[key])
            }.sorted()
            if !fields.isEmpty {
                changes.append(["index": index, "fields": fields])
            }
        }
        throw SnapshotUnstable(changes: changes)
    }
    var screenshot: [String: Any] = [:]
    var visual: VisualCaptureIdentity?
    var perceptionResult: [String: Any] = [:]
    var gray: GrayImage?
    if let image {
        gray = GrayImage(image)
        let path = requestedPath ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("control-see-\(UUID().uuidString).png").path
        guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
            throw ObservedTreeError("PNG encoding failed")
        }
        do { try png.write(to: URL(fileURLWithPath: path), options: .atomic) }
        catch { throw ObservedTreeError("cannot save snapshot: \(error.localizedDescription)") }
        screenshot = ["path": URL(fileURLWithPath: path).path, "width": image.width, "height": image.height]
        let privateFrames = tree.rows.enumerated().compactMap { index, row -> CGRect? in
            guard ["AXTextField", "AXTextArea", "AXComboBox"].contains(row["role"] as? String ?? "") ||
                  row["AXSubrole"] as? String == "AXSecureTextField" ||
                  (scope == "chrome" && row["role"] as? String == "AXWebArea") else { return nil }
            return tree.frames[index]
        }
        let result = try visualPerception(image: image, png: png, gray: gray, pid: pid, launch: launch, windowID: Int(window.id),
            bounds: window.bounds, capturedAt: capturedAt, options: perception, privateFrames: privateFrames)
        visual = result.0
        perceptionResult = result.1
    }
    let token = SnapshotToken(pid: pid, launch: launch, window: Int(window.id), depth: depth,
                              digest: tree.digest, created: capturedAt, scope: scope, visual: visual,
                              query: scope == "query" ? workflowQuery : nil,
                              document: scope == "window" ? try documentScope(tree.rows) : nil,
                              truncate: workflowTruncate)
    let encoded: String
    do {
        encoded = try JSONEncoder().encode(token).base64EncodedString()
    } catch {
        throw ObservedTreeError("cannot encode snapshot token: \(error.localizedDescription)")
    }
    var publicRows = tree.rows.map { row in row.filter { $0.key != "identity" } }
    // Added to the returned rows only, after the digest: whether pixels show a control is evidence
    // about this capture, not part of the tree identity act validates against.
    if let gray {
        for index in undrawnRows(rows: tree.rows, frames: tree.frames, window: window.bounds, image: gray) {
            publicRows[index]["drawn"] = false
        }
    }
    var queryReport: [String: Any] = [:]
    if scope == "query", let query = workflowQuery, let report = workflowQueryReport {
        queryReport = report.dictionary
        queryReport["text"] = query.text
        if let role = query.role { queryReport["role"] = role }
        queryReport["depth"] = depth
    }
    var output: [String: Any] = ["ok": true, "app": appName, "pid": pid, "processLaunch": launch,
            "window": ["id": window.id, "index": index, "title": axStringAttribute(window.ax, "AXTitle") ?? "",
                       "x": window.bounds.minX, "y": window.bounds.minY,
                       "width": window.bounds.width, "height": window.bounds.height],
            "screenshot": screenshot, "imageCaptured": captureImage, "perception": perceptionResult,
            "snapshot": encoded, "scope": scope, "expiresInSeconds": 120, "bulk": workflowBulkUsed,
            // The count of the tree these elements came from, not of the second read that checked it.
            "vanishedDuringWalk": tree.vanished,
            "unreadableSubtrees": tree.unreadableSubtrees,
            "elements": publicRows]
    // `app` is what the caller typed. A caller that keeps out of some apps needs the app it really got.
    let application = NSRunningApplication(processIdentifier: pid)
    if let bundleId = application?.bundleIdentifier {
        output["bundleId"] = bundleId
    }
    if let name = application?.localizedName {
        output["appName"] = name
    }
    if !queryReport.isEmpty {
        output["query"] = queryReport
    }
    if let toleratedDrift {
        // The rows and the token describe the FIRST read; the screenshot may show either width.
        output["observationTolerated"] = ["reason": "only rows that take no action (a label's width, a clock, a playhead) changed between the reads around the screenshot",
                                          "changes": toleratedDrift]
    }
    if !tree.truncatedAt.isEmpty {
        // Rows at --depth whose children were left out; every index still addresses the same element.
        output["truncated"] = true
        output["truncatedAt"] = tree.truncatedAt
    }

    liveNotifications?.remember(tree, token: token)
    return output
}

/// Wait until two consecutive reads agree, so a post-action snapshot describes a UI that has
/// finished moving. Sky settles on AXObserver notifications; polling the digest needs no run
/// loop subscription. Capped at one second.
/// Wait for the menu a press was supposed to open, and press once more if it never arrived.
///
/// 🛑 The second press is safe ONLY because it is state-verified. A menu button TOGGLES, so a
/// blind retry closes exactly what the first press opened. This one runs only when a fresh read
/// proves that NO menu is open in the window, and a press with nothing open cannot close anything.
/// An unreadable tree counts as "something is open", because guessing the other way is the one
/// mistake that undoes the caller's work.
///
/// Measured 2026-09-22 driving a live SwiftUI menu button: a press issued while the previous menu
/// was still dismissing was swallowed, once in five attempts, and the refresh then returned a tree
/// with no menu while reporting success.
private func workflowAwaitOpenedMenu(window: ObservedWindow, pid: pid_t, owner: Int, element: AXUIElement,
                                     axAction: String, depth: Int, scope: String) -> [String: Any] {
    func state() -> (ours: Bool, any: Bool) {
        guard let tree = try? observedTree(window.ax, depth: depth, scope: scope) else { return (false, true) }

        return (openMenuIndex(owner: owner, rows: tree.rows) != nil, treeCarriesOpenMenu(tree.rows) || applicationShowsMenu(pid: pid))
    }

    func waitForOurs(_ seconds: TimeInterval) -> (ours: Bool, any: Bool) {
        let deadline = Date().addingTimeInterval(seconds)
        var seen = state()
        while !seen.ours, Date() < deadline {
            Thread.sleep(forTimeInterval: 0.05)
            seen = state()
        }

        return seen
    }

    let first = waitForOurs(1.5)
    if first.ours {
        return ["menuOpened": true]
    }

    guard !first.any else {
        return ["menuOpened": false,
                "menuNote": "a menu is open, but not under this control in the window (it may be this control's own, shown at app level); not pressing again"]
    }

    // The retry repeats the action the caller asked for: an `AXShowMenu` retried as `AXPress`
    // would do something else on a control whose press is not its menu.
    workflowAXAction(element, action: axAction)
    let second = waitForOurs(1.5)

    return ["menuOpened": second.ours, "menuPressRetried": true]
}

/// Whether an AXMenu is among the APPLICATION's own children, or nil when the application cannot be
/// read. A contextual menu is not guaranteed to live under the window: Accessibility may expose it
/// there instead, and reading the window alone saw "nothing open", so a retry pressed again and closed
/// the menu the first press had opened. `timeout` is ONE deadline for the whole read, children included,
/// and is capped by what is left of the caller's budget; without either, the 6 s AX default bounds it. Out of
/// time means nil, never "no menu" (`applicationChildMenuState`).
private func applicationMenuState(pid: pid_t, timeout: TimeInterval? = nil) -> Bool? {
    let seconds = min(timeout ?? 6, workflowRemaining() ?? .infinity)
    guard seconds > 0 else { return nil }

    let source = DeadlineHierarchySource(LiveHierarchySource(), deadline: ProcessInfo.processInfo.systemUptime + seconds,
                                         perRead: max(0.05, seconds))
    return applicationChildMenuState(app: AXUIElementCreateApplication(pid), source: source)
}

/// Before a press is retried, an application that cannot be read counts as "a menu may be open", for
/// the same reason an unreadable window tree does: pressing again could close it.
private func applicationShowsMenu(pid: pid_t) -> Bool {
    applicationMenuState(pid: pid) ?? true
}

/// Whether a context menu shows after AXShowMenu: at application level, where AppKit puts one, or in
/// the window. Never retried: a second AXShowMenu is not a way to learn whether the first one worked,
/// and the AX call itself cannot say, since it returns only when the menu closes. Only a menu seen
/// counts: an application that cannot be read proves nothing here. The wait has its own phase
/// deadline, so one slow tree read cannot outlast it, and the caller's deadline comes back after.
///
/// A new menu window on the window server's menu layer is checked first: SwiftUI nests a context
/// menu inside the view that owns it, deeper than a shallow tree read may reach, while the menu
/// window exists wherever the Accessibility tree puts the menu. `baseline` holds what was open before
/// the dispatch, for all three answers, so a menu already open does not answer for a new one
/// (`newContextMenuSeen`).
private func workflowContextMenuAppears(window: ObservedWindow, pid: pid_t, depth: Int, scope: String,
                                        baseline: ContextMenuBaseline, within seconds: TimeInterval) -> Bool {
    let deadline = ProcessInfo.processInfo.systemUptime + seconds
    let callerPhase = workflowPhaseDeadline
    workflowPhaseDeadline = min(callerPhase ?? deadline, deadline)
    defer { workflowPhaseDeadline = callerPhase }
    func left() -> TimeInterval { deadline - ProcessInfo.processInfo.systemUptime }

    while left() > 0 {
        let seen = newContextMenuSeen(baseline: baseline, windows: { workflowMenuWindows(pid) },
                                      applicationMenu: { applicationMenuState(pid: pid, timeout: min(left(), 0.5)) },
                                      windowMenu: {
                                          guard left() > 0, let tree = try? observedTree(window.ax, depth: depth, scope: scope) else { return nil }
                                          return treeCarriesOpenMenu(tree.rows)
                                      })
        if seen {
            return true
        }

        Thread.sleep(forTimeInterval: min(0.1, max(0, left())))
    }

    return false
}

/// What `--refresh` is waiting for, when the action it follows is known to start something.
private struct SettleExpectation {
    let name: String
    let timeout: TimeInterval
    let holds: ([[String: Any]]) -> Bool
}

/// 🛑 Two equal reads mean the tree is not moving. That is NOT the same as the tree having
/// finished what the action started, because a tree that has not BEGUN to change reads identical
/// twice in 50 ms as well. Measured 2026-09-22 against a live SwiftUI menu button: the press
/// returned `.success` at once, the menu was built a moment later, and 2 of 5 refreshes returned a
/// tree with no menu in it while all 5 reported `ok: true`.
///
/// So a caller that knows what it started says so, and stability alone stops being the proof.
private func workflowSettle(_ window: AXUIElement, depth: Int, scope: String,
                            awaiting: SettleExpectation? = nil) throws -> ObservedTreeData {
    liveNotifications?.beginRead()
    var previous = try observedTree(window, depth: depth, scope: scope)
    // The live runner checks a concrete predicate on this first read and waits
    // for notifications if it fails. Preserve the menu-specific settling contract.
    if liveArguments != nil, awaiting == nil { return previous }
    let deadline = Date().addingTimeInterval(awaiting?.timeout ?? 1)
    while Date() < deadline {
        Thread.sleep(forTimeInterval: 0.05)
        let next = try observedTree(window, depth: depth, scope: scope)
        if next.digest == previous.digest, awaiting?.holds(next.rows) ?? true {
            return next
        }
        previous = next
    }
    return previous
}

/// The post-action snapshot for `act --refresh`. A failure here lands inside `after`, never as
/// the action failing: the action was dispatched, and the caller must not retry it just because
/// the UI was still moving.
private func workflowAfterState(appName: String, pid: pid_t, launch: Double, window: ObservedWindow,
                                token: SnapshotToken, awaiting: SettleExpectation? = nil) -> [String: Any] {
    do {
        let current = try observedWindow(window.ax, pid: pid)
        let settled = try workflowSettle(current.ax, depth: token.depth, scope: token.effectiveScope, awaiting: awaiting)
        guard let index = axWindows(AXUIElementCreateApplication(pid)).firstIndex(where: { CFEqual($0, current.ax) }) else {
            return ["ok": false, "error": "window list changed after the action; run see again"]
        }
        var snapshot = try workflowSnapshot(appName: appName, pid: pid, launch: launch, window: current, index: index,
                                    depth: token.depth, scope: token.effectiveScope,
                                    path: workflowArgument("--path"), settled: settled, captureImage: !workflowFlag("--no-image"))
        if let awaiting {
            // Judged on the rows actually RETURNED, not on the settle's last read. That is the
            // claim the caller needs: is the thing in the snapshot I am holding.
            let arrived = awaiting.holds((snapshot["elements"] as? [[String: Any]]) ?? [])
            snapshot["awaited"] = ["what": awaiting.name, "arrived": arrived,
                                   "timeoutSeconds": awaiting.timeout]
            if !arrived {
                snapshot["note"] = "\(awaiting.name) did not appear within \(awaiting.timeout)s; the action was dispatched, so inspect before repeating it"
            }
        }

        return snapshot
    } catch let unstable as SnapshotUnstable {
        return ["ok": false, "error": unstable.message, "changedElements": unstable.changes]
    } catch {
        return ["ok": false, "error": error.localizedDescription]
    }
}

private func workflowSelectOption(_ element: AXUIElement, value: String) throws {
    if axStringAttribute(element, "AXValue") == value { return }
    guard axActionNames(element).contains("AXPress") else {
        throw SnapshotError.refusal(.refused, "dropdown cannot open its observed options")
    }
    let opened = performActionWithTimeout(element, action: "AXPress", timeoutMs: 1500)
    guard opened == .success else {
        throw SnapshotError.refusal(.refused, "dropdown opening did not complete; inspect before retrying")
    }
    var selected = false
    var menu: AXUIElement?
    defer {
        if !selected, let menu, axActionNames(menu).contains("AXCancel") {
            let cancelled = performActionWithTimeout(menu, action: "AXCancel", timeoutMs: 500)
            if cancelled != .success {
                fputs("Could not dismiss the unselected dropdown (AX \(cancelled.rawValue))\n", stderr)
            }
        }
    }
    let deadline = ProcessInfo.processInfo.systemUptime + 1
    var tree = try buildObservedTree(root: element, source: LiveHierarchySource(), depth: 8, scope: "window")
    while !tree.rows.contains(where: { $0["role"] as? String == "AXMenuItem" }), ProcessInfo.processInfo.systemUptime < deadline {
        Thread.sleep(forTimeInterval: 0.1)
        tree = try buildObservedTree(root: element, source: LiveHierarchySource(), depth: 8, scope: "window")
    }
    if let index = tree.rows.firstIndex(where: { $0["role"] as? String == "AXMenu" }) { menu = tree.elements[index] }
    let index = try exactMenuOptionIndex(rows: tree.rows, value: value)
    let result = performActionWithTimeout(tree.elements[index], action: "AXPress", timeoutMs: 1500)
    guard result == .success else {
        throw SnapshotError.refusal(.refused, "dropdown selection did not complete; inspect before retrying")
    }
    selected = true
    let readbackDeadline = ProcessInfo.processInfo.systemUptime + 1
    while axStringAttribute(element, "AXValue") != value, ProcessInfo.processInfo.systemUptime < readbackDeadline {
        Thread.sleep(forTimeInterval: 0.1)
    }
    guard axStringAttribute(element, "AXValue") == value else {
        throw SnapshotError.refusal(.refused, "dropdown selection read-back differs; inspect before retrying")
    }
}

private func workflowPermissions() {
    guard AXIsProcessTrusted() else {
        workflowPermissionFailure(.accessibility)
    }
}

/// A missing grant in the shape every permission refusal has, plus the dispatch state once an
/// action is underway.
private func workflowPermissionFailure(_ grant: PermissionGrant) -> Never {
    var refusal = permissionRefusal(grant, responsible: responsibleProcess(), pid: getpid())
    if let state = workflowDispatchState {
        refusal["dispatchState"] = state
    }
    jsonOutput(refusal)
    exit(1)
}

private func workflowWindowByID(_ id: Int, pid: pid_t) -> ObservedWindow {
    do {
        return try observedWindowByID(id, pid: pid)
    } catch {
        workflowFailure(error)
    }
}

private func observedWindowByID(_ id: Int, pid: pid_t) throws -> ObservedWindow {
    guard let windowID = CGWindowID(exactly: id), windowID > 0 else {
        throw SnapshotError.refusal(.scopeChanged, "invalid window ID")
    }
    let cgWindows = workflowWindows(pid, matching: windowID)
    guard cgWindows.count == 1, let bounds = cgWindows[0][kCGWindowBounds] as? NSDictionary,
          let frame = CGRect(dictionaryRepresentation: bounds) else {
        throw SnapshotError.refusal(.scopeChanged, "selected window is closed or offscreen; run see again")
    }
    let matches = axWindows(AXUIElementCreateApplication(pid)).filter {
        let reported = nativeAXWindowID($0)
        if let reported, reported != windowID { return false }
        return matchesNativeWindowIdentity(reportedID: reported, expectedID: windowID,
            frameMatches: workflowSameFrame(axFrame($0), frame))
    }
    guard matches.count == 1 else {
        throw SnapshotError.refusal(.scopeChanged, "selected window identity is missing or ambiguous; run see again")
    }
    let window = try observedWindow(matches[0], pid: pid)
    guard Int(window.id) == id else {
        throw SnapshotError.refusal(.scopeChanged, "selected window identity changed; run see again")
    }
    return window
}

private func windowCandidates(_ windows: [AXUIElement]) -> [WindowCandidate] {
    windows.enumerated().map { index, window in
        WindowCandidate(index: index, windowID: nativeAXWindowID(window).map { Int($0) },
                        title: axStringAttribute(window, "AXTitle") ?? "",
                        subrole: axStringAttribute(window, "AXSubrole"), height: Double(axFrame(window).height),
                        minimized: (axAttribute(window, "AXMinimized") as? NSNumber)?.boolValue == true)
    }
}

/// The windows of the app, front to back, so that a live caller sees a new one and can go there.
private func liveWindows(_ windows: [AXUIElement], _ candidates: [WindowCandidate]) -> [[String: Any]] {
    candidates.compactMap { candidate in
        guard let id = candidate.windowID, !candidate.minimized else { return nil }

        let window = windows[candidate.index]
        let frame = axFrame(window)
        return ["windowId": id, "title": candidate.title, "secondary": candidate.secondary,
                "modal": windows.count > 1 && (axAttribute(window, "AXModal") as? NSNumber)?.boolValue == true,
                "width": Double(frame.width), "height": Double(frame.height)]
    }
}

/// A busy app and an app without a window need different next steps.
private func windowlessMessage(_ appName: String, _ read: AXError) -> String {
    read == .cannotComplete
        ? "\(appName) did not answer in time (AX \(read.rawValue)); it is busy, so try again when it answers"
        : "no AX windows for \(appName); verify permissions and app state"
}

func cmdSee(appName _: String) {
    let appName = workflowParse("see")
    workflowTruncate = workflowFlag("--truncate")
    workflowPermissions()
    let pid = resolveApp(appName)
    let launch = workflowLaunch(pid)
    let started = ProcessInfo.processInfo.systemUptime
    let (windows, windowsRead) = axWindowsRead(AXUIElementCreateApplication(pid))
    let requested = workflowArgument("--window-index")
    guard !windows.isEmpty else {
        let message = windowlessMessage(appName, windowsRead)
        guard liveArguments != nil else { workflowFailure(message) }

        // An application that just started has no window yet: the caller asks again.
        liveReply(["ok": false, "refusal": "no_window", "error": message])
        return
    }
    if requested != nil && workflowArgument("--window-id") != nil {
        workflowFailure("choose --window-index or --window-id, not both")
    }
    let candidates = windowCandidates(windows)
    // A popup (a translate bubble, a hover card) is a window too; it must not make the one real
    // window ambiguous. Anything else stays the caller's choice, named by window ID.
    var chosenIndex: Int?
    if requested == nil && workflowArgument("--window-id") == nil {
        let front = workflowFlag("--front-window") ? frontWindowIndex(candidates) : nil
        guard let only = defaultWindowIndex(candidates) ?? front else {
            jsonOutput(["ok": false,
                        "error": "multiple windows; choose one by window ID (the API's window_id, the CLI's --window-id) from these candidates",
                        "pid": pid, "windows": candidates.map { candidate -> [String: Any] in
                            var entry: [String: Any] = ["index": candidate.index, "title": candidate.title,
                                                        "height": axPx(CGFloat(candidate.height)),
                                                        "width": axPx(axFrame(windows[candidate.index]).width),
                                                        "secondary": candidate.secondary, "minimized": candidate.minimized]
                            if let id = candidate.windowID { entry["windowId"] = id }
                            if let subrole = candidate.subrole { entry["subrole"] = subrole }
                            return entry
                        }])
            exit(1)
        }
        chosenIndex = only
    }
    let index: Int
    let window: ObservedWindow
    if workflowArgument("--window-id") != nil {
        do {
            window = try observedWindowByID(workflowInteger("--window-id"), pid: pid)
        } catch {
            guard liveArguments != nil else { workflowFailure(error) }

            // The window closed, or macOS shows it on another space. The session goes on in a window that is there.
            liveReply(["ok": false, "refusal": "window_gone", "error": error.localizedDescription,
                       "windows": liveWindows(windows, candidates)])
            return
        }
        guard let found = windows.firstIndex(where: { CFEqual($0, window.ax) }) else {
            workflowFailure("window list changed during selection; inspect again")
        }
        index = found
    } else {
        index = chosenIndex ?? workflowInteger("--window-index", defaultValue: 0)
        guard windows.indices.contains(index) else {
            workflowFailure("--window-index outside current window list")
        }
        window = workflowWindow(windows[index], pid: pid)
    }
    if liveArguments != nil {
        if liveNotifications.map({ CFEqual($0.window, window.ax) }) != true {
            // Only a caller that names the other window goes there, and never under a running frame stream.
            guard liveNotifications == nil || (workflowArgument("--window-id") != nil && !liveFramesRunning) else {
                workflowFailure("live window changed")
            }
            if let visited = liveVisited.first(where: { CFEqual($0.window, window.ax) }) {
                liveNotifications = visited
            } else {
                let notifications = LiveNotifications(pid: pid, window: window.ax, id: window.id)
                liveVisited.append(notifications)
                liveNotifications = notifications
            }
            liveUserInput?.watch(windowID: window.id)
        }
    }
    let depth = workflowInteger("--depth", defaultValue: 20)
    let scope = workflowArgument("--scope") ?? "window"
    guard ["window", "chrome", "query"].contains(scope) else { workflowFailure("--scope must be window, chrome or query") }
    if scope == "query" {
        workflowQuery = TreeQuery(text: workflowArgument("--query") ?? "", role: workflowArgument("--query-role"))
    }
    do {
        var perception: VisualPerceptionOptions?
        if workflowArgument("--perception") == "ocr" {
            var crop: VisualRect?
            if let rawCrop = workflowArgument("--perception-crop") {
                let parts = rawCrop.split(separator: ",", omittingEmptySubsequences: false)
                let numbers = parts.compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
                guard parts.count == 4, numbers.count == 4 else { throw VisualCaptureError.invalid("perception crop requires x,y,width,height in source pixels") }
                crop = VisualRect(x: Double(numbers[0]), y: Double(numbers[1]), width: Double(numbers[2]), height: Double(numbers[3]))
            }
            var width: Int?
            if let rawWidth = workflowArgument("--perception-width") {
                guard let number = Int(rawWidth), number >= 64, number <= 8192 else {
                    throw VisualCaptureError.invalid("perception width must be 64–8192 pixels")
                }
                width = number
            }
            perception = VisualPerceptionOptions(ocr: true, liveCache: liveNotifications?.ocrCache, crop: crop, width: width,
                                                 reusePath: workflowArgument("--perception-reuse"))
        }
        var snapshot = try workflowSnapshot(appName: appName, pid: pid, launch: launch, window: window, index: index,
                                            depth: depth, scope: scope, path: workflowArgument("--path"), settled: nil, captureImage: !workflowFlag("--no-image"), perception: perception)
        if liveArguments != nil { snapshot["windows"] = liveWindows(windows, candidates) }
        // The caller now knows what the user's input before this observation did.
        liveUserInput?.observed(from: started)
        liveReply(snapshot)
    } catch let unstable as SnapshotUnstable {
        liveReply(["ok": false, "error": unstable.message, "changedElements": unstable.changes])
        // A live session stays up: nothing was sent, and its caller reads again.
        if liveArguments == nil { exit(1) }
    } catch let gone as ObservedTreeError where gone.offscreen && liveArguments != nil {
        liveReply(["ok": false, "refusal": "window_gone", "error": gone.message, "windows": liveWindows(windows, candidates)])
    } catch {
        workflowFailure(error)
    }
}

/// The focused field can explicitly link to a non-key child panel, as an autocomplete list does.
/// Re-read the live link for every admission; a stale popup identity is never enough after it closes.
private func workflowLinkedPopup(_ window: ObservedWindow, focused: CFTypeRef) -> Bool {
    guard CFGetTypeID(focused) == AXUIElementGetTypeID(),
          ["AXSystemDialog", "AXFloatingWindow", "AXSystemFloatingWindow"].contains(axStringAttribute(window.ax, "AXSubrole") ?? "") else {
        return false
    }
    var pid: pid_t = 0
    guard AXUIElementGetPid(window.ax, &pid) == .success, pid > 0 else { return false }
    let deadline = Date().addingTimeInterval(min(0.5, workflowRemaining() ?? 0.5))
    func owned(_ value: CFTypeRef) -> AXUIElement? {
        guard Date() < deadline, CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let element = value as! AXUIElement
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { return nil }
        if !CFEqual(element, window.ax) {
            _ = AXUIElementSetMessagingTimeout(element, Float(max(0.05, deadline.timeIntervalSinceNow)))
        }
        return element
    }
    guard owned(focused) != nil else { return false }
    let control = axAttribute(AXUIElementCreateApplication(pid), "AXFocusedUIElement")
    return linkedPopupBelongsToFocusedWindow(popup: window.ax, focusedWindow: focused, focusedControl: control,
        windowOf: { value in
            guard let element = owned(value) else { return nil }
            for name in ["AXWindow", "AXTopLevelUIElement"] {
                guard Date() < deadline else { return nil }
                if let owner = axAttribute(element, name), let owner = owned(owner) { return owner }
            }
            return nil
        }, linkedElements: { value in
            guard let element = owned(value), Date() < deadline,
                  let linked = axAttribute(element, "AXLinkedUIElements") as? [AXUIElement] else { return [] }
            return linked.prefix(64).filter { owned($0) != nil }
        })
}

private func workflowOwnsFocusedWindow(_ window: ObservedWindow, focused: CFTypeRef) -> Bool {
    if CFEqual(window.ax, focused) || workflowLinkedPopup(window, focused: focused) { return true }
    guard CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
    let deadline = Date().addingTimeInterval(min(0.5, workflowRemaining() ?? 0.5))
    // Each element read carries its own timeout, bounded by what is left of the deadline. The
    // observed window's own reference is left alone: later actions rely on its longer timeout.
    let bound: (AXUIElement) -> Void = { element in
        _ = AXUIElementSetMessagingTimeout(element, Float(max(0.05, deadline.timeIntervalSinceNow)))
    }
    return focusedWindowBelongsToOwner(owner: window.ax, focused: focused) { owner in
        guard Date() < deadline, CFGetTypeID(owner) == AXUIElementGetTypeID() else { return [] }
        let element = owner as! AXUIElement
        if element !== window.ax { bound(element) }
        let declared = axAttribute(element, "AXSheets") as? [AXUIElement] ?? []
        guard Date() < deadline else { return [] }
        let children = axChildren(element)
        return attachedSheetCandidates(declared + children, focused: focused, deadline: deadline) { candidate in
            let child = candidate as! AXUIElement
            bound(child)
            return axStringAttribute(child, "AXRole") == "AXSheet"
        }
    }
}

private func workflowFrontWindow(_ window: ObservedWindow, pid: pid_t, element: AXUIElement? = nil) {
    // Root gate rather than one guard per call site: this function is reached from nine places on
    // the input paths, and patching the two I happened to test would have left the rest stealing
    // focus. --no-activate is only accepted for key/type/paste/select/set, so skipping the window
    // gate cannot loosen a pointer action. 🛑 Only the frontmost/key-window gate is waived; the
    // focused-element check below still runs, exactly as dispatchSnapshotAction keeps it, because
    // it is what stops a later character from landing in a field that took focus mid-type.
    if !workflowFlag("--no-activate") {
        let currentFrontmost = frontmostPid()
        let focusedWindow = axAttribute(AXUIElementCreateApplication(pid), "AXFocusedWindow")
        guard currentFrontmost == pid,
              let focused = focusedWindow,
              workflowOwnsFocusedWindow(window, focused: focused) else {
            let sheets = axChildren(window.ax).filter { axStringAttribute($0, "AXRole") == "AXSheet" }
            let matched = focusedWindow.map { focused in sheets.contains { CFEqual($0, focused) } } ?? false
            workflowFailure("wrong frontmost app/window (expected PID \(pid), frontmost PID \(currentFrontmost ?? -1)); "
                + "owner \(describeFocusHolder(window.ax)), focused \(describeFocusHolder(focusedWindow)), "
                + "attached child sheets \(sheets.count), focused sheet match \(matched); "
                + "use an explicit focus action, then run see again", category: .focusMismatch)
        }
    }
    if let element {
        guard let focused = axAttribute(AXUIElementCreateApplication(pid), "AXFocusedUIElement"),
              CFGetTypeID(focused) == AXUIElementGetTypeID(), CFEqual(focused, element) else {
            workflowFailure("snapshot element is not the focused input; focus it explicitly and refresh", category: .focusMismatch)
        }
    }
}

/// Role and label of whatever holds keyboard focus, for a refusal message.
private func describeFocusHolder(_ focused: CFTypeRef?) -> String {
    guard let focused, CFGetTypeID(focused) == AXUIElementGetTypeID() else { return "nothing readable" }
    let element = focused as! AXUIElement
    let role = axStringAttribute(element, "AXRole") ?? "an element without a role"
    let label = [axStringAttribute(element, "AXTitle"), axStringAttribute(element, "AXDescription")]
        .compactMap { $0 }.first { !$0.isEmpty }
    return label.map { "\(role) \"\(String($0.prefix(60)))\"" } ?? role
}

@discardableResult
private func workflowAXAction(_ element: AXUIElement, action: String) -> Double {
    guard axActionNames(element).contains(action) else {
        workflowFailure("element does not expose \(action); inspect actions in a fresh see result")
    }
    // AX messaging timeout is an uncertain outcome, never a synthetic success.
    let timeout = min(2, max(0.2, (workflowRemaining() ?? 3) - 0.3))
    AXUIElementSetMessagingTimeout(element, Float(timeout))
    let start = ProcessInfo.processInfo.systemUptime
    let result = AXUIElementPerformAction(element, action as CFString)
    let elapsed = (ProcessInfo.processInfo.systemUptime - start) * 1000
    if result == .cannotComplete {
        // AppKit runs a modal dialog (an open panel, an alert) inside the button's action, so the
        // press does not return until the dialog closes. Brave's "Load unpacked" held the process
        // for the caller's whole 10 s deadline this way, and the result was lost with it.
        workflowFailure("\(action) did not return within \(String(format: "%.1f", timeout)) s (AX \(result.rawValue)). "
            + "A control that opens a modal dialog holds its press until the dialog closes, so the dialog may be open now; "
            + "observe (list_windows reports sheets) before pressing again")
    }
    guard result == .success else {
        workflowFailure("\(action) failed or timed out (AX \(result.rawValue)); outcome may be uncertain, inspect before retrying")
    }
    return elapsed
}

/// Raise the window for a prepared action. Some apps (Calculator on macOS 26 answers AXRaise with
/// AX -25205) refuse the action although activation already made the window frontmost and main.
/// That state is accepted only when it is observable on the window itself; anything else stays an
/// uncertain outcome, never a synthetic success.
private func workflowRaise(_ window: ObservedWindow) {
    guard axActionNames(window.ax).contains("AXRaise") else {
        workflowFailure("element does not expose AXRaise; inspect actions in a fresh see result")
    }
    AXUIElementSetMessagingTimeout(window.ax, 3)
    let result = AXUIElementPerformAction(window.ax, "AXRaise" as CFString)
    if result == .success {
        return
    }
    let isMain = (axAttribute(window.ax, "AXMain") as? NSNumber)?.boolValue == true
    let isFocused = (axAttribute(window.ax, "AXFocused") as? NSNumber)?.boolValue == true
    guard isMain || isFocused else {
        workflowFailure("AXRaise failed or timed out (AX \(result.rawValue)) and the window is not main; outcome may be uncertain, inspect before retrying")
    }
}

private func workflowFocus(_ window: ObservedWindow, pid: pid_t, element: AXUIElement) {
        guard bringFrontmost(pid) else {
            let name = NSRunningApplication(processIdentifier: pid)?.localizedName ?? "the app"
            workflowFailure("app activation failed: macOS kept \(frontmostDescription()) in front for 3 s, also through "
                + "LaunchServices. This action needs \(name) frontmost: bring it forward yourself (click its window, "
                + "or open -a \"\(name)\"), or send keys without focus (press_key with activate:false and no prepare), "
                + "then observe again")
        }
        let focusedWindow = axAttribute(AXUIElementCreateApplication(pid), kAXFocusedWindowAttribute as String)
        if CFEqual(element, window.ax), let focusedWindow, workflowLinkedPopup(window, focused: focusedWindow) {
            workflowFrontWindow(window, pid: pid)
            return
        }
        let alreadyFocused = frontmostPid() == pid && focusedWindow.map {
            workflowOwnsFocusedWindow(window, focused: $0)
        } == true
        if !alreadyFocused {
            workflowRaise(window)
        }
        var mainSettable = DarwinBoolean(false)
        if AXUIElementIsAttributeSettable(window.ax, kAXMainAttribute as CFString, &mainSettable) == .success,
           mainSettable.boolValue {
            let mainResult = AXUIElementSetAttributeValue(window.ax, kAXMainAttribute as CFString, kCFBooleanTrue)
            guard mainResult == .success else {
                workflowFailure("selected window could not become main (AX \(mainResult.rawValue)); inspect current state")
            }
        }
        if !CFEqual(element, window.ax) {
            let result = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
            guard result == .success else {
                workflowFailure("element focus failed (\(result.rawValue)); refresh")
            }
        }
        let deadline = Date().addingTimeInterval(1)
        while Date() < deadline {
            let focused = axAttribute(AXUIElementCreateApplication(pid), "AXFocusedWindow")
            if frontmostPid() == pid,
               let focused, workflowOwnsFocusedWindow(window, focused: focused) {
                break
            }
            CFRunLoopRunInMode(.defaultMode, 0.02, false)
        }
        workflowFrontWindow(window, pid: pid, element: CFEqual(element, window.ax) ? nil : element)
}

/// `act --by-identifier`: find the one element in this app carrying that AXIdentifier.
///
/// This is the whole one-process door. It walks the app's windows itself, refuses unless exactly
/// one row carries the identifier, and mints the token from the SAME tree it is about to dispatch
/// against. There is therefore no gap for the world to move in, which is what every guard on the
/// `--snapshot` path exists to detect.
///
/// A window that cannot be observed is SKIPPED, not fatal. `observedWindow` refuses a minimized or
/// geometry-less window, and an app the user left one window collapsed in would otherwise be
/// undrivable through this door even when the target is plainly visible in another.
private func workflowIdentifierTarget(appName: String, pid: pid_t, launch: Double, identifier: String)
    -> (window: ObservedWindow, tree: ObservedTreeData, element: Int, token: SnapshotToken) {
    let depth = workflowInteger("--depth", defaultValue: 20)
    let (windows, windowsRead) = axWindowsRead(AXUIElementCreateApplication(pid))
    guard !windows.isEmpty else {
        workflowFailure(windowlessMessage(appName, windowsRead))
    }
    var considered = Array(windows.indices)
    if workflowArgument("--window-index") != nil {
        let requested = workflowInteger("--window-index")
        guard windows.indices.contains(requested) else {
            workflowFailure("--window-index outside current window list")
        }
        considered = [requested]
    }
    var observed: [(index: Int, window: ObservedWindow, tree: ObservedTreeData)] = []
    var skipped: [String] = []
    for index in considered {
        do {
            let window = try observedWindow(windows[index], pid: pid)
            observed.append((index, window, try observedTree(window.ax, depth: depth, scope: "window")))
        } catch {
            skipped.append("\(index): \(error.localizedDescription)")
        }
    }
    guard !observed.isEmpty else {
        workflowFailure("no window of \(appName) could be observed"
            + (skipped.isEmpty ? "" : "; " + skipped.joined(separator: "; ")), category: .missingTarget)
    }
    let searched = observed.map {
        IdentifierWindow(index: $0.index, title: axStringAttribute($0.window.ax, "AXTitle") ?? "", rows: $0.tree.rows)
    }
    do {
        let target = try resolveIdentifierTarget(identifier, app: appName, depth: depth, windows: searched,
                                                 skipped: skipped)
        guard let hit = observed.first(where: { $0.index == target.window }) else {
            workflowFailure("window list changed while resolving the identifier; act again", category: .scopeChanged)
        }

        return (hit.window, hit.tree, target.element,
                SnapshotToken(pid: pid, launch: launch, window: Int(hit.window.id), depth: depth,
                              digest: hit.tree.digest, created: Date().timeIntervalSince1970, scope: "window"))
    } catch {
        workflowFailure(error)
    }
}

func cmdAct(appName _: String) {
    workflowDispatchState = "not_started"
    let appName = workflowParse("act")
    // Martin's requirement, made testable: a caller must be able to tell whether driving the app
    // disturbed the user. Reported on EVERY act result, not only the ones that tried not to.
    let startingFrontmost = frontmostPid()
    // Two ways in, differing only in WHERE the observation happened. A --snapshot token was minted
    // by an earlier `see` in another process, so everything below it is there to prove the world
    // did not move in between. --by-identifier observes here and mints its own token from that
    // read, so a caller who knows what an element is called never runs `see` at all.
    let byIdentifier = workflowArgument("--by-identifier")
    let action = workflowArgument("--action")!
    // 🛑 A right-click opens a context menu, and a context menu needs neither the app in front nor the
    // real pointer. So it is always delivered to the window in the background, and --prepare skips
    // its focus step for it: a foreground right-click activated the target, which took the user's
    // focus every time an agent opened a menu (Martin, 2026-10-13).
    let secondaryClick = action == "click" && workflowArgument("--button") == "right"
    // AXShowMenu opens the same context menu a right-click does, so it gets the same front guard and
    // the same reading of frontmostChanged: the open menu holds the keyboard without activating the app.
    let contextMenuAction = secondaryClick || (action == "perform" && workflowArgument("--ax-action") == "AXShowMenu")
    let activeBefore = contextMenuAction ? activeApplicationPid() : nil
    // The user stops an agent by putting the pointer in the menu-bar corner. Checked before anything
    // that changes the UI, the activation --prepare does included; the gate checks again per event.
    if action != "get" {
        do { try inputGate.check() } catch { return workflowRefuse(error) }
    }
    workflowPermissions()
    let pid = resolveApp(appName)
    let launch = workflowLaunch(pid)
    let token: SnapshotToken
    var elementIndex: Int
    var window: ObservedWindow
    var tree: ObservedTreeData
    if let identifier = byIdentifier {
        let resolved = workflowIdentifierTarget(appName: appName, pid: pid, launch: launch, identifier: identifier)
        token = resolved.token
        elementIndex = resolved.element
        window = resolved.window
        tree = resolved.tree
    } else {
        guard let raw = workflowArgument("--snapshot"), raw.count < 65536,
              let data = Data(base64Encoded: raw),
              let decoded = try? JSONDecoder().decode(SnapshotToken.self, from: data) else {
            return workflowRefuse(SnapshotError.invalid("invalid --snapshot token; run see again"))
        }
        token = decoded
        workflowQuery = decoded.query
        workflowTruncate = decoded.truncates
        elementIndex = workflowArgument("--coords") == nil && workflowArgument("--region") == nil
            ? workflowInteger("--element") : 0
        do {
            // Validate the token before walking a tree or converting an untrusted window ID.
            _ = try token.validate(pid: pid, launch: launch, window: token.window, digest: token.digest,
                                   element: elementIndex, count: 4000, now: Date().timeIntervalSince1970)
            window = try observedWindowByID(token.window, pid: pid)
            if let liveNotifications, !CFEqual(liveNotifications.window, window.ax) {
                throw SnapshotError.refusal(.scopeChanged, "live action left its observed window")
            }
            tree = try observedWholeTree(window.ax, depth: token.depth, scope: token.effectiveScope)
        } catch {
            return workflowRefuse(error)
        }
    }
    var rawCoords = workflowArgument("--coords")
    if let region = workflowArgument("--region") {
        do {
            guard let visual = token.visual else { throw VisualCaptureError.invalid("snapshot has no visual regions") }
            let point = try visual.center(of: region)
            rawCoords = "\(point.x),\(point.y)"
        } catch { return workflowRefuse(error) }
    }
    var dispatchToken = token
    // The prepared path already re-resolved the target by identity and reissued the token against
    // the FRESH tree, which is exactly what a ticking window needs. It was reachable only through
    // --prepare, which forces a foreground element action, so a background caller had no way to
    // survive a clock: Flow's HUD refused every see→act pair with "UI changed; run see again".
    // --revalidate-scope element opens the same door without the focus requirement.
    let revalidateScope = workflowArgument("--revalidate-scope") ?? "window"
    if let key = workflowArgument("--target-key"), workflowFlag("--prepare") || revalidateScope == "element" {
        do {
            elementIndex = revalidateScope == "element"
                ? try resolvedTargetIndex(key:key,rows:tree.rows,ordinal:workflowArgument("--target-ordinal").flatMap(TargetOrdinal.init))
                : try preparedTargetIndex(key:key,rows:tree.rows,ordinal:workflowArgument("--target-ordinal").flatMap(TargetOrdinal.init))
            dispatchToken = SnapshotToken(pid:pid,launch:launch,window:Int(window.id),depth:token.depth,
                digest:tree.digest,created:token.created,scope:token.effectiveScope,query:token.query,truncate:token.truncates)
        } catch { return workflowRefuse(error) }
    }
    // A page target is checked against the page, not the whole window: browser chrome churns on its
    // own (a tab label's live memory figure). The page must be unchanged and the target keeps its
    // position in it; anything else falls through to the whole-window refusal below.
    var documentPin: DocumentScope?
    if dispatchToken.digest != tree.digest, rawCoords == nil, let observed = token.document,
       let current = try? documentScope(tree.rows),
       let remapped = remapDocumentTarget(observedIndex: elementIndex, observed: observed, current: current) {
        elementIndex = remapped
        documentPin = current
        dispatchToken = SnapshotToken(pid:pid,launch:launch,window:Int(window.id),depth:token.depth,
            digest:tree.digest,created:token.created,scope:token.effectiveScope,query:token.query,truncate:token.truncates)
    }
    do {
        _ = try dispatchToken.validate(pid: pid, launch: launch, window: Int(window.id), digest: tree.digest,
                               element: elementIndex, count: tree.elements.count, now: Date().timeIntervalSince1970)
    } catch {
        return workflowRefuse(rawCoords == nil ? elementStaleRefusal(error)
            : coordinateStaleRefusal(error, windowStableKey: tree.rows.first?["stableKey"] as? String))
    }
    let element = tree.elements[elementIndex]
    func targetPoint(in bounds: CGRect) throws -> CGPoint? {
        try rawCoords.map {
            try snapshotCoordinatePoint($0, frame: workflowArgument("--frame") ?? "screen", window: bounds)
        }
    }
    ActionCursor.describe(element)
    if action != "get", !(action == "focus" && elementIndex == 0) {
        do { try validateModalTarget(rows: tree.rows, target: elementIndex, point: targetPoint(in: window.bounds)) }
        catch { return workflowRefuse(error) }
    }
    var prepared = false
    if workflowFlag("--prepare") {
        guard (axAttribute(element,"AXEnabled") as? NSNumber)?.boolValue != false else {
            workflowFailure("selected target is disabled")
        }
        // Preparation raises the window and moves keyboard focus, also inside an app that is already in front. A
        // prepared right-click does neither: it skips focus and raise and clicks in the background.
        if !secondaryClick {
            gatedOrExit { try checkForegroundAllowed() }
        }
        let before = tree.rows[elementIndex]
        if !secondaryClick {
            workflowFocus(window, pid:pid, element:window.ax)
        }
        if axActionNames(element).contains("AXScrollToVisible") || tree.rows[elementIndex]["visible"] as? Bool != true {
            guard tryScrollIntoView(element,app:AXUIElementCreateApplication(pid)) else {
                workflowFailure("selected element could not scroll into view")
            }
        }
        if preparationFocusesElement(action: action), !CFEqual(element,window.ax) {
            let focused = AXUIElementSetAttributeValue(element,kAXFocusedAttribute as CFString,kCFBooleanTrue)
            guard focused == .success else { workflowFailure("selected input could not be focused during preparation") }
        }
        let refreshedWindow = workflowWindowByID(token.window,pid:pid)
        guard (try? observedLaunch(pid)) == launch else { workflowFailure("app instance changed during preparation") }
        let refreshed = workflowTree(refreshedWindow.ax,depth:token.depth,scope:token.effectiveScope)
        guard let nextIndex = refreshed.elements.firstIndex(where: { CFEqual($0,element) }) else {
            workflowFailure("selected element disappeared during preparation")
        }
        do {
            try validatePreparedTarget(before:before,after:refreshed.rows[nextIndex],sameElement:true)
        } catch { workflowFailure(error) }
        window = refreshedWindow
        tree = refreshed
        elementIndex = nextIndex
        do { try validateModalTarget(rows: tree.rows, target: elementIndex, point: targetPoint(in: window.bounds)) }
        catch { workflowFailure(error) }
        dispatchToken = SnapshotToken(pid:pid,launch:launch,window:Int(window.id),depth:token.depth,
            digest:tree.digest,created:token.created,scope:token.effectiveScope,query:token.query,truncate:token.truncates)
        if !secondaryClick {
            workflowFrontWindow(window,pid:pid)
        }
        prepared = true
    }
    if token.effectiveScope == "chrome", action != "get",
       axStringAttribute(element, "AXRole") == "AXWebArea" || (action == "key" && CFEqual(element, window.ax)) {
        workflowFailure(action == "key"
            ? "a key without an element targets the whole window, which a chrome-scope observation cannot address "
              + "(the page is left out). Pass element_ref of a chrome input, such as the AXTextField \"Address and search "
              + "bar\", or observe with scope \"window\" and act on a page element"
            : "this element is the browser page, which a chrome-scope observation leaves out; observe with scope \"window\" "
              + "to act inside the page")
    }
    // dispatchSnapshotAction owns the enabled-state boundary: "get" is the only .read
    // operation, and it applies the same unknown-as-enabled rule to every other one.
    let operation: SnapshotDispatchOperation
    switch action {
    case "get": operation = .read
    case "focus": operation = .focus
    case "click", "move", "drag", "scroll": operation = .pointer(background: workflowFlag("--background") || secondaryClick)
    case "type", "key", "paste": operation = .input
    default: operation = .mutation
    }
    // 🛑 Pressing a menu button TOGGLES it. A second press closes the menu the first one opened,
    // and reports exactly the same success, so a caller retrying after a refresh that came back
    // empty gets the opposite of what it asked for and cannot tell. Refuse, and name the way out.
    let axActionRequested = action == "perform" ? (workflowArgument("--ax-action") ?? "") : "AXPress"
    let opensMenu = ["press", "perform"].contains(action)
        && pressOpensMenu(role: axStringAttribute(element, "AXRole"), axAction: axActionRequested)
    if opensMenu, openMenuIndex(owner: elementIndex, rows: tree.rows) != nil {
        workflowFailure("the menu this control opens is already open; pick an item with"
            + " --action perform --ax-action AXPick on the item, or close it with"
            + " --action perform --ax-action AXCancel on this same control", category: .refused)
    }
    let app = AXUIElementCreateApplication(pid)
    let focusedWindow = axAttribute(app, "AXFocusedWindow")
    let focusedInput = axAttribute(app, "AXFocusedUIElement")
    // Preparation can restore a different focused field in the selected window. Classify the
    // recipient only now, before the dispatch can present feedback or send input.
    if ["key", "type", "paste"].contains(action) {
        let recipient = focusedInput
            .flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
        ActionCursor.describeRecipient(sentToWindow: CFEqual(element, window.ax), focused: recipient)
    }
    ActionCursor.describeInput(action: action, text: workflowArgument(
        action == "set" ? "--value" : action == "key" ? "--keys" : "--text"))
    let windowFocused = frontmostPid() == pid
        && focusedWindow.map { workflowOwnsFocusedWindow(window, focused: $0) } == true
    let inputFocused = (action == "key" && CFEqual(element, window.ax))
        || focusedInput.map { CFGetTypeID($0) == AXUIElementGetTypeID() && CFEqual($0, element) } == true
    // A panel that can never be key cannot satisfy a frontmost precondition, so asking it to is a
    // wall rather than a guard. The CG layer is read from the live window list; AppKit also gives
    // such windows a floating/dialog subrole, and either signal is enough.
    let windowLayer = (CGWindowListCopyWindowInfo(.optionIncludingWindow, window.id) as? [[CFString: Any]])?
        .first(where: { ($0[kCGWindowNumber] as? CGWindowID) == window.id })?[kCGWindowLayer] as? Int
    let nonActivatingPanel = windowCannotBecomeKey(layer: windowLayer,
                                                   subrole: axStringAttribute(window.ax, "AXSubrole"))
    if nonActivatingPanel {
        ActionCursor.suppressedForNonActivatingPanel = true
    }
    let context = SnapshotDispatchContext(token: dispatchToken, observedPID: pid, observedProcessLaunch: launch,
        observedWindowID: Int(window.id), observedTreeDigest: tree.digest, observedElementIndex: elementIndex,
        observedElementCount: tree.elements.count, observedAt: Date().timeIntervalSince1970,
        targetEnabled: (axAttribute(element, "AXEnabled") as? Bool) != false,
        windowFocused: windowFocused, inputFocused: inputFocused,
        allowUnfocusedInput: workflowFlag("--no-activate") || nonActivatingPanel,
        windowCanBecomeKey: !nonActivatingPanel, operation: operation,
        focusHolder: inputFocused ? nil : describeFocusHolder(focusedInput))
    func validateAfterFeedback() throws {
        let freshWindow = try observedWindowByID(token.window, pid: pid)
        let fresh = try observedWholeTree(freshWindow.ax, depth: token.depth, scope: token.effectiveScope)
        // 🛑 The else branch below compares the WHOLE fresh tree digest, so a window with a running
        // clock fails here even after the target was pinned by identity: the second read is a
        // second later. Any caller that pinned an identity gets re-resolved against the fresh tree
        // instead. Element scope pins the stable identity, because targetKey folds in sibling text
        // and a clock beside a button is a sibling.
        let identityField = prepared ? "targetKey" : "stableKey"
        // --by-identifier pinned the row by the one attribute an app author sets for a machine, so
        // re-resolve by that same stable identity. Falling back to the whole-tree digest would
        // refuse every act on a window with a clock in it, which is exactly the bug this door is
        // meant to remove rather than reintroduce.
        let identityPinned = prepared || byIdentifier != nil
            || (revalidateScope == "element" && workflowArgument("--target-key") != nil)
        if identityPinned, let key = tree.rows[elementIndex][identityField] as? String {
            let currentIndex = try preparedTargetIndex(key: key, rows: fresh.rows, field: identityField,
                ordinal: TargetOrdinal.of(elementIndex, rows: tree.rows, field: identityField))

            if prepared {
                try validatePreparedTarget(before: tree.rows[elementIndex], after: fresh.rows[currentIndex],
                    sameElement: CFEqual(element, fresh.elements[currentIndex]))
            }

            try validateModalTarget(rows: fresh.rows, target: currentIndex, point: targetPoint(in: freshWindow.bounds))
            _ = try dispatchToken.validate(pid: pid, launch: observedLaunch(pid), window: Int(freshWindow.id),
                digest: dispatchToken.digest, element: currentIndex, count: fresh.elements.count,
                now: Date().timeIntervalSince1970)
        } else if let documentPin {
            guard let current = try documentScope(fresh.rows),
                  let currentIndex = remapDocumentTarget(observedIndex: elementIndex, observed: documentPin, current: current) else {
                throw SnapshotError.refusal(.staleObservation, "the page changed; run see again")
            }
            try validateModalTarget(rows: fresh.rows, target: currentIndex, point: targetPoint(in: freshWindow.bounds))
            _ = try dispatchToken.validate(pid: pid, launch: observedLaunch(pid), window: Int(freshWindow.id),
                digest: dispatchToken.digest, element: currentIndex, count: fresh.elements.count,
                now: Date().timeIntervalSince1970)
        } else {
            do {
                _ = try dispatchToken.validate(pid: pid, launch: observedLaunch(pid), window: Int(freshWindow.id),
                    digest: fresh.digest, element: elementIndex, count: fresh.elements.count,
                    now: Date().timeIntervalSince1970)
            } catch where rawCoords != nil {
                throw coordinateStaleRefusal(error, windowStableKey: fresh.rows.first?["stableKey"] as? String)
            }
        }
        if operation == .input {
            if action == "key", CFEqual(element, window.ax) {
                workflowFrontWindow(freshWindow, pid: pid)
            }
            else { workflowFrontWindow(freshWindow, pid: pid, element: element) }
        }
    }
    var takeoverExtras: [String: Any] = [:]
    do {
    try dispatchSnapshotAction(context: context) {
    workflowDispatchState = "not_started"
    // Coordinate clicks already compare pixels immediately before mouse-down.
    // The model can also base an AX action on non-AX evidence in this window.
    if let visual = token.visual, liveNotifications?.checkedImage == visual.id, rawCoords == nil {
        guard let image = windowImage(window.id) else {
            throw VisualCaptureError.invalid("Window image unavailable before visual action")
        }
        try visual.validate(pid: pid, launch: launch, windowID: Int(window.id), bounds: VisualRect(window.bounds),
                            pixelHash: visual.comparableHash(of: image, seen: seenWindows), width: image.width, height: image.height,
                            now: Date().timeIntervalSince1970)
    }
    if !["get", "click", "move", "drag", "scroll"].contains(action) {
        let frame = tree.frames[elementIndex]
        let center = CGPoint(x: frame.midX, y: frame.midY)
        if frame.width > 0, frame.height > 0, window.bounds.contains(center) {
            if action == "perform", axActionRequested == "AXShowMenu" {
                ActionCursor.emit("showmenu", point: center, background: frontmostPid() != pid, button: "right")
            } else {
                ActionCursor.emit(action, point: center, background: frontmostPid() != pid)
            }
            // Presentation can span a cold helper launch or glide, and a missed or late AX
            // notification proves nothing. Revalidate immediately before dispatch.
            try validateAfterFeedback()
        } else {
            ActionCursor.emit(action, point: nil, background: frontmostPid() != pid)
        }
    }
    var actionExtras: [String: Any] = prepared ? ["prepared":true] : [:]
    var actionOK = true
    // Set when a right-click's AXShowMenu was seen opening a menu, so --refresh waits for that menu.
    var contextMenuSeen = false
    // An action that posts no event has no gate of its own, and the checks above took time.
    if liveArguments != nil, action != "get" { try inputGate.check() }
    workflowDispatchState = "uncertain"
    // A menu-opening action must PROVE it opened a menu. Merging `menuOpened: false` into the
    // extras of an otherwise successful payload reported the failure as metadata, so a caller that
    // checks `ok` went on to pick an item from a menu that was never there. The action was still
    // dispatched, so the state stays "dispatched" and the error says to inspect, not to repeat.
    func requireOpenedMenu(_ axAction: String) {
        let menu = workflowAwaitOpenedMenu(window: window, pid: pid, owner: elementIndex, element: element,
                                           axAction: axAction, depth: token.depth, scope: token.effectiveScope)
        actionExtras.merge(menu) { _, new in new }

        if menu["menuOpened"] as? Bool != true {
            actionOK = false
            actionExtras["error"] = "\(axAction) was dispatched but no menu was seen opening; the outcome is uncertain, inspect before retrying"
        }
    }
    switch action {
    case "get":
        jsonOutput(["ok": true, "element": tree.rows[elementIndex].filter { $0.key != "identity" }, "windowId": window.id,
                    "elementWindowId": nativeAXWindowID(element) ?? window.id])
        return
    case "press":
        let elapsed = workflowAXAction(element, action: "AXPress")
        if liveArguments != nil { actionExtras["dispatchMs"] = elapsed }
        if opensMenu {
            requireOpenedMenu("AXPress")
        }
    case "perform":
        guard let name = workflowArgument("--ax-action") else {
            workflowFailure("perform requires --ax-action from the observed actions list")
        }
        // Only the open AXMenu exposes AXCancel, and an in-window menu has no AXIdentifier of its
        // own, so a caller that opened it by identifier could not close it the same way. Delegate
        // from the control the caller already named: opening and closing stay symmetrical.
        if name == "AXCancel", !axActionNames(element).contains("AXCancel"),
           pressOpensMenu(role: axStringAttribute(element, "AXRole"), axAction: "AXPress") {
            // A close is a request for a state, not for an event. An in-window menu dismisses
            // itself on a click elsewhere or after a while, so a caller tidying up after a read
            // would otherwise fail for having been beaten to it, and could not tell that apart
            // from having named the wrong control.
            guard let menu = openMenuIndex(owner: elementIndex, rows: tree.rows) else {
                actionExtras["menuAlreadyClosed"] = true
                break
            }

            workflowAXAction(tree.elements[menu], action: "AXCancel")
            actionExtras["cancelledMenuElement"] = menu
            break
        }
        if name == "AXShowMenu" {
            guard axActionNames(element).contains(name) else {
                workflowFailure("element does not expose AXShowMenu; inspect actions in a fresh see result")
            }
            let baseline = workflowMenuBaseline(pid: pid, rows: tree.rows)
            try inputGate.check()
            let outcome = workflowShowMenu(element, window: window, pid: pid, token: token, baseline: baseline)
            if case .failed(let code) = outcome {
                // Thrown, never workflowFailure: that exits at once, and the outer catch is what puts the
                // user's front app back if the target activated itself while answering (review of #530).
                throw WindowEventError.unavailable("AXShowMenu failed (AX \(code)); no menu opened, inspect before retrying")
            }
            contextMenuSeen = outcome == .opened
            actionExtras["menuOpened"] = contextMenuSeen
            actionExtras["delivery"] = "AXShowMenu"
            if contextMenuSeen {
                // SwiftUI may answer with an enclosing view's menu (ContextMenuDelivery.showMenu), so say which.
                actionExtras["menuItems"] = workflowOpenMenuItems(pid)
            }
            if !contextMenuSeen {
                actionOK = false
                actionExtras["error"] = "AXShowMenu was dispatched but no menu was seen opening; the outcome is uncertain, inspect before retrying"
            }
            break
        }
        let elapsed = workflowAXAction(element, action: name)
        if liveArguments != nil { actionExtras["dispatchMs"] = elapsed }
        if opensMenu {
            requireOpenedMenu(name)
        }
    case "set":
        guard let value = workflowArgument("--value") else {
            workflowFailure("set requires --value")
        }
        if axStringAttribute(element, "AXRole") == "AXPopUpButton" {
            if workflowFlag("--no-activate") {
                workflowDispatchState = "not_started"
                workflowFailure("native dropdown selection opens a menu and cannot run with --no-activate; no option was changed")
            }
            try workflowSelectOption(element, value: value)
            break
        }
        var settable = DarwinBoolean(false)
        guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success,
              settable.boolValue else {
            workflowFailure("AXValue is not settable; no typing fallback is performed")
        }
        let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString)
        guard result == .success else {
            workflowFailure("AXValue write failed (\(result.rawValue)); inspect before retrying")
        }
        guard valueReadBackAfterWrite(written: value, read: { axStringAttribute(element, "AXValue") }) else {
            workflowFailure("AXValue read-back differs; inspect actual state before retrying")
        }
        if let rewritten = valueRewrittenAfterWrite(written: value, read: { axStringAttribute(element, "AXValue") }) {
            workflowFailure("the app rewrote the value right after the write: wrote \"\(value)\", now \"\(rewritten)\" "
                + "(an address bar's autocomplete can do this); inspect it before submitting")
        }
    case "select":
        guard let value = axStringAttribute(element, "AXValue") else {
            workflowFailure("select requires readable text in AXValue")
        }
        do {
            let range = try snapshotSelection(in: value, text: workflowArgument("--text"), range: workflowArgument("--range"),
                                               prefix: workflowArgument("--prefix"), suffix: workflowArgument("--suffix"),
                                               mode: workflowArgument("--selection") ?? "text")
            var settable = DarwinBoolean(false)
            guard AXUIElementIsAttributeSettable(element, kAXSelectedTextRangeAttribute as CFString, &settable) == .success,
                  settable.boolValue else {
                workflowFailure("selected text range is not settable; no keyboard fallback")
            }
            var axRange = CFRange(location: range.location, length: range.length)
            guard let encoded = AXValueCreate(.cfRange, &axRange),
                  AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, encoded) == .success,
                  let read = axAttribute(element, "AXSelectedTextRange"), CFGetTypeID(read) == AXValueGetTypeID() else {
                workflowFailure("text selection failed; inspect before retrying")
            }
            var actual = CFRange(location: 0, length: 0)
            guard AXValueGetValue(read as! AXValue, .cfRange, &actual),
                  actual.location == range.location, actual.length == range.length else {
                workflowFailure("selection read-back differs; inspect actual state")
            }
        } catch {
            workflowFailure(error)
        }
    case "focus":
        workflowFocus(window, pid:pid, element:element)
    case "scroll", "click", "move", "drag", "hover":
        let background = workflowFlag("--background") || secondaryClick
        let frame = tree.frames[elementIndex]
        // 🛑 The default stays `screen`, NOT `window` as the spec asked. Flipping it would silently
        // reinterpret every coordinate an existing caller already passes: a global point read as
        // window-relative usually still lands INSIDE the window, so there is no refusal and no
        // error — just a click in the wrong place. A caller who wants a point that survives the
        // window moving opts in with --frame window, and that is the one this documents.
        let coordinateFrame = workflowArgument("--frame") ?? "screen"
        func parsePoint(_ raw: String, requireInside: Bool = true) throws -> CGPoint {
            let point = try snapshotCoordinatePoint(raw, frame: coordinateFrame, window: window.bounds)
            guard !requireInside || window.bounds.contains(point) else {
                throw WindowEventError.unavailable(describeOutsideWindow(point: point, window: window))
            }

            return point
        }
        var visualAdmitted = false
        func admitVisualAction() throws {
            guard rawCoords != nil || action == "drag", !visualAdmitted else { return }
            workflowDispatchState = "not_started"
            guard let visual = token.visual else {
                throw VisualCaptureError.invalid("coordinate actions require a fresh screenshot-backed observation")
            }
            guard try !visualCaptureWasUsed(visual) else { throw VisualCaptureError.invalid("visual capture already used; observe again") }
            guard let currentImage = windowImage(window.id) else {
                throw VisualCaptureError.invalid("coordinate actions require a fresh screenshot-backed observation")
            }
            let liveWindow = try observedWindow(window.ax, pid: pid)
            try admitVisualCapture(capture: visual, pid: pid, launch: try observedLaunch(pid), windowID: Int(liveWindow.id),
                bounds: VisualRect(liveWindow.bounds), pixelHash: try visual.comparableHash(of: currentImage, seen: seenWindows),
                width: currentImage.width, height: currentImage.height, now: Date().timeIntervalSince1970,
                requirePixelMatch: revalidateScope != "element",
                consume: { try consumeVisualCapture(visual) })
            visualAdmitted = true
            workflowDispatchState = "uncertain"
        }
        func verifyPoint(_ point: CGPoint, pin: SnapshotVerifyTarget) throws -> AXUIElement {
            // Pin whatever the CALLER named. The parameter existed but was ignored: the
            // guard asserted the captured `element` frame every time, so a drag — which
            // names the window for every step after mouse-down precisely because the
            // dragged element is meant to move — aborted the moment its target moved,
            // posted the release and reported a half-completed drag.
            //
            // `--coords` made it worse: it forces elementIndex 0, which IS the window, so
            // the window frame was asserted twice, once tolerantly against the CG bounds
            // and once exactly against the AX frame.
            //
            // The pin arrives as the enum the caller already computed, rather than as an
            // element this function has to compare back into the same choice.
            let target = pin == .window ? window.ax : element
            let expectedTargetFrame = WindowEventFactory.expectedVerifyFrame(
                target: pin, windowBounds: window.bounds, elementFrame: frame)
            /// Geometry and focus as they are RIGHT NOW. The retry loop below sleeps, and this
            /// is what says the window has not moved and focus has not wandered in the meantime.
            func assertUnmoved() throws {
                let listed = CGWindowListCopyWindowInfo(.optionIncludingWindow, window.id) as? [[CFString: Any]] ?? []
                guard listed.contains(where: { info in
                    guard (info[kCGWindowNumber] as? CGWindowID) == window.id,
                          (info[kCGWindowOwnerPID] as? Int32) == pid,
                          (info[kCGWindowIsOnscreen] as? Bool) == true,
                          let raw = info[kCGWindowBounds] as? NSDictionary,
                          let current = CGRect(dictionaryRepresentation: raw) else { return false }
                    return workflowSameFrame(current, window.bounds)
                }), axFrame(window.ax) == window.bounds, axFrame(target) == expectedTargetFrame else {
                    throw WindowEventError.unavailable("window or element geometry changed; inspect before retrying")
                }
                // The frontmost guard exists so a CLICK or a KEY lands in the window the caller
                // named. A hover sends neither: it moves the pointer, and the pointer's position
                // alone decides which window receives the mouse-moved. Requiring the key window
                // here would make hover steal focus to do its job, which is the opposite of what
                // it is for.
                if !background && action != "hover" && !nonActivatingPanel {
                    guard frontmostPid() == pid,
                          let focused = axAttribute(AXUIElementCreateApplication(pid), "AXFocusedWindow"),
                          workflowOwnsFocusedWindow(window, focused: focused) else {
                        throw WindowEventError.unavailable("wrong frontmost app/window; focus explicitly and refresh")
                    }
                }
            }
            let root = background ? AXUIElementCreateApplication(pid) : AXUIElementCreateSystemWide()
            // Chromium answers a hit test coarsely the first time (a container group) and
            // refines it once the renderer has resolved the point, so inside web content the
            // first answer disagrees with the target and a later one agrees. Ask up to five
            // times, 50 ms apart, before calling the target occluded. Native apps answer the
            // same way every time and pay nothing here.
            //
            // The checks run at the START OF EVERY attempt, not once before the loop: the four
            // sleeps span 200 ms, and a window that moves or loses focus inside that window
            // would otherwise have a later hit accepted against geometry nobody re-read, which
            // is a synthetic click dispatched at a stale coordinate.
            var lastHit: AXUIElement?
            for attempt in 0..<5 {
                if attempt > 0 {
                    Thread.sleep(forTimeInterval: 0.05)
                }
                try assertUnmoved()
                var hit: AXUIElement?
                guard AXUIElementCopyElementAtPosition(root, Float(point.x), Float(point.y), &hit) == .success, let hit else {
                    throw WindowEventError.unavailable("cannot verify event hit target")
                }
                lastHit = hit
                var ancestor: AXUIElement? = hit
                var enabledStates: [Bool?] = []
                for _ in 0..<50 {
                    guard let current = ancestor else { break }
                    enabledStates.append((axAttribute(current, "AXEnabled") as? NSNumber)?.boolValue)
                    if token.effectiveScope == "chrome", axStringAttribute(current, "AXRole") == "AXWebArea" {
                        throw WindowEventError.unavailable("web-content coordinates require window scope; no event dispatched")
                    }
                    if CFEqual(current, target) {
                        // Only a point pinned to the ELEMENT must land on an enabled control. A drag's
                        // later points are pinned to the window: passing over a disabled button on the
                        // way is not a click on it, and refusing there broke every drag across one.
                        if pin == .element {
                            try validatePointerHitEnabled(enabledStates)
                        }
                        return hit
                    }
                    guard let parent = axAttribute(current, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
                    ancestor = (parent as! AXUIElement)
                }
                // A coarse answer: SwiftUI hit-tests some regions (a title-bar accessory, a hosting
                // container) to the CONTAINER rather than the control, although a real click reaches
                // the control (seen 2026-09-24 on the GenesisTools hub's pane toggles: the hit was an
                // AXGroup directly under the window). Accept it only when the hit is an ancestor of the
                // target, below the window, and the point lies inside the target's own frame: nothing
                // more specific claimed the point, so no sibling covers it.
                if pin == .element, !CFEqual(hit, window.ax), axFrame(target).contains(point) {
                    var up: AXUIElement? = target
                    var targetStates: [Bool?] = []
                    for _ in 0..<50 {
                        // Only an ancestor BELOW the selected window: a hit on the window or the
                        // application above it does not show that this window owns the point.
                        guard let current = up, !CFEqual(current, window.ax) else { break }
                        targetStates.append((axAttribute(current, "AXEnabled") as? NSNumber)?.boolValue)
                        if CFEqual(current, hit) {
                            try validatePointerHitEnabled(targetStates)
                            return target
                        }
                        guard let parent = axAttribute(current, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
                        up = (parent as! AXUIElement)
                    }
                }
            }
            // Name what is really at the point, so the caller can choose between raising the target
            // window and clicking elsewhere (handoff h_00ddcbx1 t26).
            throw WindowEventError.unavailable(occlusionRefusal(
                point: point, targetPid: pid, targetWindowId: Int(window.id),
                owner: windowOwningPoint(point, in: listedOnScreenWindows()), hit: describeHit(lastHit)))
        }
        func pageViewport(_ point: CGPoint, pin: SnapshotVerifyTarget) throws -> (element: AXUIElement, observed: ScrollViewportAncestor) {
            let hit = try verifyPoint(point, pin: pin)
            var elements: [AXUIElement] = []
            var ancestors: [ScrollViewportAncestor] = []
            var current: AXUIElement? = hit
            for _ in 0..<50 {
                guard let candidate = current else {
                    break
                }
                let reference = elements.count
                elements.append(candidate)
                ancestors.append(ScrollViewportAncestor(
                    identity: reference,
                    role: axStringAttribute(candidate, "AXRole") ?? "",
                    frame: axFrame(candidate)
                ))
                if CFEqual(candidate, window.ax) {
                    let viewport = try resolveScrollViewport(
                        ancestors: ancestors,
                        selectedWindowIdentity: reference,
                        selectedWindowFrame: window.bounds,
                        point: point
                    )
                    return (elements[viewport.identity], viewport)
                }
                guard let parent = axAttribute(candidate, "AXParent"), CFGetTypeID(parent) == AXUIElementGetTypeID() else {
                    break
                }
                current = (parent as! AXUIElement)
            }
            throw ScrollViewportError.unavailable
        }
        do {
            let row = tree.rows[elementIndex]
            let visiblePart = (row["visibleX"] as? Int).flatMap { x in (row["visibleY"] as? Int).map { CGPoint(x: x, y: $0) } }
            guard rawCoords != nil || row["visible"] as? Bool == true || visiblePart != nil else {
                throw WindowEventError.unavailable("element is outside its window/scroll clip")
            }
            let point = try rawCoords.map { try parsePoint($0) } ?? visiblePart ?? CGPoint(x: frame.midX, y: frame.midY)
            // A caller that passed a window-relative point cannot otherwise tell WHERE it landed,
            // and that is the number to compare against a screenshot or a later observation.
            if let raw = rawCoords {
                actionExtras["coordinateFrame"] = coordinateFrame
                actionExtras["requestedPoint"] = raw
                actionExtras["resolvedPoint"] = ["x": snapshotPx(point.x), "y": snapshotPx(point.y)]
            }

            _ = try verifyPoint(point, pin: .element)
            let factory = try WindowEventFactory(windowID: Int(window.id), bounds: window.bounds)
            if action == "hover" {
                // 🛑 `move` posts a window-addressed mouseMoved to the pid. That never moves the
                // hardware pointer, so a SwiftUI .onHover tracking area never fires and a toolbar
                // revealed by hover stays invisible: measured on Flow 2026-09-21, the tree was
                // byte-identical before and after a dispatched move. Hover therefore warps the real
                // cursor, holds it, READS THE TREE WHILE IT IS STILL THERE, and puts the pointer
                // back. Observing after the restore would always miss the thing hover revealed.
                let dwellMs = workflowArgument("--dwell") == nil ? 400 : workflowInteger("--dwell")
                guard (1...10000).contains(dwellMs) else {
                    throw WindowEventError.unavailable("--dwell must be 1–10000 milliseconds")
                }
                let origin = CGEvent(source: nil)?.location
                let before = Set(tree.rows.compactMap { $0["AXTitle"] as? String }).union(
                    tree.rows.compactMap { $0["AXDescription"] as? String })
                ActionCursor.emit("move", point: point, background: false, target: rawCoords == nil ? "ax" : "pixel")
                // Checked before the warp: once it runs, the pointer is ours and no longer says
                // where the user put it. A hover takes the user's pointer, so it waits for them too.
                try checkForegroundAllowed()
                liveUserInput?.willPostForeground()
                try inputGate.post { _ = CGWarpMouseCursorPosition(point) }
                if let moved = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved,
                                       mouseCursorPosition: point, mouseButton: .left) {
                    try inputGate.post { moved.markSynthetic().post(tap: .cghidEventTap) }
                }
                try inputGate.sleepWatching(Double(dwellMs) / 1000.0)
                let during = workflowAfterState(appName: appName, pid: pid, launch: launch, window: window, token: token)
                // --hold leaves the pointer on the target. A control revealed by hover exists only
                // while the pointer is over it, so restoring here would delete the thing the next
                // act wants to press. The caller owns putting it back, with `control restore`.
                // A user who took over during the dwell keeps the pointer where they put it.
                let hold = workflowFlag("--hold")
                if let origin, !hold {
                    try inputGate.post { _ = CGWarpMouseCursorPosition(origin) }
                }
                let rows = (during["elements"] as? [[String: Any]]) ?? []
                let after = Set(rows.compactMap { $0["AXTitle"] as? String }).union(
                    rows.compactMap { $0["AXDescription"] as? String })
                actionExtras["dwellMs"] = dwellMs
                actionExtras["during"] = during
                // What the hover REVEALED. Without this a caller has to diff two trees itself to
                // learn whether the hover did anything at all.
                actionExtras["revealed"] = after.subtracting(before).sorted()
                actionExtras["pointerRestored"] = origin != nil && !hold
                actionExtras["pointerHeld"] = hold
                workflowDispatchState = "dispatched"
            } else if action == "move" {
                let event = try factory.mouse(type: .mouseMoved, point: point, clickCount: 0)
                try dispatchAfterPresentation(present: {
                    ActionCursor.emit("move", point: point, background: background, target: rawCoords == nil ? "ax" : "pixel")
                }, validate: {
                    try validateAfterFeedback()
                    _ = try verifyPoint(point, pin: .element)
                    try admitVisualAction()
                }, dispatch: { try inputGate.post { event.markSynthetic().postToPid(pid) } })
                Thread.sleep(forTimeInterval: 0.05)
            } else if action == "scroll" {
                guard let direction = workflowArgument("--direction"), ["up", "down", "left", "right"].contains(direction) else {
                    throw WindowEventError.unavailable("scroll requires --direction up, down, left or right")
                }
                let pixels: Int
                let pageViewportObservation: (element: AXUIElement, observed: ScrollViewportAncestor)?
                if workflowArgument("--pixels") != nil {
                    guard workflowArgument("--pages") == nil else {
                        throw WindowEventError.unavailable("choose --pixels or --pages, not both")
                    }
                    pixels = workflowInteger("--pixels")
                    guard (1...100000).contains(pixels) else {
                        throw WindowEventError.unavailable("--pixels must be 1–100000")
                    }
                    pageViewportObservation = nil
                } else {
                    let pages = workflowInteger("--pages", defaultValue: 1)
                    guard (1...20).contains(pages) else {
                        throw WindowEventError.unavailable("--pages must be 1–20")
                    }
                    let viewport = try pageViewport(point, pin: .element)
                    let axis: PageScrollAxis = ["left", "right"].contains(direction) ? .horizontal : .vertical
                    pixels = try pageScrollDistance(viewport: viewport.observed, axis: axis, pages: pages)
                    pageViewportObservation = viewport
                }
                // Animated like a trackpad swipe, as `control scroll` is (ScrollMotion): one event jumped the page by the
                // whole distance. `--time 0` keeps that single event.
                let seconds: Double?
                do {
                    seconds = try ScrollMotion.seconds(asked: workflowArgument("--time").map { Double($0) ?? .nan }, pixels: pixels)
                } catch {
                    throw WindowEventError.unavailable("\(error)")
                }
                let count = ScrollMotion.eventCount(seconds: seconds)
                let interval = ScrollMotion.interval(seconds: seconds, count: count)
                let towardStart = direction == "up" || direction == "left"
                let deltas = ScrollMotion.deltas(total: towardStart ? pixels : -pixels, count: count, ease: .flick)
                let events = try deltas.enumerated().map { index, delta -> CGEvent in
                    let horizontal = direction == "left" || direction == "right"
                    let event = try factory.scroll(point: point, deltaX: horizontal ? delta : 0, deltaY: horizontal ? 0 : delta)
                    if deltas.count > 1 {
                        event.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                        event.setIntegerValueField(.scrollWheelEventScrollPhase, value: ScrollMotion.phase(index: index, count: deltas.count))
                    }
                    return event
                }
                try dispatchAfterPresentation(present: {
                    ActionCursor.emit("scroll", point: point, background: background, target: rawCoords == nil ? "ax" : "pixel")
                }, validate: {
                try validateAfterFeedback()
                if let viewport = pageViewportObservation {
                    let refreshed = try pageViewport(point, pin: .element)
                    guard CFEqual(refreshed.element, viewport.element) else {
                        throw ScrollViewportError.changed
                    }
                    try validateScrollViewportUnchanged(expected: viewport.observed, current: refreshed.observed)
                }
                _ = try verifyPoint(point, pin: .element)
                try admitVisualAction()
                }, dispatch: {
                    let cancellation = try factory.scroll(point: point, deltaX: 0, deltaY: 0)
                    cancellation.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
                    cancellation.setIntegerValueField(.scrollWheelEventScrollPhase, value: ScrollMotion.cancelledPhase)
                    // A gesture that began is held like a button: the gate cancels it when the user takes over.
                    var gesture: SyntheticInputGate.Held?
                    func send(_ index: Int) { events[index].markSynthetic().postToPid(pid) }
                    try ScrollMotion.dispatch(count: events.count, interval: interval, remaining: workflowRemaining,
                                              sleep: { Thread.sleep(forTimeInterval: $0) }, cancel: {
                        if let gesture { inputGate.release(gesture) }
                    }) { index in
                        if index == 0, events.count > 1 {
                            gesture = try inputGate.press({ send(0) }, release: { cancellation.markSynthetic().postToPid(pid) })
                        } else if index == events.count - 1, let gesture {
                            try inputGate.check()
                            inputGate.release(gesture) { send(index) }
                        } else {
                            try inputGate.post { send(index) }
                        }
                    }
                })
                Thread.sleep(forTimeInterval: 0.1)
            } else if action == "drag" {
                guard let destination = workflowArgument("--to") else {
                    throw WindowEventError.unavailable("drag requires --to x,y in the snapshot window, or anywhere with --allow-outside")
                }
                // --allow-outside: the destination and the path may leave the window, and the window may move with
                // the drag (a panel dragged by its body). The start keeps every check below; each later step checks
                // that the user has not taken the pointer and that the window is still this window, on screen.
                let allowOutside = workflowFlag("--allow-outside")
                try WorkflowArguments.validateDragScope(scope: token.effectiveScope, allowOutside: allowOutside)
                let end = try parsePoint(destination, requireInside: !allowOutside)
                if !allowOutside {
                    _ = try verifyPoint(end, pin: .window)
                }
                let duration = Double(workflowArgument("--duration") ?? "0.3") ?? 0
                guard duration.isFinite, (0.1...5).contains(duration) else {
                    throw WindowEventError.unavailable("--duration must be 0.1–5 seconds")
                }
                let steps = max(10, Int(duration * 60))
                let points = (1...steps).map { step in
                    CGPoint(x: point.x + (end.x - point.x) * Double(step) / Double(steps),
                            y: point.y + (end.y - point.y) * Double(step) / Double(steps))
                }
                ActionCursor.emit("drag", point: point, background: background, target: rawCoords == nil ? "ax" : "pixel")
                try validateAfterFeedback()
                // The takeover check runs in verify, which precedes every post but the closing
                // release; the factory posts that release itself when verify throws.
                if !background { liveUserInput?.willPostForeground() }
                let drag = GatedDrag(gate: inputGate, holds: liveArguments != nil) { event in
                    // AppKit's system drag session reads the pointer's event stream, not only
                    // events addressed to the source window. Background drags stay process-local.
                    if background { event.postToPid(pid) } else { event.post(tap: .cghidEventTap) }
                }
                let liveBounds: (() -> CGRect?)? = allowOutside ? { onscreenWindowBounds(window.id, pid: pid) } : nil
                try factory.drag(start: point, points: points, stepDelay: duration / Double(steps), liveBounds: liveBounds,
                                 verify: {
                                     try inputGate.check()
                                     if allowOutside && $0 != point {
                                         guard onscreenWindowBounds(window.id, pid: pid) != nil else {
                                             throw WindowEventError.unavailable("window \(window.id) closed or left the screen during the drag")
                                         }
                                     } else {
                                         _ = try verifyPoint($0, pin: WindowEventFactory.dragVerifyTarget(point: $0, start: point))
                                     }
                                     try admitVisualAction()
                                 }, post: { event in
                                     // After the mouse-down, a failure is only reported: the drag must still be released.
                                     if let unshown = ActionCursor.emit("drag", point: event.location, background: background,
                                                                        target: rawCoords == nil ? "ax" : "pixel", waitForPresentation: false,
                                                                        afterDispatch: event.type != .leftMouseDown) {
                                         actionExtras["cursorFeedback"] = unshown
                                     }
                                     drag.post(event)
                                 })
                // A takeover after the last step's check drops that step, and the drag ends without an error.
                try inputGate.checkDelivered()
                Thread.sleep(forTimeInterval: 0.05)
                if allowOutside {
                    // Nothing checked what lay under the path, so say where the window ended: a drag that moved it
                    // shows here, and a caller compares it with the bounds it saw in see.
                    let after = onscreenWindowBounds(window.id, pid: pid)
                    actionExtras["windowBoundsAfter"] = after.map { ["x": $0.minX, "y": $0.minY, "width": $0.width, "height": $0.height] } ?? NSNull()
                }
            } else if secondaryClick {
                // 🛑 A right-click is delivered in the background three ways, in this order, and each later way
                // runs only while the app shows no menu at all: the NSEvent-built window event, a plain CGEvent
                // posted to the pid, then AXShowMenu. An element target used to go to AXShowMenu FIRST, and
                // SwiftUI answers that with the menu of an enclosing view: on a Genesis Markdown tab button it
                // opened the tab bar's "Wrap Tabs" menu instead of the button's own (2026-10-15). None of the
                // three moves the pointer or activates the app; the front guard at the end covers an app that
                // activates itself anyway.
                let double = workflowFlag("--double")
                let clicks = double ? 2 : 1
                let modifierFlags = try workflowArgument("--modifiers").map(NativeKeyChord.modifiers) ?? []
                let baseline = workflowMenuBaseline(pid: pid, rows: tree.rows)
                func menuSeen() -> Bool {
                    workflowContextMenuAppears(window: window, pid: pid, depth: token.depth, scope: token.effectiveScope,
                                               baseline: baseline, within: 1)
                }
                func post(_ build: (Int) throws -> (CGEvent, CGEvent)) throws {
                    for click in 1...clicks {
                        _ = try verifyPoint(point, pin: .element)
                        let (down, up) = try build(click)
                        if !modifierFlags.isEmpty {
                            down.flags = modifierFlags
                            up.flags = modifierFlags
                        }
                        let held = try inputGate.press({ down.markSynthetic().postToPid(pid) }, release: { up.markSynthetic().postToPid(pid) })
                        Thread.sleep(forTimeInterval: 0.03)
                        inputGate.release(held)
                        Thread.sleep(forTimeInterval: 0.03)
                    }
                }
                try dispatchAfterPresentation(present: {
                    ActionCursor.emit("click", point: point, background: true, target: rawCoords == nil ? "ax" : "pixel",
                                      button: "right", clickCount: clicks)
                }, validate: {
                    try validateAfterFeedback()
                    _ = try verifyPoint(point, pin: .element)
                    try admitVisualAction()
                }, dispatch: {})
                let steps: [ContextMenuStep] = contextMenuDeliveries(
                    ProcessInfo.processInfo.environment["AX_TOOL_CONTEXT_MENU_DELIVERIES"]).map { delivery in
                    switch delivery {
                    case .windowEvent:
                        return ContextMenuStep(delivery) {
                            try post { click in
                                (try factory.mouse(type: .rightMouseDown, point: point, clickCount: click),
                                 try factory.mouse(type: .rightMouseUp, point: point, clickCount: click))
                            }
                            return menuSeen()
                        }
                    case .postToPid:
                        return ContextMenuStep(delivery) {
                            try inputGate.check()
                            try post { click in
                                (try factory.pidMouse(type: .rightMouseDown, button: .right, point: point, clickCount: click),
                                 try factory.pidMouse(type: .rightMouseUp, button: .right, point: point, clickCount: click))
                            }
                            return menuSeen()
                        }
                    case .showMenu:
                        return ContextMenuStep(delivery) {
                            // AXShowMenu carries no modifier and no click count, so it would be a different request.
                            guard modifierFlags.isEmpty, !double,
                                  let target = rawCoords == nil ? element : workflowElement(at: point, pid: pid),
                                  axActionNames(target).contains("AXShowMenu") else { return nil }

                            try inputGate.check()
                            let outcome = workflowShowMenu(target, window: window, pid: pid, token: token, baseline: baseline)
                            if case .failed(let code) = outcome {
                                throw WindowEventError.unavailable("AXShowMenu failed (AX \(code)); no menu opened, inspect before retrying")
                            }
                            return outcome == .opened
                        }
                    }
                }
                let run = try runContextMenuDeliveries(steps, anyMenuOpen: { !workflowMenuWindows(pid).isEmpty })
                contextMenuSeen = run.openedBy != nil
                actionExtras["delivery"] = run.description
                actionExtras["deliveriesTried"] = run.tried.map(\.rawValue)
                actionExtras["menuOpened"] = contextMenuSeen
                if let openedBy = run.openedBy {
                    actionExtras["menuOpenedBy"] = openedBy.rawValue
                    actionExtras["menuItems"] = workflowOpenMenuItems(pid)
                } else {
                    actionOK = false
                    actionExtras["error"] = contextMenuNotSeenMessage(delivery: run.description)
                }
            } else {
                let button = workflowArgument("--button") ?? "left"
                let buttons: [String: CGMouseButton] = ["left": .left, "right": .right, "middle": .center]
                guard let mouseButton = buttons[button] else {
                    throw WindowEventError.unavailable("--button must be left, right or middle")
                }
                // Held modifiers travel on the events themselves (the app reads them from its current
                // event), so an option-click or cmd-click never touches the real keyboard state.
                let modifierFlags = try workflowArgument("--modifiers").map(NativeKeyChord.modifiers) ?? []
                // Send a single pair without artificial holds only for exact
                // native buttons or a live visual click bound to checked pixels.
                // Both paths retain the final hit test and input gate.
                let single = liveArguments != nil && background && mouseButton == .left &&
                    !workflowFlag("--double") && modifierFlags.isEmpty &&
                    !tree.rows.contains { $0["role"] as? String == "AXWebArea" }
                let buttonHit = single && rawCoords == nil && workflowArgument("--target-key") != nil &&
                    tree.rows[elementIndex]["role"] as? String == "AXButton" && axActionNames(element).contains("AXPress")
                let checkedPoint = single && rawCoords != nil && token.visual != nil &&
                    token.visual?.id == liveNotifications?.checkedImage && revalidateScope != "element"
                let immediate = buttonHit || checkedPoint
                for click in 1...(workflowFlag("--double") ? 2 : 1) {
                    _ = try verifyPoint(point, pin: .element)
                    var postingStarted: TimeInterval?

                    let held = try dispatchAfterPresentation(present: {
                        // One picture shows the whole double click. A second one that is required and does not come would
                        // end the process between the two clicks.
                        guard click == 1 else { return }
                        ActionCursor.emit("click", point: point, background: background, target: rawCoords == nil ? "ax" : "pixel",
                                          button: button, clickCount: workflowFlag("--double") ? 2 : 1)
                    }, validate: {
                        if click == 1 { try validateAfterFeedback() }
                        let hit = try verifyPoint(point, pin: .element)
                        if buttonHit, !CFEqual(hit, element) {
                            throw WindowEventError.unavailable("a direct button click requires an exact hit")
                        }
                        try admitVisualAction()
                    }, dispatch: {
                        if immediate { postingStarted = ProcessInfo.processInfo.systemUptime }
                        if !background { liveUserInput?.willPostForeground() }
                        return try factory.pressClick(point: point, button: mouseButton, clickCount: click, modifiers: modifierFlags,
                                               background: background, pid: pid, gate: inputGate)
                    })
                    if !immediate { Thread.sleep(forTimeInterval: 0.03) }
                    inputGate.release(held)
                    if let postingStarted {
                        // This clock ends at mouse-up. Only the later readback can prove the effect.
                        actionExtras["dispatchMs"] = (ProcessInfo.processInfo.systemUptime - postingStarted) * 1000
                    }
                    if !immediate { Thread.sleep(forTimeInterval: 0.03) }
                }
            }
        } catch {
            // The outer handler restores focus if a right-click made the target activate itself.
            throw error
        }
    case "paste":
        // Nothing is posted until performClipboardPaste reaches cmd+v, so a refusal before it is
        // truthfully not_started; the clipboard helper says when it did post.
        workflowDispatchState = "not_started"
        workflowFrontWindow(window, pid: pid, element: element)
        guard let text = workflowArgument("--text") else { workflowFailure("paste requires --text") }
        func postChord(_ key: CGKeyCode) throws {
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: false) else {
                throw WindowEventError.unavailable("could not allocate paste keys")
            }
            down.flags = .maskCommand
            up.flags = .maskCommand
            let held = try inputGate.press({ down.markSynthetic().postToPid(pid) }, release: { up.markSynthetic().postToPid(pid) })
            Thread.sleep(forTimeInterval: 0.05)
            inputGate.release(held)
            Thread.sleep(forTimeInterval: 0.05)
        }
        let primitives = ClipboardPastePrimitives(
            readValue: { axStringAttribute(element, "AXValue") },
            // --no-activate waives the frontmost requirement here too, as in workflowFrontWindow;
            // the focused-input check is what decides where the paste lands, so it always runs.
            focusedOnTarget: {
                guard workflowFlag("--no-activate") || frontmostPid() == pid,
                      let focused = axAttribute(AXUIElementCreateApplication(pid), "AXFocusedUIElement"),
                      CFGetTypeID(focused) == AXUIElementGetTypeID() else { return false }
                return CFEqual(focused, element)
            },
            setSelection: { length in
                var settable = DarwinBoolean(false)
                var range = CFRange(location: 0, length: length)
                guard AXUIElementIsAttributeSettable(element, kAXSelectedTextRangeAttribute as CFString, &settable) == .success,
                      settable.boolValue, let encoded = AXValueCreate(.cfRange, &range) else { return false }
                return AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, encoded) == .success
            },
            selectedRange: {
                guard let raw = axAttribute(element, "AXSelectedTextRange"), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
                var range = CFRange(location: 0, length: 0)
                guard AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
                return (range.location, range.length)
            },
            postSelectAll: {
                workflowDispatchState = "uncertain"
                try postChord(ClipboardPasteKeys.selectAll)
            },
            postPaste: {
                workflowDispatchState = "uncertain"
                try postChord(ClipboardPasteKeys.paste)
            })
        let transaction: ClipboardTransaction
        do { transaction = try ClipboardTransaction(board: .general) } catch { workflowFailure(error) }
        let termination = ClipboardTerminationGuard(transaction: transaction) { signal, restoration in
            jsonOutput(["ok": false, "action": action, "dispatchState": workflowDispatchState ?? "uncertain",
                        "refusal": SnapshotRefusal.refused.rawValue, "clipboardRestore": restoration,
                        "error": "terminated by signal \(signal) during paste; clipboard \(restoration); inspect before retrying"])
            exit(128 + signal)
        }
        defer { termination.cancel() }
        do {
            let outcome = try performClipboardPaste(transaction: transaction, text: text,
                                                    format: workflowArgument("--format") ?? "text",
                                                    replace: workflowFlag("--replace"), primitives: primitives)
            termination.cancel()
            actionExtras["clipboardRestore"] = outcome.clipboardRestore
            actionExtras["pasteVerified"] = true
            if let selection = outcome.selection { actionExtras["selection"] = selection }
            if outcome.skipped {
                actionExtras["note"] = "the field already held exactly this text; nothing was pasted"
            }
            if outcome.clipboardRestore == "restore-failed" {
                actionOK = false
                actionExtras["error"] = "paste dispatched but clipboard restoration failed; do not repeat the paste"
            }
        } catch let failure as ClipboardPasteError {
            termination.cancel()
            if liveArguments != nil, let takeover = failure.takeover {
                takeoverExtras = ["clipboardRestore": failure.clipboardRestore, "pasteDispatched": failure.dispatched]
                throw takeover
            }
            // A takeover after cmd+a posted it, so that paste is uncertain even without cmd+v.
            let partial = failure.dispatched || failure.takeover?.dispatched == true
            workflowDispatchState = partial ? "uncertain" : "not_started"
            workflowFailure(failure.message, category: failure.takeover?.category ?? .refused,
                            extras: ["clipboardRestore": failure.clipboardRestore, "pasteDispatched": failure.dispatched])
        } catch {
            termination.cancel()
            workflowFailure(error)
        }
    case "type":
        guard let text = workflowArgument("--text"), !text.contains("\n"), !text.contains("\r") else {
            workflowFailure("type requires single-line --text; use an explicit key action to submit")
        }
        workflowFrontWindow(window, pid: pid, element: element)
        let typedBefore = axStringAttribute(element, "AXValue")
        defer {
            // The user is at the keyboard: reply at once, and leave the field alone.
            if inputGate.isInterrupted { actionOK = false } else { readBackTypedText() }
        }
        func readBackTypedText() {
            // Read back what landed, so the result says verified only when it was; the keys were
            // posted either way, so this changes the status, never the dispatch state.
            var typedAfter = axStringAttribute(element, "AXValue")
            let readDeadline = ProcessInfo.processInfo.systemUptime + 1
            while typedAfter != nil, !typedTextLanded(before: typedBefore, after: typedAfter, text: text),
                  ProcessInfo.processInfo.systemUptime < readDeadline {
                Thread.sleep(forTimeInterval: 0.05)
                typedAfter = axStringAttribute(element, "AXValue")
            }
            switch typedTextVerdict(element: axStringAttribute(element, "AXRole") ?? "target element", before: typedBefore,
                                    after: typedAfter, text: text, replace: false) {
            case .verified:
                actionExtras["typedVerified"] = true
            case .unverifiable(let reason):
                // Sent is not typed: the same UNVERIFIED status the legacy verb returns.
                actionExtras["typedVerified"] = false
                actionOK = false
                actionExtras["error"] = "UNVERIFIED: the typed text could not be read back (\(reason)); verify the field before typing again"
            case .notLanded, .different:
                actionExtras["typedVerified"] = false
                actionOK = false
                actionExtras["error"] = "the typed text did not appear in the field; inspect it before typing again"
            }
        }
        for character in text {
            workflowFrontWindow(window, pid: pid, element: element)
            var units = Array(String(character).utf16)
            guard let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else {
                workflowFailure("could not allocate keyboard events")
            }
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            // Checked before every character, so a takeover mid-text stops at the next one.
            inputGate.release(try inputGate.press({ down.markSynthetic().postToPid(pid) }, release: { up.markSynthetic().postToPid(pid) }))
            Thread.sleep(forTimeInterval: 0.01)
        }
        // The user can act after the last character too. Without this the reply is a failure with no refusal,
        // which ends a live session.
        try inputGate.check()
    case "key":
        // Every refusal below comes before the key is posted, so it is reported as not started;
        // "uncertain" there told the caller a key might have landed when none had.
        workflowDispatchState = "not_started"
        workflowFrontWindow(window, pid: pid, element: CFEqual(element, window.ax) ? nil : element)
        guard let keys = workflowArgument("--keys") else { workflowFailure("key requires --keys") }
        let chord: NativeKeyChord
        do { chord = try NativeKeyChord.forCurrentKeyboardLayout(keys) } catch { workflowFailure(error) }
        let source = CGEventSource(stateID: .hidSystemState)
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: chord.code, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: chord.code, keyDown: false) else {
            workflowFailure("could not allocate key events")
        }
        down.flags = chord.flags
        up.flags = chord.flags
        // Last read before a submit: the field commits what it holds now, not what was observed.
        if !CFEqual(element, window.ax),
           let refusal = commitRefusal(role: axStringAttribute(element, "AXRole"), code: chord.code,
                                       observed: tree.rows[elementIndex]["AXValue"] as? String,
                                       live: axStringAttribute(element, "AXValue"),
                                       expectedDigest: workflowArgument("--expect-value-sha256")) {
            workflowFailure(refusal)
        }
        workflowDispatchState = "uncertain"
        let held = try inputGate.press({ down.markSynthetic().postToPid(pid) }, release: { up.markSynthetic().postToPid(pid) })
        Thread.sleep(forTimeInterval: 0.05)
        inputGate.release(held)
        Thread.sleep(forTimeInterval: 0.05)
    default:
        workflowFailure("unsupported action")
    }
    var payload: [String: Any] = ["ok": actionOK, "action": action, "element": elementIndex, "pid": pid, "windowId": window.id, "dispatchState": "dispatched", "frontmostChanged": frontmostPid() != startingFrontmost]
    if nonActivatingPanel {
        // Report it, so a caller reading the result knows the frontmost guard did not apply and
        // why, rather than wondering whether it was silently skipped.
        payload["nonActivatingPanel"] = true
    }
    // A window-addressed left click into an app that is not in front lands in a window that is not key.
    // A SwiftUI control there takes it as the activation click and does nothing, while the click itself
    // was delivered (a sheet's "Cancel" stayed open, 2026-10-23). Say so, so the caller checks the effect.
    if action == "click", workflowFlag("--background"), !secondaryClick, !nonActivatingPanel, startingFrontmost != pid {
        payload["inactiveWindowClick"] = true
        payload["effectNote"] = "delivered to a window that is not key: a SwiftUI control may take it as the activation "
            + "click and do nothing. Check the postcondition; AXPress (a click without physical) acts without focus"
    }

    payload.merge(actionExtras) { _, new in new }
    if workflowFlag("--refresh") {
        // Derive it from the result. workflowAfterState has three failure returns — the
        // window list changed, the tree never settled, or any other throw — and each one
        // yields `{ok: false}` with no new token. Hard-coding `false` told the agent its
        // token was still good, and SKILL.md teaches agents to key on exactly this field,
        // so the agent went on to reuse a token that no longer matched the tree.
        // 3 seconds, not the ordinary 1: a menu that has to be built costs more than a label that
        // has to change, and waiting is cheap next to returning a tree the menu is missing from.
        // A right-click's context menu usually lives at application level, outside the window tree the
        // refresh reads, so for it a menu seen there counts as arrived too (an unreadable app does not).
        let contextMenu = contextMenuSeen
        let awaiting = opensMenu || contextMenu
            ? SettleExpectation(name: "the opened menu", timeout: 3, holds: {
                treeCarriesOpenMenu($0) || (contextMenu && applicationMenuState(pid: pid, timeout: 0.5) == true)
            })
            : nil
        // The refresh is a courtesy after a dispatched action, so it gets a phase budget of its own:
        // a sheet the action opened can make the window's tree slow enough to eat the caller's
        // whole deadline, and the dispatched result must still come back.
        workflowPhaseDeadline = ProcessInfo.processInfo.systemUptime + (opensMenu || contextMenu ? 5 : 4)
        var after = workflowAfterState(appName: appName, pid: pid, launch: launch, window: window, token: token,
                                       awaiting: awaiting)
        let refreshed = (after["ok"] as? Bool) ?? false
        if liveArguments != nil {
            let windows = axWindows(AXUIElementCreateApplication(pid))
            after["windows"] = liveWindows(windows, windowCandidates(windows))
        }
        payload["refreshRequired"] = !refreshed
        payload["after"] = after

        if !refreshed {
            let reason = (after["error"] as? String).map { " (\($0))" } ?? ""
            payload["note"] = "the action was dispatched, but the refresh did not produce a new snapshot\(reason). "
                + "If the action opened a dialog or sheet, its tree can be too slow or too large to read: "
                + "list_windows reports sheets, and get_app_state with a query reads one element. Do not repeat the action"
        }
    } else {
        payload["refreshRequired"] = true
        payload["note"] = "action dispatched; use see to verify the resulting UI"
    }
    if contextMenuAction {
        // Long enough for an app that activates itself from its menu handler to have done it.
        if !workflowFlag("--refresh") {
            Thread.sleep(forTimeInterval: 0.12)
        }
        payload.merge(secondaryClickFrontGuard(before: activeBefore, target: pid)) { _, new in new }
        // The active app, for the reason activeApplicationPid gives: an open menu holds keyboard focus.
        payload["frontmostChanged"] = activeApplicationPid() != activeBefore
    }
    jsonOutput(payload)
    if !actionOK { exit(1) }
    }
    } catch {
        // A verified, single visual command can lose a race with a repaint.
        // Keep only this connection alive, and require a new observation. An
        // uncertain delivery, takeover or change of identity is still terminal.
        if raced(error), workflowDispatchState == "not_started",
           inputGate.posted == 0, !prepared, !contextMenuAction, !workflowFlag("--double"),
           let visual = token.visual, liveNotifications?.checkedImage == visual.id {
            liveNotifications?.checkedImage = nil
            jsonOutput(["ok": false, "dispatchState": "not_started", "frameInvalidated": true,
                        "error": "Window changed before delivery. Observe again."])
            return
        }
        // A right-click that failed after its dispatch (an AX error from AXShowMenu) may still have
        // let the target activate itself, so the front goes back before the failure is reported.
        workflowRefuse(error, extras: takeoverExtras.merging(
            contextMenuAction ? secondaryClickFrontGuard(before: activeBefore, target: pid) : [:]) { _, new in new })
    }
}

/// The window got other pixels or other text between the last check and the click.
private func raced(_ error: Error) -> Bool {
    switch error {
    case VisualCaptureError.stale, SnapshotError.refusal(.staleObservation, _): true
    default: false
    }
}

/// A drag whose button the gate knows is down, so a takeover releases it from any thread, where it last was.
/// The drag's own checks run in its verify step; after a takeover only the release goes out.
private final class GatedDrag {
    private let gate: SyntheticInputGate
    /// Only a live session has a second thread that can take over; a one-shot drag ends in its own release.
    private let holds: Bool
    private let send: (CGEvent) -> Void
    private var held: SyntheticInputGate.Held?
    private let last = LastEvent()

    /// Written by the dragging thread and read by the one that releases.
    private final class LastEvent: @unchecked Sendable {
        private let lock = NSLock()
        private var event: CGEvent?
        func set(_ event: CGEvent) { lock.withLock { self.event = event } }
        func release() -> CGEvent? {
            let up = lock.withLock { event?.copy() }
            up?.type = .leftMouseUp
            // The copy keeps the stamp of the step it was made from, which is before the user's own event.
            up?.timestamp = clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
            return up
        }
    }

    init(gate: SyntheticInputGate, holds: Bool, send: @escaping (CGEvent) -> Void) {
        self.gate = gate
        self.holds = holds
        self.send = send
    }

    func post(_ event: CGEvent) {
        event.markSynthetic()
        guard holds else { return gate.deliver { send(event) } }

        switch event.type {
        case .leftMouseDown:
            last.set(event)
            held = gate.pressVerified({ self.send(event) }, release: { [last, send] in last.release().map(send) })
        case .leftMouseUp:
            if let held { gate.release(held) { self.send(event) } }
        default:
            gate.deliver {
                self.send(event)
                self.last.set(event)
            }
        }
    }
}

/// Every session step fails before its press, so nothing was dispatched; a takeover names itself.
private func sessionRefusal(_ error: Error) -> [String: Any] {
    var result: [String: Any] = ["ok": false, "dispatchState": "not_started", "error": error.localizedDescription]
    if let takeover = error as? UserTakeoverError {
        result["refusal"] = takeover.category.rawValue
    }

    return result
}

private final class ControlNativeSession {
    let pid: pid_t
    let launch: Double
    var window: ObservedWindow?
    var root: AXUIElement?
    var role = ""
    var rootRole = ""
    var chrome = true
    var generation = 0
    var targets: [String: AXUIElement] = [:]
    let started = ProcessInfo.processInfo.systemUptime
    var actions = 0
    var lastTraversal: [String: Int] = [:]

    init(appName: String) {
        pid = resolveApp(appName)
        launch = workflowLaunch(pid)
    }

    func find(_ node: AXUIElement, role: String) throws -> [AXUIElement] {
        var count = 0
        var visited = SnapshotObjectSet()
        var matches: [AXUIElement] = []
        var roles: [String: Int] = [:]
        func walk(_ element: AXUIElement, depth: Int) throws {
            guard visited.insert(element) else { return }
            count += 1
            guard count <= 4000, depth <= 50 else { throw ObservedTreeError("scope exceeds traversal budget") }
            let actualRole = axStringAttribute(element, "AXRole") ?? ""
            roles[actualRole, default: 0] += 1
            if actualRole == role { matches.append(element) }
            if chrome && actualRole == "AXWebArea" { return }
            for child in axChildren(element) { try walk(child, depth: depth + 1) }
        }
        try walk(node, depth: 0)
        lastTraversal = roles
        return matches
    }

    func observe(_ input: [String: Any]) throws -> [String: Any] {
        guard let requestedRole = input["role"] as? String, requestedRole.hasPrefix("AX"),
              let requestedRoot = input["rootRole"] as? String, requestedRoot.hasPrefix("AX") else {
            throw ObservedTreeError("role and rootRole required")
        }
        chrome = (input["scope"] as? String ?? "chrome") == "chrome"
        let windows = axWindows(AXUIElementCreateApplication(pid))
        if let id = input["windowId"] as? Int {
            window = workflowWindowByID(id, pid: pid)
        } else {
            let index = input["windowIndex"] as? Int ?? 0
            guard windows.indices.contains(index) else { throw ObservedTreeError("window index unavailable") }
            window = workflowWindow(windows[index], pid: pid)
        }
        guard let window else { throw ObservedTreeError("window unavailable") }
        if input["focus"] as? Bool == true {
            guard bringFrontmost(pid), performActionWithTimeout(window.ax, action: "AXRaise", timeoutMs: 1000) == .success else {
                throw ObservedTreeError("could not focus requested window before observation")
            }
        }
        var liveWindow = workflowWindowByID(Int(window.id), pid: pid)
        var roots = try find(liveWindow.ax, role: requestedRoot)
        let readyDeadline = ProcessInfo.processInfo.systemUptime + 1
        while roots.isEmpty && ProcessInfo.processInfo.systemUptime < readyDeadline {
            Thread.sleep(forTimeInterval: 0.1)
            liveWindow = workflowWindowByID(Int(window.id), pid: pid)
            roots = try find(liveWindow.ax, role: requestedRoot)
        }
        self.window = liveWindow
        let rootIndex = input["rootIndex"] as? Int
        guard rootIndex != nil || roots.count == 1, roots.indices.contains(rootIndex ?? 0) else {
            throw ObservedTreeError("root role has \(roots.count) matches; observed roles: \(lastTraversal)")
        }
        let selectedRoot = roots[rootIndex ?? 0]
        root = selectedRoot; role = requestedRole; rootRole = requestedRoot
        let observed = try find(selectedRoot, role: requestedRole)
        guard observed.count <= 200 else { throw ObservedTreeError("more than 200 targets") }
        generation += 1
        targets.removeAll()
        var rows: [[String: Any]] = []
        for element in observed {
            guard axActionNames(element).contains("AXPress"), (axAttribute(element, "AXEnabled") as? Bool) != false else { continue }
            let id = "\(generation):\(rows.count)"
            targets[id] = element
            var row: [String: Any] = ["id": id, "role": requestedRole,
                "roleDescription": axStringAttribute(element, "AXRoleDescription") ?? "",
                "subrole": axStringAttribute(element, "AXSubrole") ?? "",
                "label": axStringAttribute(element, "AXTitle") ?? axStringAttribute(element, "AXDescription") ?? "",
                "selected": (axAttribute(element, "AXSelected") as? Bool) == true,
                "actions": ["press"]]
            if axAttributeNames(element).contains("AXExpanded") {
                row["expanded"] = axAttribute(element, "AXExpanded")
            }
            rows.append(row)
        }
        return ["ok": true, "pid": pid, "windowId": window.id, "scope": chrome ? "chrome" : "window",
                "rootRole": rootRole, "targets": rows]
    }

    func act(_ input: [String: Any]) throws -> [String: Any] {
        guard actions < 200, ProcessInfo.processInfo.systemUptime - started < 120,
              workflowLaunch(pid) == launch, let window, let root,
              let id = input["target"] as? String, let target = targets[id] else {
            throw ObservedTreeError("target reference, process lifetime or session budget invalid")
        }
        let liveWindow = workflowWindowByID(Int(window.id), pid: pid)
        let roots = try find(liveWindow.ax, role: rootRole)
        let retainedRoot = roots.first(where: { CFEqual($0, root) })
        let containingRoots = try roots.filter { try find($0, role: role).contains(where: { CFEqual($0, target) }) }
        guard let liveRoot = retainedRoot ?? (containingRoots.count == 1 ? containingRoots[0] : nil),
              try find(liveRoot, role: role).contains(where: { CFEqual($0, target) }) else {
            throw ObservedTreeError("observed target was replaced or left its window scope")
        }
        self.root = liveRoot
        guard (axAttribute(target, "AXEnabled") as? Bool) != false, axActionNames(target).contains("AXPress") else {
            throw ObservedTreeError("target became disabled or lost AXPress")
        }
        let attribute = input["verifyAttribute"] as? String
        let expected = input["verifyValue"] as? Bool
        if let attribute {
            guard ["AXSelected", "AXExpanded", "AXValue"].contains(attribute), expected != nil else {
                throw ObservedTreeError("verification requires AXSelected, AXExpanded or boolean AXValue")
            }
        }
        // A batch runs up to 200 presses; the takeover corner stops it before the next one, and
        // before the activation a focused step does.
        try inputGate.check()
        if input["focus"] as? Bool == true {
            guard bringFrontmost(pid), performActionWithTimeout(window.ax, action: "AXRaise", timeoutMs: 1000) == .success else {
                throw ObservedTreeError("could not focus requested window")
            }
        }
        actions += 1
        ActionCursor.element("press", target, background: frontmostPid() != pid)
        let code = performActionWithTimeout(target, action: "AXPress")
        guard code == .success else {
            return ["ok": false, "target": id, "dispatchState": "uncertain", "error": "AXPress failed or timed out; no retry"]
        }
        let deadline = ProcessInfo.processInfo.systemUptime + 0.6
        while let attribute, let expected, (axAttribute(target, attribute) as? Bool) != expected {
            guard ProcessInfo.processInfo.systemUptime < deadline else {
                return ["ok": false, "target": id, "dispatchState": "dispatched",
                        "error": "postcondition not observed; no retry"]
            }
            Thread.sleep(forTimeInterval: 0.1)
        }
        return ["ok": true, "target": id, "dispatchState": "dispatched", "verified": attribute != nil]
    }

    func handle(_ input: [String: Any]) throws -> [String: Any] {
        switch input["op"] as? String {
        case "observe": return try observe(input)
        case "act": return try act(input)
        case "batch":
            guard let steps = input["steps"] as? [[String: Any]], !steps.isEmpty, steps.count <= 200 else {
                throw ObservedTreeError("batch requires 1–200 locally supplied actions")
            }
            let interval = input["intervalMs"] as? Int ?? 0
            guard interval >= 0, interval <= 5000 else { throw ObservedTreeError("interval outside 0–5000") }
            for step in steps {
                guard let target = step["target"] as? String, targets[target] != nil else {
                    throw ObservedTreeError("batch includes an unobserved target")
                }
            }
            var results: [[String: Any]] = []
            let start = ProcessInfo.processInfo.systemUptime
            for (index, step) in steps.enumerated() {
                let delay = start + Double(index * interval) / 1000 - ProcessInfo.processInfo.systemUptime
                if delay > 0 { Thread.sleep(forTimeInterval: delay) }
                var result: [String: Any]
                do { result = try act(step) }
                catch { result = sessionRefusal(error) }
                result["atMs"] = (ProcessInfo.processInfo.systemUptime - start) * 1000
                results.append(result)
                if result["ok"] as? Bool != true { break }
            }
            return ["ok": results.count == steps.count && results.allSatisfy { $0["ok"] as? Bool == true },
                    "results": results, "elapsedMs": (ProcessInfo.processInfo.systemUptime - start) * 1000]
        default: throw ObservedTreeError("unknown session operation")
        }
    }
}

func cmdControlSession(appName: String) {
    workflowPermissions()
    let session = ControlNativeSession(appName: appName)
    DispatchQueue.global().asyncAfter(deadline: .now() + 125) { exit(0) }
    while let line = readLine() {
        guard line.utf8.count <= 65536, let data = line.data(using: .utf8),
              let input = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            jsonOutput(["ok": false, "dispatchState": "not_started", "error": "invalid session request"])
            continue
        }
        do { jsonOutput(try session.handle(input)) }
        catch { jsonOutput(sessionRefusal(error)) }
        fflush(stdout)
    }
}

private final class ObservationWake {
    var count = 0
}

func cmdWaitChange(appName: String) {
    workflowPermissions()
    guard let windowRaw = argValue("--window-id"), let windowID = Int(windowRaw), windowID > 0,
          windowID <= Int(UInt32.max), let timeoutRaw = argValue("--timeout-ms"), let timeout = Int(timeoutRaw),
          timeout >= 1, timeout <= 1000 else {
        workflowFailure("--window-id and --timeout-ms 1..1000 required")
    }
    let pid = resolveApp(appName)
    let window = workflowWindowByID(windowID, pid: pid)
    if let raw = argValue("--launch"), let expected = Double(raw), expected != workflowLaunch(pid) {
        workflowFailure("app instance changed before waiting")
    }
    let wake = ObservationWake()
    var observer: AXObserver?
    let callback: AXObserverCallback = { _, _, _, pointer in
        guard let pointer else { return }
        let state = Unmanaged<ObservationWake>.fromOpaque(pointer).takeUnretainedValue()
        state.count += 1
        CFRunLoopStop(CFRunLoopGetCurrent())
    }
    guard AXObserverCreate(pid, callback, &observer) == .success, let observer else {
        jsonOutput(["ok": true, "supported": false, "events": 0])
        return
    }
    let context = Unmanaged.passUnretained(wake).toOpaque()
    let app = AXUIElementCreateApplication(pid)
    let notifications: [(AXUIElement, String)] = [
        (window.ax, "AXLayoutChanged"), (window.ax, "AXValueChanged"),
        (window.ax, "AXSelectedChildrenChanged"), (window.ax, "AXTitleChanged"),
        (window.ax, "AXUIElementDestroyed"), (app, "AXFocusedUIElementChanged")
    ]
    var registered: [(AXUIElement, String)] = []
    for (element, notification) in notifications {
        if AXObserverAddNotification(observer, element, notification as CFString, context) == .success {
            registered.append((element, notification))
        }
    }
    guard !registered.isEmpty else {
        jsonOutput(["ok": true, "supported": false, "events": 0])
        return
    }
    let source = AXObserverGetRunLoopSource(observer)
    CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .defaultMode)
    defer {
        CFRunLoopRemoveSource(CFRunLoopGetCurrent(), source, .defaultMode)
        for (element, notification) in registered {
            _ = AXObserverRemoveNotification(observer, element, notification as CFString)
        }
    }
    _ = CFRunLoopRunInMode(.defaultMode, Double(timeout) / 1000, true)
    jsonOutput(["ok": true, "supported": true, "events": wake.count, "registrations": registered.count])
}
