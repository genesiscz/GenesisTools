import Foundation

/// How the letters of a text look and how its words come, light up and go: the Swift twin of
/// src/utils/recording-editor/text-look.ts, which fills in the defaults and holds the library. Each length is a share of
/// the letters' size.
struct TextLook: Codable, Equatable {
    enum Case: String, Codable { case typed, upper, lower }
    enum BoxShape: String, Codable { case square, round, pill, marker, paper, bubble, underline }
    enum BoxAround: String, Codable { case text, line, word }
    enum Show: String, Codable { case all, said }
    enum ComeWay: String, Codable { case none, fade, pop, rise, drop, slide, zoom, blur, type }
    enum ComePart: String, Codable { case text, line, word, letter }
    enum StayWay: String, Codable { case wave, float, shake, pulse, flicker }
    enum BarSide: String, Codable { case left, right, top, bottom }
    enum PlateWay: String, Codable { case none, fade, wipe, grow }

    struct Letters: Codable, Equatable {
        var font = "inter"
        var weight = 800
        var italic = false
        /// Times the size of the text.
        var size = 1.0
        var `case` = Case.typed
        var spacing = 0.0
        var line = 1.12
        var slant = 0.0
        /// false: no loud word of the captions is put into capitals. nil: the captions decide. The engine reads it.
        var loud: Bool?
    }

    /// `to` makes it a gradient that runs along `angle`: 90 from top to bottom, 0 from left to right.
    struct Paint: Codable, Equatable {
        var color = "#FFFFFF"
        var to: String?
        var angle = 90.0
    }

    struct Outline: Codable, Equatable {
        var color: String
        var width: Double
    }

    struct Shadow: Codable, Equatable {
        var color: String
        var opacity: Double
        var x: Double
        var y: Double
        var blur: Double
        /// The shadow fills the way from the letters to its place.
        var solid: Bool
    }

    struct Glow: Codable, Equatable {
        var color: String
        var size: Double
        var strength: Double
    }

    /// A strip of colour along one side of a box. It is there too when the box has no opacity.
    struct Bar: Codable, Equatable {
        var side = BarSide.left
        var color: String
        var width = 0.14
        /// How far both its ends stay away from the corners.
        var inset = 0.0
    }

    /// How the box comes apart from its letters, `leadMs` before them; when it leaves, they are gone so long before the end.
    struct PlateCome: Codable, Equatable {
        var how = PlateWay.wipe
        var ms = 420
        /// So much of that the bar is alone, first when it comes and last when it leaves.
        var barMs = 100
        var leadMs = 180
    }

    struct PlateLeave: Codable, Equatable {
        var how = PlateWay.wipe
        var ms = 320
    }

    struct Box: Codable, Equatable {
        /// Only the box of a whole look has it. The box of one word stands round that word.
        var around: BoxAround?
        var shape = BoxShape.round
        var color = "#000000"
        var to: String?
        var angle = 90.0
        var opacity = 1.0
        var padX = 0.3
        var padY = 0.12
        var radius = 0.2
        var edge: Outline?
        var bar: Bar?
        var come: PlateCome?
        var leave: PlateLeave?

        var paint: Paint { Paint(color: color, to: to, angle: angle) }
    }

    /// What is different on one line of the text as it was typed, also when that line is broken into several.
    struct Row: Codable, Equatable {
        /// The paint behind this line, for a box around each line.
        struct Ground: Codable, Equatable {
            var color: String
            var to: String?
            var angle = 90.0
            var opacity = 1.0
        }

        var size: Double?
        var font: String?
        var weight: Int?
        var `case`: Case?
        var fill: Paint?
        var opacity: Double?
        var box: Ground?
    }

    /// The style of the library that this look is a copy of.
    struct From: Codable, Equatable {
        var style: String
        var revision: Int
    }

    /// How many words stand together; 0 is no limit.
    struct Card: Codable, Equatable {
        var words = 4
        var letters = 22
        var lines = 2
        /// Each word on a line of its own, and every line as wide as the widest.
        var stack = false
        var turn = 0.0
    }

    struct Come: Codable, Equatable {
        var how = ComeWay.fade
        var by = ComePart.text
        var ms = 140
        var gapMs = 40
        var spring = 0.3
    }

    struct Stay: Codable, Equatable {
        var how: StayWay
        var size: Double
        var ms: Int
    }

    /// The word that is said now.
    struct Said: Codable, Equatable {
        var fill: Paint?
        var along = false
        var keep = false
        var size = 1.0
        var lift = 0.0
        var box: Box?
        var glide = false
        var before = 1.0
    }

    struct Accent: Codable, Equatable {
        var fill: Paint?
        var size = 1.0
        var turn = 0.0
        var box: Box?
    }

    struct Shout: Codable, Equatable {
        var fill: Paint?
        var size = 1.2
        var shake = 0.05
    }

    struct Leave: Codable, Equatable {
        var how = ComeWay.fade
        var ms = 120
    }

    var title: String?
    var from: From?
    var type = Letters()
    var fill = Paint()
    var outline: [Outline] = []
    var shadow: Shadow?
    var glow: Glow?
    var box: Box?
    var rows: [Row]?
    var card = Card()
    var show = Show.all
    var come = Come()
    var stay: Stay?
    var said: Said?
    var accent: Accent?
    var shout: Shout?
    var speakers: [String] = []
    var leave = Leave()

    /// What a row changes in the letters of its line. A line after the last row looks as the last row.
    func row(_ line: Int) -> Row? {
        guard let rows, let last = rows.last else { return nil }
        return rows.indices.contains(line) ? rows[line] : last
    }

    /// The letters of a line; its size is not in them.
    func letters(row line: Int) -> Letters {
        var letters = type
        guard let row = row(line) else { return letters }
        letters.font = row.font ?? letters.font
        letters.weight = row.weight ?? letters.weight
        letters.case = row.case ?? letters.case
        return letters
    }

    /// A box with a bar, a way of its own or a paint for each row. Any other is drawn as it was before there were notes.
    var hasPlate: Bool {
        guard let box, box.around != .word else { return false }
        return box.bar != nil || box.come != nil || box.leave != nil || rows?.contains { $0.box != nil } == true
    }

    /// The box behind a line, in the paint of its row.
    func box(row line: Int) -> Box? {
        guard var box, box.around == .line, let ground = row(line)?.box else { return box }
        (box.color, box.to, box.angle, box.opacity) = (ground.color, ground.to, ground.angle, ground.opacity)
        return box
    }

    static let karaokeID = "karaoke"

    /// The karaoke of an edit from before looks were data, in any colour.
    var isOldKaraoke: Bool {
        guard let color = said?.fill?.color else { return false }
        return self == Self.karaoke(color: color)
    }

    /// The captions of an edit from before looks were data: `captionsStyle: {kind: "karaoke", color}` (looks/classic.ts).
    static func karaoke(color: String) -> TextLook {
        TextLook(title: "Karaoke", type: Letters(font: "system", weight: 600),
                 box: Box(around: .text, opacity: 0.72, padX: 0.7, padY: 0.38, radius: 0.45),
                 card: Card(words: 0, letters: 0, lines: 0), come: Come(how: .none), said: Said(fill: Paint(color: color), keep: true),
                 leave: Leave(how: .none))
    }
}
