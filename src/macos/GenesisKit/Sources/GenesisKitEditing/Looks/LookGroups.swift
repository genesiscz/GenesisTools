import Foundation

/// A part of a line on the page: one control, or a few that belong together.
enum LookPart: Equatable {
    case value(String)
    /// Colours to click, and "Plain" or two colours: the second one with its angle stands under them.
    case paint(String)
    /// Colours to click.
    case colors(String)
    /// Only the second colour with its angle, for a part whose first colour stands elsewhere.
    case second(String)
    /// One colour that opens its card.
    case swatch(String)
    /// A choice that also takes the whole part away: "None" removes `path`, any other sets `path.key`. A menu, or keys beside
    /// each other when it has the line for itself.
    case orNone(String, key: String, none: String, isWide: Bool = false)
    /// Ready kinds of a part, with "None".
    case kinds(String)
    /// A part that is there or not.
    case onOff(String)
    /// How many there are of a list: "None", "1 line", "2 lines".
    case count(String, most: Int, words: String)
    case speakers

    /// The fields that this part changes.
    func fields(_ look: LookValue) -> [String] {
        switch self {
        case .value(let path), .swatch(let path), .colors(let path): [path]
        case .paint(let path): ["color", "to", "angle"].map { "\(path).\($0)" }
        case .second(let path): ["\(path).to", "\(path).angle"]
        case .orNone(let path, let key, _, _): ["\(path).\(key)"]
        case .kinds(let path): LookKind.of(path).fields.map { "\(path).\($0)" }
        case .count, .onOff: []
        case .speakers: (look["speakers"]?.list ?? []).indices.map { "speakers.\($0)" }
        }
    }

    func part(of look: LookValue, unlike style: LookValue) -> String? {
        switch self {
        case .onOff(let path): (look[path] == nil) != (style[path] == nil) ? path : nil
        case .count(let path, _, _): (look[path]?.list?.count ?? 0) != (style[path]?.list?.count ?? 0) ? path : nil
        default: nil
        }
    }
}

/// One line of the page: its name, its controls, and the finer values behind its name.
struct LookLine: Identifiable, Equatable {
    /// `elementSize`: the rows that the editor gives for `LookPlace.size`.
    enum Form: Equatable { case line, slider, numbers(Int), flags, elementSize }

    let title: String
    var form = Form.line
    /// The part of the look that this line is about, for the question why it cannot be changed: "said.box".
    var about: String
    var parts: [LookPart]
    var more: [LookLine] = []

    var id: String { "\(title)|\(about)" }

    func fields(_ look: LookValue) -> [String] { parts.flatMap { $0.fields(look) } + more.flatMap { $0.fields(look) } }

    /// The parts that only one of the two has, or has another number of. No field of the look says it.
    func parts(of look: LookValue, unlike style: LookValue) -> [String] {
        parts.compactMap { $0.part(of: look, unlike: style) } + more.flatMap { $0.parts(of: look, unlike: style) }
    }
}

struct LookGroup: Identifiable, Equatable {
    let title: String
    var lines: [LookLine]
    /// Where the rows of the element itself stand in this group.
    var own: LookPlace?

    var id: String { title }
}

/// Ready kinds of a part whose numbers say nothing to a person at first: a shadow, a glow.
struct LookKind: Equatable {
    let id: String
    let title: String
    /// What it sets in the part; the rest stays as it is.
    let values: [String: LookValue]

    static func of(_ path: String) -> (list: [LookKind], fields: [String], now: (LookValue) -> String) {
        if path == "shadow" {
            return ([.init(id: "soft", title: "Soft", values: ["solid": false, "blur": 0.15]), .init(id: "hard", title: "Hard", values: ["solid": false, "blur": 0]),
                     .init(id: "block", title: "Block", values: ["solid": true, "blur": 0])], ["solid"],
                    { $0["solid"]?.flag == true ? "block" : ($0["blur"]?.number ?? 0) < 0.02 ? "hard" : "soft" })
        }
        return ([.init(id: "thin", title: "Thin", values: ["size": 0.12]), .init(id: "soft", title: "Soft", values: ["size": 0.3]), .init(id: "wide", title: "Wide", values: ["size": 0.6])],
                ["size"], { let size = $0["size"]?.number ?? 0; return size < 0.2 ? "thin" : size < 0.45 ? "soft" : "wide" })
    }
}

extension LookUse {
    /// The parts of a look that do nothing in this use, with the reason. A test asks that everything else has its control.
    var leftOut: [String: String] {
        switch self {
        case .caption: ["rows": "a caption has no lines that somebody typed"]
        case .text, .note: ["speakers": "only captions know who speaks", "shout": "only captions know what is shouted"]
        }
    }

    /// The page of this use for a look: a part that the look does not have shows only how to add it. What a person changes
    /// most stands on the page, and the finer values of a line are behind its name.
    ///
    /// `hasSize`: the element has a size of its own, which takes the slider. The one of the look is then a number.
    func groups(_ look: LookValue, hasSize: Bool = false) -> [LookGroup] {
        let letters = Self.letters(hasSize: hasSize)
        return switch self {
        case .caption: [letters, LookGroup(title: "Colour", lines: colours(look) + glowAndBox(look)), said(look), moves(look), place]
        case .text: [letters, LookGroup(title: "Colour", lines: colours(look), own: .word), LookGroup(title: "Glow and box", lines: glowAndBox(look)), Self.rows(look), moves(look), place, said(look)]
        case .note: [Self.plate(look), Self.bar(look), letters, Self.rows(look), moves(look), place, LookGroup(title: "Colour", lines: colours(look) + [Self.glow(look)], own: .word), said(look)]
        }
    }

    private static func letters(hasSize: Bool) -> LookGroup {
        LookGroup(title: "Letters", lines: [
            LookLine(title: "Font", about: "type.font", parts: [.value("type.font"), .value("type.italic")]),
            LookLine(title: "Capitals", about: "type.case", parts: [.value("type.case")]),
            hasSize ? LookLine(title: "Size", form: .elementSize, about: "size", parts: []) : LookLine(title: "Size", form: .slider, about: "type.size", parts: [.value("type.size")]),
            numbers("Numbers", "type", ["type.weight", "type.spacing", "type.line", "type.slant", "card.turn"] + (hasSize ? ["type.size"] : [])),
        ], own: .letters)
    }

    /// The letters, the one word that is marked, the outlines and the shadow.
    private func colours(_ look: LookValue) -> [LookLine] {
        let outlines = look["outline"]?.list?.count ?? 0
        let speakers = LookLine(title: "Each speaker", about: "speakers", parts: [.speakers, .count("speakers", most: 6, words: "colour")])
        let marked = Self.word("One word", "accent", ["accent.size", "accent.turn"], more: [Self.box("Its box", "accent.box", look)])
        return [LookLine(title: "Letters", about: "fill", parts: [.paint("fill")], more: self == .caption ? [speakers] : [])] + (self == .caption ? [] : [marked])
            + (0..<max(1, outlines)).map { place in
                let parts: [LookPart] = place < outlines ? [.swatch("outline.\(place).color"), .value("outline.\(place).width")] : []
                return LookLine(title: ["Outline", "Second line", "Third line"][min(2, place)], about: "outline", parts: parts + (place == 0 ? [.count("outline", most: 3, words: "line")] : []))
            } + [Self.shadow(look)]
    }

    /// The colour of a word with its numbers.
    private static func word(_ title: String, _ at: String, _ numbers: [String], more: [LookLine]) -> LookLine {
        LookLine(title: title, about: at, parts: [.swatch("\(at).fill.color")] + numbers.map(LookPart.value), more: [LookLine(title: "Second colour", about: "\(at).fill", parts: [.second("\(at).fill")])] + more)
    }

    private static func shadow(_ look: LookValue) -> LookLine {
        guard look["shadow"] != nil else { return LookLine(title: "Shadow", about: "shadow", parts: [.kinds("shadow")]) }
        return LookLine(title: "Shadow", about: "shadow", parts: [.swatch("shadow.color"), .value("shadow.x"), .value("shadow.y"), .kinds("shadow")],
                        more: [numbers("Shadow numbers", "shadow", ["shadow.opacity", "shadow.blur"], columns: 2)])
    }

    private static func glow(_ look: LookValue) -> LookLine {
        guard look["glow"] != nil else { return LookLine(title: "Glow", about: "glow", parts: [.kinds("glow")]) }
        return LookLine(title: "Glow", about: "glow", parts: [.swatch("glow.color"), .value("glow.strength"), .kinds("glow")],
                        more: [numbers("Glow numbers", "glow", ["glow.size"], columns: 2)])
    }

    /// A box with its shape, its colour and how strong it is, and the rest behind its name.
    private static func box(_ title: String, _ at: String, _ look: LookValue, first: [LookLine] = [], last: [LookLine] = []) -> LookLine {
        let shape = LookPart.orNone(at, key: "shape", none: "None")
        guard look[at] != nil else { return LookLine(title: title, about: at, parts: [shape]) }
        return LookLine(title: title, about: at, parts: [shape, .swatch("\(at).color"), .value("\(at).opacity")],
                        more: first + [room(at), LookLine(title: "Second colour", about: at, parts: [.second(at)]), edge(at, look)] + last)
    }

    private static func room(_ at: String) -> LookLine { numbers("Room", at, ["\(at).radius", "\(at).padX", "\(at).padY"]) }

    private static func edge(_ at: String, _ look: LookValue) -> LookLine {
        let has = look["\(at).edge"] != nil
        return LookLine(title: "Edge", about: "\(at).edge", parts: (has ? [.swatch("\(at).edge.color"), .value("\(at).edge.width")] : []) + [.onOff("\(at).edge")])
    }

    private func glowAndBox(_ look: LookValue) -> [LookLine] {
        let side = LookPart.orNone("box.bar", key: "side", none: "None"), plate = Self.plateMoves(look, "box")
        let bar = look["box.bar"] == nil ? LookLine(title: "Bar", about: "box.bar", parts: [side])
            : LookLine(title: "Bar", about: "box.bar", parts: [side, .swatch("box.bar.color"), .value("box.bar.width")], more: [Self.numbers("Bar numbers", "box.bar", ["box.bar.inset"], columns: 2)])
        let isCaption = self == .caption, moves = [plate.come, plate.numbers, plate.leave].compactMap { $0 }
        return [Self.glow(look), Self.box("Box", "box", look, first: [Self.around], last: (isCaption ? [bar] : []) + moves)] + (isCaption ? [] : [bar])
    }

    private static let around = LookLine(title: "Around", about: "box.around", parts: [.value("box.around")])

    /// The plate of a note is its box, and it stands first.
    private static func plate(_ look: LookValue) -> LookGroup {
        guard look["box"] != nil else { return LookGroup(title: "Plate", lines: [box("Shape", "box", look)]) }
        return LookGroup(title: "Plate", lines: [
            LookLine(title: "Colour", about: "box", parts: [.colors("box.color"), .value("box.opacity")]), room("box"),
            LookLine(title: "Shape", about: "box", parts: [.orNone("box", key: "shape", none: "None")],
                     more: [around, LookLine(title: "Second colour", about: "box", parts: [.second("box")]), edge("box", look)]),
        ])
    }

    private static func bar(_ look: LookValue) -> LookGroup {
        let side = LookLine(title: "Side", about: "box.bar", parts: [.orNone("box.bar", key: "side", none: "None", isWide: true)])
        guard look["box.bar"] != nil else { return LookGroup(title: "Bar", lines: [side]) }
        return LookGroup(title: "Bar", lines: [LookLine(title: "Colour", about: "box.bar", parts: [.colors("box.bar.color")]),
                                               numbers("Bar numbers", "box.bar", ["box.bar.width", "box.bar.inset"], columns: 2), side])
    }

    private static func rows(_ look: LookValue) -> LookGroup {
        let count = look["rows"]?.list?.count ?? 0
        return LookGroup(title: "Rows", lines: [LookLine(title: "Lines of their own", about: "rows", parts: [.count("rows", most: 4, words: "line")])] + (0..<count).map { row in
            let at = "rows.\(row)", hasBox = look["\(at).box"] != nil
            return LookLine(title: "Line \(row + 1)", about: at, parts: [.value("\(at).font"), .value("\(at).size"), .swatch("\(at).fill.color")], more: [
                LookLine(title: "Capitals", about: at, parts: [.value("\(at).case")]), numbers("Row numbers", at, ["\(at).weight", "\(at).opacity"], columns: 2),
                LookLine(title: "Second colour", about: "\(at).fill", parts: [.second("\(at).fill")]),
                LookLine(title: "Behind it", about: at, parts: (hasBox ? [.swatch("\(at).box.color"), .value("\(at).box.opacity")] : []) + [.onOff("\(at).box")]),
            ] + (hasBox ? [LookLine(title: "Second colour behind it", about: "\(at).box", parts: [.second("\(at).box")])] : []))
        })
    }

    private func said(_ look: LookValue) -> LookGroup {
        let ways = [LookLine(title: "Colour ways", form: .flags, about: "said", parts: [.value("said.along"), .value("said.keep")]), Self.numbers("Said numbers", "said", ["said.lift", "said.before"], columns: 2)]
        let glide = look["said.box"] == nil ? [] : [LookLine(title: "Box ways", form: .flags, about: "said.box", parts: [.value("said.glide")])]
        let lines = [
            LookLine(title: "Colour", about: "said", parts: [.paint("said.fill")], more: ways), LookLine(title: "Larger", form: .slider, about: "said", parts: [.value("said.size")]),
            Self.box("Its box", "said.box", look, first: glide),
        ]
        guard self == .caption else { return LookGroup(title: "The word he says", lines: lines) }
        return LookGroup(title: "The word he says", lines: lines + [
            Self.word("Loud words", "shout", ["shout.size", "shout.shake"], more: []),
            Self.word("Marked word", "accent", ["accent.size", "accent.turn"], more: [Self.box("Its box", "accent.box", look)]),
        ], own: .word)
    }

    /// How a box comes and leaves apart from its letters, its bar first.
    private static func plateMoves(_ look: LookValue, _ name: String) -> (come: LookLine, numbers: LookLine?, leave: LookLine) {
        let comes = look["box.come"] != nil, leaves = look["box.leave"] != nil
        return (LookLine(title: "The \(name) comes", about: "box.come", parts: [.orNone("box.come", key: "how", none: "With the letters")] + (comes ? [.value("box.come.ms")] : [])),
                comes ? numbers("Plate numbers", "box.come", ["box.come.barMs", "box.come.leadMs"], columns: 2) : nil,
                LookLine(title: "The \(name) leaves", about: "box.leave", parts: [.orNone("box.leave", key: "how", none: "With the letters")] + (leaves ? [.value("box.leave.ms")] : [])))
    }

    private func moves(_ look: LookValue) -> LookGroup {
        let words = LookLine(title: "Words", about: "show", parts: [.value("show")])
        let come = LookLine(title: "Comes in", about: "come", parts: [.value("come.how"), .value("come.by"), .value("come.ms")], more: [Self.numbers("Come numbers", "come", ["come.gapMs", "come.spring"], columns: 2), words])
        let stay = LookLine(title: "Stays", about: "stay", parts: [.orNone("stay", key: "how", none: "Still")] + (look["stay"] == nil ? [] : [.value("stay.size"), .value("stay.ms")]))
        let leave = LookLine(title: "Leaves", about: "leave", parts: [.value("leave.how"), .value("leave.ms")])
        guard self == .note, look["box"] != nil else { return LookGroup(title: self == .caption ? "Moves" : "Time and moves", lines: [come, stay, leave], own: .time) }
        // The plate of a note comes before its letters and leaves after them, and the lines stand in that order.
        let plate = Self.plateMoves(look, "plate")
        return LookGroup(title: "Time and moves", lines: [plate.come] + (plate.numbers.map { [$0] } ?? []) + [come, stay, leave, plate.leave], own: .time)
    }

    private var place: LookGroup {
        LookGroup(title: "Place", lines: [Self.numbers("Cards", "card", ["card.words", "card.letters", "card.lines"]),
                                          LookLine(title: "Card ways", form: .flags, about: "card", parts: [.value("card.stack")])], own: .place)
    }

    private static func numbers(_ title: String, _ about: String, _ paths: [String], columns: Int = 3) -> LookLine {
        LookLine(title: title, form: .numbers(columns), about: about, parts: paths.map(LookPart.value))
    }
}
