import SwiftUI

/// What the controls of the page do to the look: it turns one value into one change. What a control shows is the look as the
/// page read it, so a line draws again only when its own values change; what it writes goes into the look of that moment.
@MainActor
struct LookHand {
    let shelf: any StyleShelf
    let look: LookValue
    let style: LookStyle?

    init(shelf: any StyleShelf) {
        self.shelf = shelf
        look = shelf.look ?? .group([:])
        style = shelf.chosenStyle
    }

    /// What a control shows; a value that the look does not say counts as the one of the letters.
    func value(_ path: String) -> LookValue? { LookReason.shown(path, in: look) }

    /// Why a control is off: the editor's reason first, then the one of the look itself.
    func why(_ path: String) -> String? { refusal(path) ?? LookReason.of(path, in: look) }

    /// The editor's reason alone, for the path or for a part that holds it. Such a value is not written.
    func refusal(_ path: String) -> String? {
        var steps = path.split(separator: ".").map(String.init)
        while !steps.isEmpty {
            if let why = shelf.why(steps.joined(separator: ".")) { return why }
            steps.removeLast()
        }
        return nil
    }

    func set(_ path: String, to value: LookValue?, isHeld: Bool = false) {
        guard refusal(path) == nil else { return }
        var now = shelf.look ?? look
        // Who asks for a bar wants the bar: the box that carries it is there and not seen.
        if path.hasPrefix("box.bar"), now["box"] == nil, value != nil { now = now.setting("box.opacity", to: 0) }
        shelf.change(LookChange(path: path, value: value, look: now.setting(path, to: value), name: Self.name(path), isHeld: isHeld))
    }

    /// Several values of one part in one step: a ready kind of a shadow.
    func set(_ path: String, values: [String: LookValue]) {
        guard refusal(path) == nil, values.keys.allSatisfy({ refusal("\(path).\($0)") == nil }) else { return }
        let next = values.sorted { $0.key < $1.key }.reduce(shelf.look ?? look) { $0.setting("\(path).\($1.key)", to: $1.value) }
        shelf.change(LookChange(path: path, value: next[path], look: next, name: Self.name(path), isHeld: false))
    }

    /// The number of a field with the words and the steps that its unit has.
    func number(_ path: String) -> (number: InspectorRow.Number, unit: LookField.Unit, step: Double)? {
        guard case .number(let range, let step, let fine, let unit)? = LookField[path]?.kind else { return nil }
        var number = InspectorRow.Number(value(path)?.number ?? range.lowerBound, in: range, step: fine, words: unit.words, move: { set(path, to: .number($0), isHeld: true) },
                                         settle: { set(path, to: .number($0)) })
        number.shownTimes = unit.times
        return (number, unit, step)
    }

    /// Everything that the controls of a line show.
    func seen(_ line: LookLine) -> LookSeen {
        let paths = line.fields(look)
        return LookSeen(values: paths.map(value) + [look[line.about]], whys: paths.map(why) + [why(line.about)], changed: changed(line), style: style?.id, colors: shelf.colors)
    }

    /// What Undo calls a change.
    nonisolated static func name(_ path: String) -> String {
        if let says = LookField[path]?.says { return says }
        return parts[LookField.key(path)] ?? "Look"
    }

    private nonisolated static let parts = [
        "type": "Letters", "fill": "Colour of the letters", "card": "Words that stand together", "said": "The word that is said", "accent": "Marked word", "shout": "Loud words",
        "come": "How it comes in", "leave": "How it leaves", "outline": "Outline", "outline.#": "Outline", "shadow": "Shadow", "glow": "Glow", "box": "Box", "box.bar": "Bar", "box.edge": "Edge", "said.box": "Box of the word he says",
        "accent.box": "Box of the marked word", "said.box.edge": "Edge", "accent.box.edge": "Edge", "rows": "Lines of their own", "rows.#": "Lines of their own", "rows.#.box": "Box behind the line",
        "said.fill": "Colour of the word he says", "accent.fill": "Colour of the marked word", "shout.fill": "Colour of a loud word", "stay": "What it does while it stands",
        "box.come": "How the box comes in", "box.leave": "How the box leaves", "speakers": "Colours of the speakers", "rows.#.fill": "Colour of this line",
    ]
}

struct LookSeen: Equatable {
    let values: [LookValue?]
    let whys: [String?]
    let changed: [String]
    let style: String?
    let colors: [String]
}

/// The lines of the page that show every value, kept for the next time.
@MainActor
@Observable
final class LookOpened {
    static let shared = LookOpened(.standard)
    private static let key = "editing.look.opened"
    @ObservationIgnored private let defaults: UserDefaults
    var lines: Set<String> { didSet { defaults.set(lines.sorted(), forKey: Self.key) } }

    init(_ defaults: UserDefaults) {
        self.defaults = defaults
        lines = Set(defaults.stringArray(forKey: Self.key) ?? [])
    }
}

/// Waits for the end of a move that has no end of its own, as with an arrow key or the colour panel: a pause counts as the end.
@MainActor
final class LookPause {
    private var rest: Task<Void, Never>?
    private var waits: (() -> Void)?
    private let wait: Duration

    init(_ wait: Duration = .milliseconds(600)) { self.wait = wait }

    func after(_ end: @escaping () -> Void) {
        rest?.cancel()
        waits = end
        rest = Task { [weak self, wait] in
            try? await Task.sleep(for: wait)
            if !Task.isCancelled { self?.now() }
        }
    }

    /// Something newer was chosen: what waits is forgotten.
    func drop() {
        rest?.cancel()
        waits = nil
    }

    /// The end is here: the key went up, or the page closes.
    func now() {
        rest?.cancel()
        let end = waits
        waits = nil
        end?()
    }
}
