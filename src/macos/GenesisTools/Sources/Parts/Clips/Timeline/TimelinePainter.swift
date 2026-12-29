import AppKit

/// The timeline's colours, each with a light and a dark step. One hue marks what passed the threshold; the curves are ink.
enum TimelineInk {
    /// The green of a word on the window's own ground, which needs more light in the dark than a fill does.
    static let keptWord = dynamic(light: (0.08, 0.45, 0.26), dark: (0.40, 0.82, 0.52))

    private static func dynamic(light: (CGFloat, CGFloat, CGFloat), dark: (CGFloat, CGFloat, CGFloat)) -> NSColor {
        NSColor(name: nil) { appearance in
            let (r, g, b) = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: r, green: g, blue: b, alpha: 1)
        }
    }
}

/// Draws the ruler, the words, the effects and the music of a clip in one pass over plain arrays.
struct TimelinePainter {
    let content: TimelineContent
    let scale: ClipWindow
    let layout: TimelineLayout
    var selected: String?
    var hoveredWord: Int?
    var hoveredRude: String?
    /// The bracket under the pointer: true is the start.
    var hoveredTrim: Bool?
    /// The second on screen, for the word that is spoken now.
    var playing: Double?
    /// The ends of the clip while a hand moves one.
    var trim: ClosedRange<Double>?
    /// A block that a hand moves, where it is now.
    var moved: Moved?
    var movedKey: MovedKey?
    /// A change of the scene that a hand moves.
    var border: MovedBorder?

    struct MovedBorder: Equatable { let index: Int; var second: Double }

    struct Moved: Equatable { let id: String; var from: Double; var to: Double; let isCopy: Bool }

    func draw(in context: CGContext) {
        drawRuler(context)
        // A block that begins before the part on screen never goes under the names of the rows. The ring of a chosen one has room.
        context.clip(to: CGRect(x: -7, y: 0, width: scale.width + 7 + TimelineLayout.trailing, height: 4000))
        drawClip(context)
    }

    private func drawRuler(_ context: CGContext) {
        let style: [NSAttributedString.Key: Any] = [.font: TimelineSkin.ruler, .foregroundColor: TimelineSkin.color(.third)]
        for tick in scale.ticks() {
            let text = NSAttributedString(string: tick.label, attributes: style), width = text.size().width
            text.draw(at: CGPoint(x: min(scale.width - width, max(0, scale.x(tick.second) - width / 2)), y: 7))
        }
    }
}
