import ApplicationServices
import Foundation

public enum TitleMatch: Equatable {
    case found(Int)
    case missing
    case several(Int)
}

/// Case, accents, spaces and the dots at the end do not tell two menu items apart: "Export…" is "export...".
public func comparableTitle(_ title: String) -> String {
    var text = title.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
        .components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
    for dots in ["…", "..."] where text.hasSuffix(dots) {
        text = String(text.dropLast(dots.count)).trimmingCharacters(in: .whitespaces)
    }
    return text
}

/// The one title that `wanted` names: written the same way, else the same after `comparableTitle`.
public func matchTitle(_ wanted: String, in titles: [String]) -> TitleMatch {
    for same in [{ $0 == wanted }, { comparableTitle($0) == comparableTitle(wanted) }] as [(String) -> Bool] {
        let found = titles.indices.filter { !titles[$0].isEmpty && same(titles[$0]) }
        if found.count == 1 { return .found(found[0]) }
        if found.count > 1 { return .several(found.count) }
    }
    return .missing
}

/// The items written exactly as `wanted`, else all of them: a title that only compares the same never competes with
/// the exact one.
public func exactFirst<Item>(_ found: [Item], named wanted: String, title: (Item) -> String) -> [Item] {
    let exact = found.filter { title($0) == wanted }
    return exact.isEmpty ? found : exact
}

/// The part of a scroll area chain that `frame` may draw in, after an element of `role`. A scroll area whose place
/// nobody can read shows nothing: what lies in it may be scrolled away.
public func reactionClip(_ clip: CGRect, role: String?, frame: CGRect?) -> CGRect {
    guard role == "AXScrollArea" else { return clip }
    return frame.map(clip.intersection) ?? .null
}

/// Whether a person can see any of an element: it has a size, its scroll areas do not cut all of it away, and some of
/// it lies on a display.
public func isOnView(_ frame: CGRect?, clip: CGRect, displays: [CGRect] = [.infinite]) -> Bool {
    guard let frame, frame.width > 0, frame.height > 0 else { return false }
    let shown = frame.intersection(clip)
    guard !shown.isNull, shown.width > 0, shown.height > 0 else { return false }
    return displays.contains { display in
        let part = shown.intersection(display)
        return !part.isNull && part.width > 0 && part.height > 0
    }
}

/// Whether what an element says can be read. A label shows its whole value to the reader, so all of it must be in view:
/// of "Pending\nReady" the person may see only the first line. A control may be cut and is still there to press.
public func isReadable(role: String?, frame: CGRect?, clip: CGRect, displays: [CGRect] = [.infinite]) -> Bool {
    guard isOnView(frame, clip: clip, displays: displays), let frame else { return false }
    guard role == "AXStaticText" else { return true }
    // A frame may stick out by a fraction of a point.
    guard clip.insetBy(dx: -1, dy: -1).contains(frame) else { return false }
    let covered = displays.reduce(0) { sum, display in
        let part = frame.intersection(display)
        return part.isNull ? sum : sum + Double(part.width) * Double(part.height)
    }
    return covered >= Double(frame.width) * Double(frame.height) - Double(max(frame.width, frame.height))
}

public enum PressOutcome: Equatable {
    case returned(AXError)
    /// The press did not return, and a window or a sheet is there that was not there before.
    case opened
}

/// A press without waiting for a dialog. An app that runs a dialog inside its action answers the press only when
/// the dialog closes, so after `patience` a new window counts as the answer. `perform` keeps its own AX timeout.
public func pressWatching(perform: @escaping () -> AXError, patience: TimeInterval = 0.12, slice: TimeInterval = 0.04,
                          limit: TimeInterval = 2.5, opened: () -> Bool) -> PressOutcome {
    let box = AXResultBox()
    let returned = DispatchSemaphore(value: 0)
    Thread {
        box.set(perform())
        returned.signal()
    }.start()
    let end = Date().addingTimeInterval(limit)
    var wait = patience
    while returned.wait(timeout: .now() + wait) == .timedOut {
        if opened() { return .opened }
        if Date() >= end { return .returned(.cannotComplete) }
        wait = slice
    }
    let result = box.get() ?? .failure
    return result == .cannotComplete && opened() ? .opened : .returned(result)
}

/// What a prepared reaction compares in one element of the window.
public struct ReactionElement: Equatable {
    public let label: String
    public let text: String
    public let enabled: Bool
    public let onView: Bool
    public let role: String
    public let identifier: String
    /// The element that the caller checked. True for every element when it named none.
    public let isChecked: Bool

    public init(label: String, text: String, enabled: Bool, onView: Bool = true, role: String = "", identifier: String = "",
                isChecked: Bool = true) {
        self.isChecked = isChecked
        self.role = role
        self.identifier = identifier
        self.label = label
        self.text = text
        self.enabled = enabled
        self.onView = onView
    }
}

/// What a prepared reaction does after one look at the window.
public enum ReactionChoice: Equatable {
    case wait
    case press(Int)
    /// Another element took the place of the one that the caller checked. Nothing is pressed.
    case replaced
    case several(Int)
}

/// `react <ms> --when <text> --label <name> [--role <role> [--identifier <id>] [--element <n>]]`: press the control `name`
/// as soon as `text` is in the window. With a role, only a control of that role and identifier (none: no identifier) is
/// pressed. With an element of the last observation, only that very element.
public struct ReactionRequest: Equatable {
    public let milliseconds: Int
    public let when: String
    public let label: String
    public let role: String?
    public let identifier: String
    public let element: Int?

    public init?(_ argv: [String]) {
        guard [5, 7, 9, 11].contains(argv.count), let ms = Int(argv[0]), (1...5000).contains(ms),
              let when = Self.value("--when", argv), let label = Self.value("--label", argv) else { return nil }
        let role = Self.value("--role", argv)
        let identifier = Self.value("--identifier", argv)
        let index = Self.value("--element", argv)
        // Every pair of arguments is one of the known flags, and an identifier or an element never comes without its role.
        guard argv.count == 5 + [role, identifier, index].compactMap({ $0 }).count * 2, role != nil || (identifier == nil && index == nil),
              index == nil || Int(index ?? "").map({ $0 >= 0 }) == true else { return nil }
        element = index.flatMap { Int($0) }
        milliseconds = ms
        self.when = when
        self.label = label
        self.role = role
        self.identifier = identifier ?? ""
    }

    private static func value(_ flag: String, _ argv: [String]) -> String? {
        guard let at = argv.firstIndex(of: flag), at % 2 == 1, argv.indices.contains(at + 1),
              !comparableTitle(argv[at + 1]).isEmpty else { return nil }
        return argv[at + 1]
    }

    /// The text counts wherever a person reads it: in a label, a value or the name of the control itself.
    public func isTriggered(by element: ReactionElement) -> Bool {
        guard element.onView else { return false }
        let wanted = comparableTitle(when)
        return [element.label, element.text].contains { comparableTitle($0).contains(wanted) }
    }

    /// Positions of the controls to press, by the exact name first.
    public func targets(in elements: [ReactionElement]) -> [Int] {
        let named = elements.indices.filter {
            elements[$0].onView && comparableTitle(elements[$0].label) == comparableTitle(label)
                && (role == nil || (elements[$0].role == role && elements[$0].identifier == identifier))
        }
        return exactFirst(named, named: label) { elements[$0].label }
    }

    /// `canPress` asks the app, so it is called only for a control that fits.
    public func choose(in elements: [ReactionElement], canPress: (Int) -> Bool) -> ReactionChoice {
        guard elements.contains(where: isTriggered) else { return .wait }
        let targets = targets(in: elements).filter { elements[$0].enabled && canPress($0) }
        guard targets.count < 2 else { return .several(targets.count) }
        guard let target = targets.first else { return .wait }
        return elements[target].isChecked ? .press(target) : .replaced
    }
}
