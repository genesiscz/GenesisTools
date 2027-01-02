import Foundation

/// Where each word of a text with a look stands, in pixels: the same steps as layoutCard in text-layout.ts, on the same
/// numbers, so the TypeScript side knows the room of a text before anything is drawn. x runs to the right and y down,
/// both from the centre of the card.
struct TextCardLayout: Equatable {
    struct Word: Equatable {
        var text: String
        var line: Int
        var x: Double
        var width: Double
        var scale: Double
    }

    struct Line: Equatable {
        /// The line of the text as it was typed, which the look's rows count.
        var row: Int
        var baseline: Double
        var left: Double
        var width: Double
        var up: Double
        var down: Double
    }

    enum Align { case left, center, right }

    struct Box: Equatable {
        var left = 0.0
        var top = 0.0
        var right = 0.0
        var bottom = 0.0

        func scaled(_ by: Double) -> Box { Box(left: left * by, top: top * by, right: right * by, bottom: bottom * by) }
    }

    var px: Double
    var words: [Word]
    var lines: [Line]
    var box: Box

    private static let lineGap = 0.06
    private static let stackMost = 1.7
    private static let stackLeast = 4
    /// A card gets smaller by this much at most to keep a line whole beside its outline. Above that the line breaks.
    private static let eases = 1.05
    /// A short word such as "na" or "se" belongs to the next one. A line that ends with it costs this share of the wrap.
    private static let hanging = 0.2
    /// The air between a word and the box of the word beside it.
    private static let besideBox = 0.1
    /// Two ways that differ by less are the same one, so that TypeScript and Swift choose alike.
    private static let same = 0.001
    private static let czech = Locale(identifier: "cs")

    /// A no-break space holds a number and its unit together, so it does not part two words.
    static func words(of text: String) -> [String] { text.split { $0.isWhitespace && $0 != "\u{00A0}" }.map(String.init) }

    private static func cased(_ text: String, _ kind: TextLook.Case) -> String {
        switch kind {
        case .typed: text
        case .upper: text.uppercased(with: czech)
        case .lower: text.lowercased(with: czech)
        }
    }

    init(text: String, look: TextLook, px asked: Double, wrapPx: Double, align: Align = .center, accent: Int? = nil,
         shouts: Bool = false, fonts: TextFonts = .shared) {
        let spacing = look.type.spacing
        let paragraphs = text.split(whereSeparator: \.isNewline).filter { !Self.words(of: String($0)).isEmpty }.enumerated()
            .map { row, line in Self.words(of: Self.cased(String(line), look.letters(row: row).case)) }
        let words = paragraphs.flatMap { $0 }
        let rows = paragraphs.indices.map { (font: fonts.font(look.letters(row: $0)), size: look.row($0)?.size ?? 1) }
        let rowAt = paragraphs.indices.flatMap { row in paragraphs[row].map { _ in row } }
        let px = asked * look.type.size * (shouts ? look.shout?.size ?? 1 : 1)
        let bar = { (side: TextLook.BarSide) -> Double in Self.barRoom(look, side) }
        let bars = bar(.left) + bar(.right)
        let wrap = max(px, wrapPx - (2 * Self.reach(look).x + bars) * px)
        // An outline lies beside the letters. It makes a line that just fits a little smaller, and never breaks it.
        let letters = max(px, wrapPx - (2 * Self.padBeside(look) + bars) * px)
        let breaksAt = min(letters, wrap * Self.eases)
        // Boxes of two lines touch at most, and rows stand on each other.
        let boxed = look.box.map { $0.around != .text } ?? false
        let boxedPad: Double = boxed ? 2 * (look.box?.padY ?? 0) + bar(.top) + bar(.bottom) : 0
        let lineGap = look.rows != nil && boxed ? 0 : Self.lineGap
        let scales = words.indices.map { rows[rowAt[$0]].size * (accent == $0 ? look.accent?.size ?? 1 : 1) }
        let spaces = rows.map { Self.space(look, font: $0.font, px: px * $0.size, fonts: fonts) }
        let widths = words.indices.map { at -> Double in
            let size = px * scales[at]
            let letters: Double = words[at].reduce(0) { $0 + fonts.width(of: $1, in: rows[rowAt[at]].font, px: size) }
            return letters + spacing * size * Double(max(0, words[at].count - 1))
        }
        // While a word grows the others give way, so a line has room for its widest word at its largest (TextCard.swift).
        let grows = max(0, (look.said?.size ?? 1) - 1)
        let growthOf = { (line: [Int]) -> Double in grows * (line.map { widths[$0] }.max() ?? 0) }
        let widthOf = { (line: [Int]) -> Double in
            let letters: Double = line.reduce(0) { $0 + widths[$1] }
            return letters + spaces[rowAt[line[0]]] * Double(line.count - 1) + growthOf(line)
        }
        var first = 0
        var lines: [[Int]] = []
        for paragraph in paragraphs {
            let groups = Self.glued(paragraph).map { $0.map { $0 + first } }
            first += paragraph.count
            lines += look.card.stack ? Self.stacked(groups, words) : Self.broken(groups, words, width: widthOf, wrap: breaksAt)
        }
        let widest = max(0, lines.map(widthOf).max() ?? 0)
        // No word is broken, so one that is wider than its room makes all of them smaller.
        let shrink = widest > wrap ? wrap / widest : 1
        let grown = lines.map { look.card.stack ? min(Self.stackMost, widest / widthOf($0)) : 1 }
        // The furthest that a letter of a line reaches, in pixels.
        func reach(_ at: Int, _ of: (Character) -> Double) -> Double {
            var most = 0.0
            for index in lines[at] {
                let letters: Double = words[index].reduce(0) { max($0, of($1)) }
                most = max(most, letters * scales[index])
            }
            return most * px * grown[at] * shrink
        }
        func cap(_ at: Int) -> Double {
            let row = rows[rowAt[lines[at][0]]]
            let largest: Double = lines[at].reduce(row.size) { max($0, scales[$1]) }
            return row.font.capHeight * px * grown[at] * shrink * largest
        }
        var placedLines: [Line] = []
        var placedWords: [Word] = []
        for at in lines.indices {
            let row = rowAt[lines[at][0]]
            let font = rows[row].font
            let up = max(cap(at), reach(at) { fonts.top(of: $0, in: font) })
            let down = reach(at) { fonts.bottom(of: $0, in: font) }
            let width = widthOf(lines[at]) * grown[at] * shrink
            let half: Double = widest * shrink * 0.5
            let left: Double
            switch align {
            case .left: left = -half
            case .right: left = half - width
            case .center: left = -width / 2
            }
            var baseline = 0.0
            if let before = placedLines.last {
                let pitch: Double = look.type.line * rows[row].size * px * shrink * grown[at]
                let growth: Double = grows * max(before.up + before.down, up + down) / 2
                let clear: Double = before.down + up + (lineGap + boxedPad) * px * shrink + growth
                baseline = before.baseline + max(pitch, clear)
            }
            placedLines.append(Line(row: row, baseline: baseline, left: left, width: width, up: up, down: down))
            var x = left + growthOf(lines[at]) / 2 * grown[at] * shrink
            for index in lines[at] {
                let own = widths[index] * grown[at] * shrink
                placedWords.append(Word(text: words[index], line: at, x: x, width: own, scale: scales[index] * grown[at]))
                x += own + spaces[row] * grown[at] * shrink
            }
        }
        let middle = placedLines.last.map { ($0.baseline - cap(0)) / 2 } ?? 0
        for at in placedLines.indices { placedLines[at].baseline -= middle }
        self.px = px * shrink
        self.words = placedWords
        self.lines = placedLines
        box = Self.covered(look, px: px * shrink, lines: placedLines)
    }

    /// The room that the bar of a box takes on this side, in shares of the letter size.
    static func barRoom(_ look: TextLook, _ side: TextLook.BarSide) -> Double {
        look.box?.bar.map { $0.side == side ? $0.width : 0 } ?? 0
    }

    /// A word that has a thick edge or a box of its own needs more air beside it.
    private static func space(_ look: TextLook, font: TextFonts.Font, px: Double, fonts: TextFonts) -> Double {
        let boxed = look.box?.around == .word ? 2 * (look.box?.padX ?? 0) * px + 0.08 * px : 0
        let box: Double = [look.said?.box, look.accent?.box].map { $0.map { $0.padX + besideBox } ?? 0 }.max() ?? 0
        let edge: Double = look.outline.reduce(0) { $0 + $1.width } * px
        let blank: Double = fonts.width(of: " ", in: font, px: px) + look.type.spacing * px + edge * 0.8
        return max(blank, boxed, box * px)
    }

    /// One letter alone (k, s, v, z, o, u, a, i) never ends a line: Czech joins it to the next word.
    private static func glued(_ words: [String]) -> [[Int]] {
        var groups: [[Int]] = []
        for index in words.indices {
            if let last = groups.last?.last, words[last].count == 1, words[last].first?.isLetter == true {
                groups[groups.count - 1].append(index)
            } else {
                groups.append([index])
            }
        }
        return groups
    }

    /// A line for each word, and one line for words that are too short to stand alone.
    private static func stacked(_ groups: [[Int]], _ words: [String]) -> [[Int]] {
        let letters = { (line: [Int]) -> Int in line.reduce(0) { $0 + words[$1].count } }
        var lines: [[Int]] = []
        for group in groups {
            if let last = lines.last, letters(last) < stackLeast || letters(group) < stackLeast - 1 {
                lines[lines.count - 1] = last + group
            } else {
                lines.append(group)
            }
        }
        return lines
    }

    /// Lines that are as few as the width allows, and then as even as they can be.
    private static func broken(_ groups: [[Int]], _ words: [String], width: ([Int]) -> Double, wrap: Double) -> [[Int]] {
        func between(_ start: Int, _ end: Int) -> [Int] { Array(groups[start..<end].joined()) }
        var count = 0
        var first = 0
        for end in 1...max(1, groups.count) where !groups.isEmpty {
            if end == groups.count || width(between(first, end + 1)) > wrap {
                count += 1
                first = end
            }
        }
        var costs = Array(repeating: Array(repeating: Double.infinity, count: groups.count + 1), count: count + 1)
        var starts = Array(repeating: Array(repeating: 0, count: groups.count + 1), count: count + 1)
        costs[0][0] = 0
        for line in stride(from: 1, through: count, by: 1) {
            for end in 1...groups.count {
                for start in stride(from: end - 1, through: 0, by: -1) {
                    let all = between(start, end)
                    let own = width(all)
                    if own > wrap, start < end - 1 { break }
                    let hangs = end < groups.count && words[all[all.count - 1]].count <= 2
                    let hanging: Double = hangs ? Self.hanging * wrap * Self.hanging * wrap : 0
                    let cost: Double = costs[line - 1][start] + own * own + hanging
                    if cost < costs[line][end] - same {
                        costs[line][end] = cost
                        starts[line][end] = start
                    }
                }
            }
        }
        var lines: [[Int]] = []
        var end = groups.count
        for line in stride(from: count, to: 0, by: -1) {
            let start = starts[line][end]
            lines.insert(between(start, end), at: 0)
            end = start
        }
        return lines
    }

    /// The room that a box keeps beside the letters, in shares of the letter size.
    private static func padBeside(_ look: TextLook) -> Double {
        max(0, look.box?.padX ?? 0, look.said?.box?.padX ?? 0, look.accent?.box?.padX ?? 0)
    }

    /// How far the outline, or a box with its edge, reaches beyond the letters, in shares of the letter size.
    private static func reach(_ look: TextLook) -> (x: Double, y: Double) {
        let outline: Double = look.outline.reduce(0) { $0 + $1.width }
        var reach = (x: outline, y: outline)
        for box in [look.box, look.said?.box, look.accent?.box].compactMap({ $0 }) {
            let edge = box.edge?.width ?? 0
            reach = (max(reach.x, box.padX + edge), max(reach.y, box.padY + edge))
        }
        return reach
    }

    private static func covered(_ look: TextLook, px: Double, lines: [Line]) -> Box {
        let (padX, padY) = reach(look)
        var flat = Box()
        for line in lines {
            flat.left = min(flat.left, line.left)
            flat.right = max(flat.right, line.left + line.width)
            flat.top = min(flat.top, line.baseline - line.up)
            flat.bottom = max(flat.bottom, line.baseline + line.down)
        }
        flat = Box(left: flat.left - (padX + barRoom(look, .left)) * px, top: flat.top - (padY + barRoom(look, .top)) * px,
                   right: flat.right + (padX + barRoom(look, .right)) * px, bottom: flat.bottom + (padY + barRoom(look, .bottom)) * px)
        let turn = abs(look.card.turn) * .pi / 180
        if turn == 0 { return flat }
        let x = (flat.bottom - flat.top) * sin(turn) / 2
        let y = (flat.right - flat.left) * sin(turn) / 2
        return Box(left: flat.left - x, top: flat.top - y, right: flat.right + x, bottom: flat.bottom + y)
    }
}
