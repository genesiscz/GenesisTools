import AppKit

/// A row of the timeline. Each one belongs to a tool and has its colour.
enum TimelineLane: Int, CaseIterable {
    case text, zoom, onTop, effects, words, rude, layout, picture, sound, music

    var title: String {
        switch self {
        case .text: "Text"
        case .zoom: "Zoom"
        case .onTop: "On top"
        case .effects: "Effects"
        case .words: "Words"
        case .rude: "Rude words"
        case .layout: "Layout"
        case .picture: "Picture"
        case .sound: "Sound"
        case .music: "Music"
        }
    }

    /// The row where the elements of a kind stand; nil for what has a row of its own already, such as a caption.
    static func of(kind: String) -> TimelineLane? {
        switch kind {
        case "text", ClipsKind.note: .text
        case "zoom": .zoom
        case "layer", "shape", "redaction": .onTop
        case "voiceover", "music", "mute": .music
        default: nil
        }
    }

    /// The row that a tool works in. It gets room while the tool is open.
    static func of(tool: EditorToolID?) -> TimelineLane? {
        switch tool {
        case .text, .notes: .text
        case .zoom: .zoom
        case .picture, .mark, .hide: .onTop
        case .effects: .effects
        case .words, .captions: .words
        case .layout: .layout
        case .cut: .picture
        case .sound: .sound
        default: nil
        }
    }
}

/// Where the rows stand. The label column is as wide as its words, the clip gets the rest. All rows together always take the
/// same height: what the open tool gets for its row, the pictures, the words and the sound give.
struct TimelineLayout: Equatable {
    static let labels: CGFloat = 92
    static let trailing: CGFloat = 20
    static let ruler: CGFloat = 30
    static let gap: CGFloat = 5
    /// How far the lower edge of a block stands out, as on a key.
    static let edge: CGFloat = 2
    /// The width of a trim bracket.
    static let grip: CGFloat = 6
    /// Between two rows of blocks in one lane.
    static let rowGap: CGFloat = 4

    let size: CGSize
    let frames: [TimelineLane: CGRect]
    let momentsFrame: CGRect
    let rows: [TimelineLane: Int]

    var wordsFrame: CGRect { frames[.words] ?? .zero }
    var scenesFrame: CGRect { frames[.layout] ?? .zero }
    var pictureFrame: CGRect { frames[.picture] ?? .zero }
    var soundFrame: CGRect { frames[.sound] ?? .zero }
    /// The last row of its lane: the songs of the stream.
    var musicFrame: CGRect {
        guard let lane = frames[.music] else { return .zero }
        let height = blockHeight(.music)
        return CGRect(x: lane.minX, y: lane.minY + CGFloat(max(1, rows[.music] ?? 1) - 1) * (height + Self.rowGap), width: lane.width, height: height)
    }

    /// A lane while the layout is worked out: what it likes to have, and what it needs to be read.
    private struct Wish { let lane: TimelineLane; var height: CGFloat; let least: CGFloat; let most: CGFloat }

    init(size: CGSize, content: TimelineContent) {
        self.size = size
        let width = max(1, size.width - Self.labels - Self.trailing)
        var rows: [TimelineLane: Int] = [:]
        for bar in content.bars { rows[bar.lane] = max(rows[bar.lane] ?? 0, bar.row + 1) }
        // What is heard in the stream itself has a row under the sounds that somebody added.
        if !content.music.isEmpty { rows[.music] = (rows[.music] ?? 0) + 1 }
        self.rows = rows
        var wishes = TimelineLane.allCases.compactMap { Self.wish($0, rows: rows[$0] ?? 0, content: content) }
        let moments: CGFloat = content.moments.isEmpty ? 0 : 12
        // A clip with something in every lane has no room for all of them. The sound goes first, then what belongs to
        // another tool. The words, the pictures and the open lane stay: a person finds a moment by them.
        let least = { Self.ruler + 8 + moments + wishes.reduce(0) { $0 + $1.least + Self.gap + Self.edge } }
        let open = Self.open(content.focus)
        for lane in [TimelineLane.sound, .music, .layout, .effects, .onTop, .zoom, .text] where !open.contains(lane) && least() > size.height { wishes.removeAll { $0.lane == lane } }
        let room = size.height - Self.ruler - 8 - CGFloat(wishes.count) * (Self.gap + Self.edge) - moments
        let free = room - wishes.reduce(0) { $0 + $1.height }
        if free < 0 {
            let give = wishes.reduce(0) { $0 + $1.height - $1.least }, share = give > 0 ? min(1, -free / give) : 0
            for index in wishes.indices { wishes[index].height -= (wishes[index].height - wishes[index].least) * share }
        } else {
            // A high timeline shows more of the pictures and of the sound, and its blocks stay as they are.
            let take = wishes.reduce(0) { $0 + $1.most - $1.height }, share = take > 0 ? min(1, free / take) : 0
            for index in wishes.indices { wishes[index].height += (wishes[index].most - wishes[index].height) * share }
        }
        var frames: [TimelineLane: CGRect] = [:], y = Self.ruler + 4, marks = CGRect.zero
        for wish in wishes {
            let height = wish.height.rounded(.down)
            // Where nothing can be read any more, the lane goes and the others stay whole.
            guard y + height <= size.height - 2 else { continue }
            frames[wish.lane] = CGRect(x: 0, y: y, width: width, height: height)
            y += height + Self.edge + Self.gap
            if wish.lane == .effects, moments > 0 {
                marks = CGRect(x: 0, y: y - Self.gap, width: width, height: moments)
                y += moments
            }
        }
        if moments > 0, marks == .zero { marks = CGRect(x: 0, y: Self.ruler - 6, width: width, height: moments) }
        (self.frames, momentsFrame) = (frames, marks)
    }

    /// The rows that stay for the open tool. The page of the sound has two: what is heard in the stream, and what was added to it.
    private static func open(_ focus: TimelineLane?) -> Set<TimelineLane> { focus == .sound ? [.sound, .music] : focus.map { [$0] } ?? [] }

    private static func wish(_ lane: TimelineLane, rows: Int, content: TimelineContent) -> Wish? {
        let isOpen = content.focus == lane
        func wish(_ height: CGFloat, _ least: CGFloat, _ most: CGFloat? = nil) -> Wish { Wish(lane: lane, height: height, least: least, most: max(height, most ?? height)) }
        switch lane {
        case .text, .zoom, .onTop, .effects, .music:
            guard rows > 0 || isOpen else { return nil }
            // The open tool has nothing in the clip yet.
            guard rows > 0 else { return wish(26, 15) }
            let count = CGFloat(max(1, rows)), gaps = (count - 1) * rowGap
            return isOpen ? wish(max(44, count * 24 + gaps), max(30, count * 15 + gaps)) : wish(count * (count > 1 ? 17 : 20) + gaps, count * 13 + gaps)
        case .words: return content.words.isEmpty ? nil : isOpen ? wish(44, 32) : wish(30, 20, 34)
        // It never gives way: what is hidden, and what is not, he sees at every size of the window.
        case .rude: return content.rude.isEmpty ? nil : content.focus == .words ? wish(27, 20) : wish(22, 17)
        case .layout: return content.scenes.isEmpty ? nil : isOpen ? wish(44, 32) : wish(18, 14)
        case .picture: return isOpen ? wish(58, 36, 150) : wish(40, 24, 130)
        case .sound: return isOpen ? wish(48, 24, 110) : wish(28, 16, 90)
        }
    }

    /// How high one block of a lane is.
    func blockHeight(_ lane: TimelineLane) -> CGFloat {
        let count = CGFloat(max(1, rows[lane] ?? 1)), height = frames[lane]?.height ?? 0
        return max(0, ((height - (count - 1) * Self.rowGap) / count).rounded(.down))
    }

    func barFrame(_ bar: TimelineContent.Bar, scale: ClipWindow) -> CGRect { barFrame(lane: bar.lane, row: bar.row, from: bar.from, to: bar.to, scale: scale) }

    func barFrame(lane: TimelineLane, row: Int, from: Double, to: Double, scale: ClipWindow) -> CGRect {
        guard let frame = frames[lane] else { return .null }
        let left = scale.x(from), height = blockHeight(lane)
        return CGRect(x: left, y: frame.minY + CGFloat(row) * (height + Self.rowGap), width: max(4, scale.x(to) - left), height: height)
    }

    /// The timeline in a window of this height. The picture of the clip gets what is left.
    static func height(window: CGFloat) -> CGFloat { min(420, max(212, (window * 0.277).rounded())) }
}
