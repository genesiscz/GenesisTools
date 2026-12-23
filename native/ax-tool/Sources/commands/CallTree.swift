import AppKit
import ApplicationServices
import Foundation
import SnapshotSupport

// MARK: - call-tree: a call window's accessibility tree as plain data

/// What one element answers in one round trip. `children` is generic so a test walks a tree of its own.
struct CallElementRead<Element> {
    var role = ""
    var subrole: String?
    var label: String?
    var value: String?
    var id: String?
    var classes: [String] = []
    var frame: CGRect?
    var children: [Element] = []
}

/// One element's answer: its attributes, "it is gone" (the page drew it again while the walk ran), or a failed read.
enum CallElementAnswer<Element> {
    case read(CallElementRead<Element>)
    case gone
    case failed
}

/// Why a tree is not the whole tree.
enum CallTreeCut: String {
    case nodes, time, depth, gone, failed
}

/// What the walk does with an element.
enum CallTreeEntry {
    /// It and everything under it stay out.
    case skip
    case enter
    /// It is read, and everything under it counts as inside (the matched web page).
    case enterScope
    /// It stays out and the tree is cut: nobody could tell whether it belongs.
    case unreadable
}

/// What a web page answered for its address. `none`: it has no address, which is an answer.
enum CallPageAddress {
    case url(String), none, unreadable
}

/// The two errors that mean "this element has no such attribute". Any other one is a read that failed.
private func callAttributeAbsent(_ error: AXError) -> Bool {
    error == .noValue || error == .attributeUnsupported
}

func callPageAddress(status: AXError, value: CFTypeRef?) -> CallPageAddress {
    guard status == .success else { return callAttributeAbsent(status) ? .none : .unreadable }
    guard let text = (value as? URL)?.absoluteString ?? (value as? String) else { return .none }
    return .url(text)
}

/// With a page asked for, only a window that showed it is the call's, however much of the window was read.
func callWindowBelongs(webURL: String?, page: String?) -> Bool {
    webURL == nil || page != nil
}

/// How long one accessibility answer may take; 0 puts the default back. Only the value on the system-wide element
/// reaches the children a walk has not seen yet, and it holds for the whole process.
func limitCallAnswers(_ seconds: Double,
                      set: (AXUIElement, Float) -> AXError = { AXUIElementSetMessagingTimeout($0, $1) }) {
    _ = set(AXUIElementCreateSystemWide(), seconds > 0 ? Float(max(0.1, seconds)) : 0)
}

/// For a browser: only the page whose address matches. Inside that page everything is read; outside it, another page
/// and the browser's own parts stay out, also after the page was found.
func callPageEntry(role: String, inPage: Bool, wanted: String, address: () -> CallPageAddress) -> CallTreeEntry {
    if inPage { return .enter }
    if browserChrome.contains(role) { return .skip }
    guard role == "AXWebArea" else { return .enter }
    switch address() {
    case .url(let text): return text.range(of: wanted, options: .regularExpression) != nil ? .enterScope : .skip
    case .none: return .skip
    case .unreadable: return .unreadable
    }
}

/// Walks a tree depth first under a node limit, a depth limit and a deadline. A tree that lost anything says so:
/// a missing speaker mark in a cut tree must never read as "nobody speaks".
struct CallTreeWalk<Element> {
    let maxNodes: Int
    let maxDepth: Int
    let expired: () -> Bool
    let read: (Element) -> CallElementAnswer<Element>
    /// The last argument: an element above it opened a scope.
    var enters: (Element, CallElementRead<Element>, Bool) -> CallTreeEntry = { _, _, _ in .enter }
    private(set) var nodes = 0
    private(set) var cut: CallTreeCut?

    init(maxNodes: Int, maxDepth: Int, expired: @escaping () -> Bool,
         read: @escaping (Element) -> CallElementAnswer<Element>,
         enters: @escaping (Element, CallElementRead<Element>, Bool) -> CallTreeEntry = { _, _, _ in .enter }) {
        self.maxNodes = maxNodes
        self.maxDepth = maxDepth
        self.expired = expired
        self.read = read
        self.enters = enters
    }

    mutating func node(_ element: Element, depth: Int = 0, inScope: Bool = false) -> [String: Any]? {
        guard nodes < maxNodes else { return stop(.nodes) }
        guard !expired() else { return stop(.time) }
        guard depth <= maxDepth else { return stop(.depth) }
        nodes += 1
        let found: CallElementRead<Element>
        switch read(element) {
        case .gone: return stop(.gone)
        case .failed: return stop(.failed)
        case .read(let answer): found = answer
        }
        let entry = enters(element, found, inScope)
        guard entry != .skip else { return nil }
        guard entry != .unreadable else { return stop(.failed) }
        var row = callNodeRow(found)
        var children: [[String: Any]] = []
        for child in found.children {
            if let next = node(child, depth: depth + 1, inScope: inScope || entry == .enterScope) { children.append(next) }
            if cut == .nodes || cut == .time { break }
        }
        if !children.isEmpty { row["children"] = children }
        return row
    }

    private mutating func stop(_ reason: CallTreeCut) -> [String: Any]? {
        // A limit ends the walk, so it is the reason to report even when an element was already missing.
        if cut == nil || reason == .nodes || reason == .time { cut = reason }
        return nil
    }
}

/// Text past this length is a message or a document, never a name or a state.
let callTextLimit = 300

func callNodeRow<Element>(_ read: CallElementRead<Element>) -> [String: Any] {
    var row: [String: Any] = ["role": read.role]
    func put(_ key: String, _ text: String?) {
        if let text, !text.isEmpty { row[key] = String(text.prefix(callTextLimit)) }
    }
    put("subrole", read.subrole)
    put("label", read.label)
    put("value", read.value)
    put("id", read.id)
    if !read.classes.isEmpty { row["classes"] = read.classes }
    if let frame = read.frame, [frame.minX, frame.minY, frame.width, frame.height].allSatisfy(\.isFinite) {
        row["frame"] = [frame.minX, frame.minY, frame.width, frame.height].map { Int($0.rounded()) }
    }
    return row
}

private let callAttributes = ["AXRole", "AXSubrole", "AXDescription", "AXTitle", "AXValue", "AXDOMIdentifier",
                              "AXDOMClassList", "AXPosition", "AXSize", "AXChildren"]

private func readCallElement(_ element: AXUIElement) -> CallElementAnswer<AXUIElement> {
    var raw: CFArray?
    let status = AXUIElementCopyMultipleAttributeValues(element, callAttributes as CFArray, [], &raw)
    if status == .invalidUIElement { return .gone }
    guard status == .success, let values = raw as? [AnyObject], values.count == callAttributes.count else { return .failed }
    func text(_ index: Int) -> String? {
        guard let value = values[index] as? String, !value.isEmpty else { return nil }
        return value
    }
    // An attribute the element does not have comes back as an AXValue that holds the error. A role is always there,
    // so an error in its place is the element's own state.
    guard let role = text(0) else { return callAttributeError(values[0]) == .invalidUIElement ? .gone : .failed }
    let children = values[9] as? [AXUIElement]
    if children == nil, let error = callAttributeError(values[9]), error == .cannotComplete { return .failed }
    var read = CallElementRead<AXUIElement>(role: role)
    read.subrole = text(1)
    read.label = text(2) ?? text(3)
    // Only a drawn text's value is content to read; a text field's value is what somebody types.
    if role == "AXStaticText" { read.value = text(4) }
    read.id = text(5)
    read.classes = values[6] as? [String] ?? []
    var origin = CGPoint.zero
    var size = CGSize.zero
    if CFGetTypeID(values[7]) == AXValueGetTypeID(), CFGetTypeID(values[8]) == AXValueGetTypeID(),
       AXValueGetValue(values[7] as! AXValue, .cgPoint, &origin), AXValueGetValue(values[8] as! AXValue, .cgSize, &size) {
        read.frame = CGRect(origin: origin, size: size)
    }
    read.children = children ?? []
    return .read(read)
}

private func callAttributeError(_ value: AnyObject) -> AXError? {
    guard CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    var error = AXError.success
    return AXValueGetValue(value as! AXValue, .axError, &error) ? error : nil
}

// MARK: Is the window on the screen?

/// `covered`: other windows hide all of it, and a Chromium page stops drawing then. `hidden`: it is minimized, its app
/// is hidden, or it is on another Space.
enum CallWindowState: String {
    case visible, covered, hidden
}

struct CallScreenWindow {
    let id: CGWindowID
    let frame: CGRect
    /// It hides what is under it: a normal or floating window with no transparency, and no screen dimmer.
    let opaque: Bool
}

/// `windows` is front to back, as the window server lists them.
func callWindowState(_ id: CGWindowID, in windows: [CallScreenWindow]) -> CallWindowState {
    guard let index = windows.firstIndex(where: { $0.id == id }), !windows[index].frame.isEmpty else { return .hidden }
    let frame = windows[index].frame
    let above = windows[..<index].filter { $0.opaque && $0.frame.intersects(frame) }.map(\.frame)
    guard !above.isEmpty else { return .visible }
    let columns = 24, rows = 16
    for row in 0..<rows {
        for column in 0..<columns {
            let point = CGPoint(x: frame.minX + frame.width * (CGFloat(column) + 0.5) / CGFloat(columns),
                                y: frame.minY + frame.height * (CGFloat(row) + 0.5) / CGFloat(rows))
            if !above.contains(where: { $0.contains(point) }) { return .visible }
        }
    }
    return .covered
}

/// Nil: the window server gave no list, which is not "no windows".
private func callScreenWindows() -> [CallScreenWindow]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
        as? [[CFString: Any]] else { return nil }
    var owners: [pid_t: NSRunningApplication] = [:]
    var facts: [OverlayWindowFacts] = []
    var rows: [(id: CGWindowID, frame: CGRect, solid: Bool)] = []
    for window in list {
        guard let id = window[kCGWindowNumber] as? CGWindowID, let raw = window[kCGWindowBounds] as? NSDictionary,
              let frame = CGRect(dictionaryRepresentation: raw), let layer = window[kCGWindowLayer] as? Int,
              let pid = window[kCGWindowOwnerPID] as? pid_t else { continue }
        if owners[pid] == nil { owners[pid] = NSRunningApplication(processIdentifier: pid) }
        facts.append(OverlayWindowFacts(windowID: id, ownerBundleID: owners[pid]?.bundleIdentifier, layer: layer,
                                        frame: frame, ownerIsAgent: owners[pid]?.activationPolicy != .regular))
        let alpha = window[kCGWindowAlpha] as? Double ?? 1
        // Layer 24 is the menu bar; the Dock, menus and cursor highlighters above it are small or see-through.
        rows.append((id, frame, alpha >= 1 && (0..<24).contains(layer)))
    }
    let displays = NSScreen.screens.compactMap { screen in
        (screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID).map(CGDisplayBounds)
    }
    let dimmers = DimmingOverlayRule.overlayIDs(facts, displays: displays)
    return rows.map { CallScreenWindow(id: $0.id, frame: $0.frame, opaque: $0.solid && !dimmers.contains($0.id)) }
}

// MARK: The command

struct CallTreeRequest {
    let pid: pid_t
    /// For a browser: only the page whose address matches this expression.
    var webURL: String?
    /// Only these windows (the ones an earlier read found the call in).
    var windowIDs: Set<CGWindowID>?
    var maxNodes = 6000
    var maxDepth = 80
    var timeoutMs = 800
}

/// The parts of a browser window that never hold the page.
private let browserChrome: Set<String> = ["AXToolbar", "AXTabGroup", "AXMenuBar"]

/// It only reads. `AXManualAccessibility`, which `resolveApp` writes for Electron apps, is not needed here: Teams (a
/// WebView2 app) and the Chromium browsers gave their whole tree with it off (Teams, 2026-12-22).
func readCallTree(_ request: CallTreeRequest) -> [String: Any] {
    guard AXIsProcessTrusted() else {
        var refusal = permissionRefusal(.accessibility, responsible: responsibleProcess(), pid: getpid())
        refusal["code"] = "no-permission"
        return refusal
    }
    guard let running = NSRunningApplication(processIdentifier: request.pid) else {
        return ["ok": false, "code": "no-process", "error": "no running app with pid \(request.pid)"]
    }
    let started = ProcessInfo.processInfo.systemUptime
    let deadline = started + Double(request.timeoutMs) / 1000
    let app = AXUIElementCreateApplication(request.pid)
    // An app that hangs must not hold one element read past the whole read's deadline.
    limitCallAnswers(Double(request.timeoutMs) / 1000)
    defer { limitCallAnswers(0) }
    let listed = axWindowsRead(app)
    guard listed.read == .success || listed.read == .noValue else {
        return ["ok": false, "code": "read-failed", "error": "the app gave no window list: \(axErrorName(listed.read))"]
    }
    guard let screen = callScreenWindows() else {
        return ["ok": false, "code": "read-failed", "error": "the window server gave no window list"]
    }

    var windows: [[String: Any]] = []
    var ids: [Int] = []
    var states: [String] = []
    var url: String?
    var nodes = 0
    var cut: CallTreeCut?
    for window in listed.windows {
        let id = nativeAXWindowID(window)
        if let only = request.windowIDs, !(id.map(only.contains) ?? false) { continue }
        // Never 0, which would mean the default and not "no time left".
        limitCallAnswers(max(0.1, deadline - ProcessInfo.processInfo.systemUptime))
        var page: String?
        var walk = CallTreeWalk<AXUIElement>(
            maxNodes: max(0, request.maxNodes - nodes), maxDepth: request.maxDepth,
            expired: { ProcessInfo.processInfo.systemUptime >= deadline }, read: readCallElement,
            enters: { element, read, inPage in
                guard let wanted = request.webURL else { return .enter }
                var address: String?
                let entry = callPageEntry(role: read.role, inPage: inPage, wanted: wanted) {
                    var value: CFTypeRef?
                    let status = AXUIElementCopyAttributeValue(element, "AXURL" as CFString, &value)
                    let answer = callPageAddress(status: status, value: value)
                    if case .url(let text) = answer { address = text }
                    return answer
                }
                if entry == .enterScope { page = page ?? address }
                return entry
            })
        let tree = walk.node(window)
        nodes += walk.nodes
        cut = walk.cut ?? cut
        if !callWindowBelongs(webURL: request.webURL, page: page) { continue }
        guard let tree else { continue }
        url = page ?? url
        windows.append(tree)
        ids.append(Int(id ?? 0))
        states.append((id.map { callWindowState($0, in: screen) } ?? .hidden).rawValue)
    }
    var answer: [String: Any] = ["ok": true, "bundleId": running.bundleIdentifier ?? "", "pid": Int(request.pid),
                                 "complete": cut == nil, "windows": windows, "windowIds": ids, "windowStates": states,
                                 "nodes": nodes, "ms": Int(((ProcessInfo.processInfo.systemUptime - started) * 1000).rounded())]
    if let cut { answer["cut"] = cut.rawValue }
    if let url { answer["url"] = url }
    return answer
}

private func callTreeRequest(_ row: [String: Any]) -> CallTreeRequest? {
    guard let pid = row["pid"] as? Int, pid > 0, let exact = pid_t(exactly: pid) else { return nil }
    var request = CallTreeRequest(pid: exact)
    request.webURL = row["webUrl"] as? String
    request.windowIDs = (row["windowIds"] as? [Int]).map { Set($0.compactMap { CGWindowID(exactly: $0) }) }
    if let nodes = row["maxNodes"] as? Int { request.maxNodes = max(1, nodes) }
    if let depth = row["maxDepth"] as? Int { request.maxDepth = max(1, depth) }
    if let timeout = row["timeoutMs"] as? Int { request.timeoutMs = min(max(10, timeout), 60_000) }
    return request
}

/// `call-tree --pid N` prints one tree. `call-tree --serve` answers one JSON line for each JSON line on stdin until it
/// closes, so a recording that reads once a second does not start a process each time.
func cmdCallTree() {
    guard args.contains("--serve") else {
        guard let raw = argValue("--pid"), let pid = Int(raw) else { errorExit("--pid <pid> required (or --serve)") }
        var row: [String: Any] = ["pid": pid]
        row["webUrl"] = argValue("--web-url")
        for (flag, key) in [("--max-nodes", "maxNodes"), ("--max-depth", "maxDepth"), ("--timeout-ms", "timeoutMs")] {
            guard let text = argValue(flag) else { continue }
            guard let number = Int(text), number > 0 else { errorExit("\(flag) takes a whole number above 0") }
            row[key] = number
        }
        guard let request = callTreeRequest(row) else { errorExit("no process can have the pid \(raw)") }
        let answer = readCallTree(request)
        jsonOutput(answer)
        exit(answer["ok"] as? Bool == true ? 0 : 1)
    }

    setvbuf(stdout, nil, _IOLBF, 0)
    while let line = readLine() {
        autoreleasepool {
            guard let row = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] else {
                jsonOutput(["ok": false, "code": "invalid-argument", "error": "not a JSON object"])
                return
            }
            switch row["cmd"] as? String {
            case "inputs": jsonOutput(readAudioInputs())
            case "tree":
                guard let request = callTreeRequest(row) else {
                    jsonOutput(["ok": false, "code": "invalid-argument", "error": "tree needs a pid"])
                    return
                }
                jsonOutput(readCallTree(request))
            default: jsonOutput(["ok": false, "code": "invalid-argument", "error": "cmd is tree or inputs"])
            }
        }
    }
}
