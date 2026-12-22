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

    public init(label: String, text: String, enabled: Bool) {
        self.label = label
        self.text = text
        self.enabled = enabled
    }
}

/// `react <ms> --when <text> --label <name>`: press the control `name` as soon as `text` is in the window.
public struct ReactionRequest: Equatable {
    public let milliseconds: Int
    public let when: String
    public let label: String

    public init?(_ argv: [String]) {
        guard argv.count == 5, let ms = Int(argv[0]), (1...5000).contains(ms),
              let when = Self.value("--when", argv), let label = Self.value("--label", argv) else { return nil }
        milliseconds = ms
        self.when = when
        self.label = label
    }

    private static func value(_ flag: String, _ argv: [String]) -> String? {
        guard let at = argv.firstIndex(of: flag), at % 2 == 1, argv.indices.contains(at + 1),
              !comparableTitle(argv[at + 1]).isEmpty else { return nil }
        return argv[at + 1]
    }

    /// The text counts wherever a person reads it: in a label, a value or the name of the control itself.
    public func isTriggered(by element: ReactionElement) -> Bool {
        let wanted = comparableTitle(when)
        return [element.label, element.text].contains { comparableTitle($0).contains(wanted) }
    }

    /// Positions of the controls to press, by the exact name first.
    public func targets(in elements: [ReactionElement]) -> [Int] {
        let exact = elements.indices.filter { elements[$0].label == label }
        return exact.isEmpty ? elements.indices.filter { comparableTitle(elements[$0].label) == comparableTitle(label) } : exact
    }
}
