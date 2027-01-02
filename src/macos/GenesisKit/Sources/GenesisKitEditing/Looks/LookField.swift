import Foundation

/// One value of a text look: where it stands, how a person calls it, and what it can be. The table is the twin of
/// `textLookSchema` (src/utils/recording-editor/text-look.ts); a test holds it to the fields that the engine writes down.
public struct LookField: Identifiable, Sendable {
    public struct Option: Identifiable, Equatable, Sendable {
        public let id: String
        public let title: String
    }

    /// How a number reads.
    public enum Unit: Sendable, Equatable {
        /// A share or a multiple: 0.72 is 72 %.
        case percent
        /// A share of the letters' size: 0.12 is 12 % of them.
        case letters
        case degrees
        case ms
        case plain
        /// A count, where 0 is no limit.
        case limit
    }

    public enum Kind: Sendable {
        /// `step` is one press of an arrow key; what is typed counts to `fine`.
        case number(ClosedRange<Double>, step: Double, fine: Double, Unit)
        case choice([Option])
        case flag
        case color
        case font
    }

    /// "outline.#.width": # stands for a place in a list.
    public let path: String
    /// The short name in its box.
    public let title: String
    /// The whole name, for the tooltip, for VoiceOver and for Undo.
    public let says: String
    public let kind: Kind
    /// A look can be without it, and then the value of the letters counts.
    public let isOptional: Bool

    public var id: String { path }

    /// The path with # for each place in a list: "outline.2.width" is "outline.#.width".
    public static func key(_ path: String) -> String { path.split(separator: ".").map { Int($0) == nil ? String($0) : "#" }.joined(separator: ".") }

    public static subscript(_ path: String) -> LookField? { places[key(path)] }

    /// What Undo calls a change from one look to another: the value that differs, or that it is another style.
    public static func changeName(from old: LookValue, to new: LookValue) -> String {
        let differ = Set(leaves(old)).symmetricDifference(leaves(new)).map(\.path)
        let paths = Set(differ).filter { !$0.hasPrefix("from.") && $0 != "title" }
        if Set(differ).contains("from.style") { return "Style" }
        guard let path = paths.first else { return "Look" }
        if paths.count == 1 { return LookHand.name(path) }
        // A part that came or went, or a ready kind of it: all its values have one parent.
        let parts = paths.map { $0.split(separator: ".").first.map(String.init) ?? $0 }
        return Set(parts).count == 1 ? LookHand.name(parts[0]) : "Look"
    }

    private struct Leaf: Hashable { let path: String, value: String }

    private static func leaves(_ value: LookValue, at path: String = "") -> [Leaf] {
        let under = { (name: String) in path.isEmpty ? name : "\(path).\(name)" }
        switch value {
        case .group(let fields): return fields.flatMap { leaves($0.value, at: under($0.key)) }
        case .list(let items): return items.enumerated().flatMap { leaves($1, at: under(String($0))) }
        case .none: return []
        case .flag, .number, .text: return [Leaf(path: path, value: "\(value)")]
        }
    }

    private static let places = Dictionary(uniqueKeysWithValues: all.map { ($0.path, $0) })
}

public extension LookField {
    static let cases = options("typed:As typed", "upper:Capitals", "lower:Small letters")
    static let shapes = options("square:Square", "round:Round", "pill:Pill", "marker:Marker", "paper:Paper", "bubble:Bubble", "underline:Underline")
    static let plateWays = options("none:At once", "fade:Fades", "wipe:Wipes", "grow:Grows")
    static let leaveWays = options("none:At once", "fade:Fades", "pop:Pops", "rise:Rises", "drop:Drops", "slide:Slides", "zoom:Zooms", "blur:Blurs")

    /// What a look has and no control changes, with the reason.
    static let named: [String: String] = [
        "title": "the name of the style, given when it is saved", "from.style": "written when a style is chosen", "from.revision": "written when a style is chosen",
        "type.loud": "chosen as the capitals of a clip's captions: whether its loud words are put into capitals",
    ]

    /// A number without its name says with a sign which way it goes.
    static let arrows = ["shadow.x": "→", "shadow.y": "↓", "shout.shake": "↔"]

    static let all: [LookField] = [
        .init("type.font", "Font", "Font", .font),
        number("type.weight", "Weight", "Weight of the letters", 100...900, step: 100, fine: 1, .plain),
        .init("type.italic", "Italic", "Leaning letters of the font", .flag),
        number("type.size", "Scale", "Size of the letters, times the size of the text", 0.4...3, .percent),
        .init("type.case", "Capitals", "Capitals", .choice(cases)),
        number("type.spacing", "Space", "Room between the letters", -0.1...0.5, .letters),
        number("type.line", "Line", "Height of a line", 0.7...2, .plain),
        number("type.slant", "Slant", "How far the letters lean", -20...20, .degrees),
        .init("outline.#.color", "Colour", "Colour of the outline", .color), number("outline.#.width", "Width", "Width of the outline", 0.01...0.4, .letters),
        .init("shadow.color", "Colour", "Colour of the shadow", .color), number("shadow.opacity", "Strength", "Strength of the shadow", 0...1, .percent),
        number("shadow.x", "Right", "How far to the right the shadow falls", -0.5...0.5, .letters), number("shadow.y", "Down", "How far down the shadow falls", -0.5...0.5, .letters),
        number("shadow.blur", "Blur", "Blur of the shadow", 0...1, .letters), .init("shadow.solid", "Block", "The shadow fills the way to its place", .flag),
        .init("glow.color", "Colour", "Colour of the glow", .color), number("glow.size", "Size", "How far the glow reaches", 0.02...1, .letters),
        number("glow.strength", "Strength", "Strength of the glow", 0...1, .percent),
        .init("box.around", "Around", "What the box stands around", .choice(options("text:The whole", "line:Each line", "word:Each word"))),
        .init("box.bar.side", "Side", "Side of the bar", .choice(options("left:Left", "right:Right", "top:Top", "bottom:Under"))),
        .init("box.bar.color", "Colour", "Colour of the bar", .color), number("box.bar.width", "Thick", "Thickness of the bar", 0.04...0.6, .letters),
        number("box.bar.inset", "Inside", "How far the bar stays away from the corners", 0...0.4, .letters),
        .init("box.come.how", "Comes in", "How the box comes in", .choice(plateWays)), ms("box.come.ms", "Lasts", "How long the box takes to come in"),
        ms("box.come.barMs", "Bar alone", "How long the bar stands alone before the box opens, and after it closed"),
        ms("box.come.leadMs", "Before", "How long before the letters the box comes"),
        .init("box.leave.how", "Leaves", "How the box leaves", .choice(plateWays)), ms("box.leave.ms", "Lasts", "How long the box takes to leave"),
        number("rows.#.size", "Size", "Size of this line", 0.3...1.5, .percent, isOptional: true), .init("rows.#.font", "Font", "Font of this line", .font, isOptional: true),
        number("rows.#.weight", "Weight", "Weight of this line", 100...900, step: 100, fine: 1, .plain, isOptional: true),
        .init("rows.#.case", "Capitals", "Capitals of this line", .choice(cases), isOptional: true),
        number("rows.#.opacity", "Strength", "How strong this line shows", 0...1, .percent, isOptional: true),
        number("rows.#.box.opacity", "Strength", "Strength of the box behind this line", 0...1, .percent),
        number("card.words", "Words", "Words that stand together", 0...14, step: 1, fine: 1, .limit),
        number("card.letters", "Letters", "Letters that stand together", 0...90, step: 1, fine: 1, .limit),
        number("card.lines", "Lines", "Lines that stand together", 0...4, step: 1, fine: 1, .limit),
        .init("card.stack", "One word a line, all as wide", "Each word on a line of its own, and each line as wide as the widest", .flag),
        number("card.turn", "Tilt", "How far the style tilts its words. An element has a turn of its own beside it", -15...15, .degrees),
        .init("show", "Words", "When the words show", .choice(options("all:All at once", "said:As he says them"))),
        .init("come.how", "Comes in", "How it comes in", .choice(options("none:At once", "fade:Fades", "pop:Pops", "rise:Rises", "drop:Drops", "slide:Slides", "zoom:Zooms", "blur:Blurs", "type:Types"))),
        .init("come.by", "By", "What comes in one after the other", .choice(options("text:The whole", "line:Line by line", "word:Word by word", "letter:Letter by letter"))),
        ms("come.ms", "Lasts", "How long it takes to come in"), ms("come.gapMs", "Gap", "Time from one part to the next"),
        number("come.spring", "Spring", "How far a pop goes over its size", 0...1, .percent),
        .init("stay.how", "Stays", "What it does while it stands", .choice(options("wave:Waves", "float:Floats", "shake:Shakes", "pulse:Pulses", "flicker:Flickers"))),
        number("stay.size", "How far", "How far it moves while it stands", 0.01...0.5, .letters), ms("stay.ms", "One turn", "How long one turn of it takes"),
        .init("said.along", "The colour runs through it", "The colour runs through the word as long as he says it", .flag),
        .init("said.keep", "Said words keep it", "The words before it keep the colour", .flag),
        number("said.size", "Larger", "Size of the word he says", 0.7...1.8, .percent), number("said.lift", "Lift", "How far the word he says goes up", 0...0.5, .letters),
        .init("said.glide", "The box glides", "The box glides from word to word", .flag),
        number("said.before", "Unsaid", "How strong the words are that nobody has said yet", 0...1, .percent),
        number("accent.size", "Size", "Size of the marked word", 0.7...2, .percent), number("accent.turn", "Turn", "Turn of the marked word", -15...15, .degrees),
        number("shout.size", "Size", "Size of a loud word", 1...2, .percent), number("shout.shake", "Shake", "How far a loud word shakes", 0...0.3, .letters),
        .init("speakers.#", "Speaker", "Colour of a speaker", .color),
        .init("leave.how", "Leaves", "How it leaves", .choice(leaveWays)), ms("leave.ms", "Lasts", "How long it takes to leave"),
    ]
        + paint("fill", "the letters") + paint("rows.#.fill", "this line", isOptional: true) + paint("rows.#.box", "the box behind this line")
        + paint("said.fill", "the word he says", isOptional: true) + paint("accent.fill", "the marked word", isOptional: true) + paint("shout.fill", "a loud word", isOptional: true)
        + box("box", "the box") + box("said.box", "the box of the word he says") + box("accent.box", "the box of the marked word")

    private static func paint(_ at: String, _ name: String, isOptional: Bool = false) -> [LookField] {
        [.init("\(at).color", "Colour", "Colour of \(name)", .color, isOptional: isOptional), .init("\(at).to", "To", "Second colour of \(name)", .color, isOptional: true),
         number("\(at).angle", "Angle", "Which way the two colours of \(name) run", 0...360, .degrees)]
    }

    private static func box(_ at: String, _ name: String) -> [LookField] {
        [.init("\(at).shape", "Shape", "Shape of \(name)", .choice(shapes)), number("\(at).opacity", "Strength", "Strength of \(name)", 0...1, .percent),
         number("\(at).padX", "Beside", "Room beside the letters in \(name)", 0...1.5, .letters), number("\(at).padY", "Over", "Room over and under the letters in \(name)", 0...1, .letters),
         number("\(at).radius", "Corner", "How round the corners of \(name) are", 0...1, .letters),
         .init("\(at).edge.color", "Colour", "Colour of the edge of \(name)", .color), number("\(at).edge.width", "Edge", "Width of the edge of \(name)", 0.01...0.2, .letters)]
            + paint(at, name)
    }

    private init(_ path: String, _ title: String, _ says: String, _ kind: Kind, isOptional: Bool = false) {
        (self.path, self.title, self.says, self.kind, self.isOptional) = (path, title, says, kind, isOptional)
    }

    private static func number(_ path: String, _ title: String, _ says: String, _ range: ClosedRange<Double>, step: Double? = nil, fine: Double? = nil, _ unit: Unit,
                               isOptional: Bool = false) -> LookField {
        let one = unit == .degrees ? 1 : 0.01
        return .init(path, title, says, .number(range, step: step ?? one, fine: fine ?? one, unit), isOptional: isOptional)
    }

    private static func ms(_ path: String, _ title: String, _ says: String) -> LookField { number(path, title, says, 0...3000, step: 10, fine: 1, .ms) }

    /// "left:Left" is the option that the engine calls left.
    private static func options(_ list: String...) -> [Option] {
        list.map { let pair = $0.split(separator: ":", maxSplits: 1); return Option(id: String(pair[0]), title: String(pair[1])) }
    }
}

public extension LookField.Unit {
    /// How often the shown number counts in the value: 0.12 shows as 12.
    var times: Double { self == .percent || self == .letters ? 100 : 1 }

    var sign: String {
        switch self {
        case .percent, .letters: "%"
        case .degrees: "°"
        case .ms: "ms"
        case .plain, .limit: ""
        }
    }

    /// The number without its sign: "12", "1.12", "All".
    func words(_ value: Double) -> String {
        if self == .limit, value == 0 { return "All" }
        let shown = (value * times * 100).rounded() / 100
        return shown == shown.rounded() ? String(Int(shown)) : String(format: shown * 10 == (shown * 10).rounded() ? "%.1f" : "%.2f", shown)
    }
}
