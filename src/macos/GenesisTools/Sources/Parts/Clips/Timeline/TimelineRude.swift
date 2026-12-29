import AppKit

extension TimelineContent {
    /// A rude word on its own lane: a full bar is hidden, a hollow one is heard.
    struct Rude: Equatable, Identifiable {
        let id: String
        /// What is read there now.
        let text: String
        let from: Double
        let to: Double
        let isHidden: Bool
        /// No word: hidden says that it is softer.
        var isScream = false
        /// He turned it over himself, so the level leaves it alone.
        var isByHand = false
        /// The dial in his hand would turn it over: it shows how it would be.
        var turns = false
        var isChosen = false
    }
}

/// Where the bars of the rude words stand. A word lasts a third of a second, and a bar of three points can be neither read
/// nor hit, so a bar is as wide as its word is written. It begins where the word does and ends before the next one.
struct RudeBars {
    struct Bar: Equatable {
        let word: TimelineContent.Rude
        let frame: CGRect
        /// As many letters as there is room for.
        let text: String
    }

    static let least: CGFloat = 16
    private static let air: CGFloat = 3
    private static let sides: CGFloat = 8

    static func font(_ height: CGFloat) -> NSFont { TimelineSkin.block(min(height, 25)) }

    static func bars(_ words: [TimelineContent.Rude], scale: ClipWindow, row: CGRect) -> [Bar] {
        guard row.height > 0 else { return [] }
        let font = font(row.height), starts = words.map { scale.x($0.from) }
        var bars: [Bar] = [], left = -CGFloat.infinity
        for (index, word) in words.enumerated() {
            let text = word.text.isEmpty ? "•••" : word.text, said = scale.x(word.to) - starts[index]
            let wanted = max(said, width(text, font) + 2 * sides, least)
            // A word close behind another one moves a little, so that every one can be hit.
            // The last one ends where the clip does.
            let own = min(starts[index], max(0, scale.width - wanted))
            let x = max(own, left + air), next = index + 1 < starts.count ? max(starts[index + 1], x + least + air) : .infinity
            let width = max(least, min(wanted, next - air - x))
            bars.append(Bar(word: word, frame: CGRect(x: x, y: row.minY, width: width, height: row.height), text: fitted(text, font, width - sides)))
            left = x + width
        }
        // At the end of the clip there is no room behind the last word, so the bars before it move over. A bar that is too
        // narrow for its letters takes the free place before it.
        var right = scale.width
        for index in bars.indices.reversed() {
            let bar = bars[index], text = bar.word.text.isEmpty ? "•••" : bar.word.text, free = index > 0 ? bars[index - 1].frame.maxX + air : 0
            var frame = bar.frame
            if bar.text.isEmpty, frame.minX > free {
                let wanted = max(least, self.width(text, font) + 2 * sides), start = max(free, frame.maxX - wanted)
                frame = CGRect(x: start, y: frame.minY, width: frame.maxX - start, height: frame.height)
            }
            if frame.maxX > right { frame.origin.x = right - frame.width }
            if frame != bar.frame { bars[index] = Bar(word: bar.word, frame: frame, text: fitted(text, font, frame.width - sides)) }
            guard frame.minX < bar.frame.minX || bar.frame.maxX > right else { continue }
            right = frame.minX - air
        }
        return bars.filter { $0.frame.maxX > 0 && $0.frame.minX < scale.width }
    }

    private static func width(_ text: String, _ font: NSFont) -> CGFloat { ceil(NSAttributedString(string: text, attributes: [.font: font]).size().width) }

    /// The whole word, else its first letters and a sign that it goes on. One letter alone says nothing.
    private static func fitted(_ text: String, _ font: NSFont, _ room: CGFloat) -> String {
        if width(text, font) <= room { return text }
        return stride(from: text.count - 1, through: 2, by: -1).lazy.map { text.prefix($0) + "…" }.first { width(String($0), font) <= room }.map(String.init) ?? ""
    }
}

extension TimelinePainter {
    var rudeBars: [RudeBars.Bar] { RudeBars.bars(content.rude, scale: scale, row: layout.frames[.rude] ?? .zero) }

    func drawRude(_ context: CGContext) {
        let color = TimelineSkin.tool(.words)
        for bar in rudeBars {
            let frame = bar.frame, word = bar.word, corner = min(9, frame.height * 0.32)
            if word.isHidden {
                key(frame, color, context)
            } else {
                let line = frame.insetBy(dx: 1, dy: 1)
                context.addPath(CGPath(roundedRect: line, cornerWidth: corner, cornerHeight: corner, transform: nil))
                context.setFillColor(color.withAlphaComponent(word.id == hoveredRude ? 0.22 : 0.08).cgColor)
                context.fillPath()
                context.addPath(CGPath(roundedRect: line, cornerWidth: corner, cornerHeight: corner, transform: nil))
                context.setStrokeColor(color.cgColor)
                context.setLineWidth(2)
                context.strokePath()
            }
            if word.turns {
                // Nothing has changed yet: a dashed line round what would.
                context.saveGState()
                context.addPath(CGPath(roundedRect: frame.insetBy(dx: -2.5, dy: -2.5), cornerWidth: corner + 2, cornerHeight: corner + 2, transform: nil))
                context.setStrokeColor(TimelineSkin.color(.text).cgColor)
                context.setLineWidth(1.5)
                context.setLineDash(phase: 0, lengths: [4, 3])
                context.strokePath()
                context.restoreGState()
            } else if word.isChosen { ring(frame, context) }
            let ink = TimelineSkin.color(word.isHidden ? .ink : .text)
            if !bar.text.isEmpty {
                let text = NSAttributedString(string: bar.text, attributes: [.font: RudeBars.font(frame.height), .foregroundColor: ink]), size = text.size()
                text.draw(at: CGPoint(x: frame.minX + max(4, min(8, (frame.width - size.width) / 2)), y: frame.midY - size.height / 2))
            }
            if word.isByHand {
                // A small mark at its corner: this one is his, and the dial does not move it.
                let mark = CGRect(x: frame.maxX - 5, y: frame.minY - 2, width: 7, height: 7)
                context.setFillColor(TimelineSkin.color(.window).cgColor)
                context.fillEllipse(in: mark.insetBy(dx: -1.5, dy: -1.5))
                context.setFillColor(TimelineSkin.color(.text).cgColor)
                context.fillEllipse(in: mark)
            }
        }
    }

    /// What the line above the timeline says about a word under the pointer.
    static func says(_ word: TimelineContent.Rude) -> String {
        let hand = word.isByHand ? ", by your hand" : ""
        if word.isScream { return "A scream at \(ClipsTime.fine(word.from)) is \(word.isHidden ? "softer" : "loud")\(hand). Click makes it \(word.isHidden ? "loud again" : "softer")" }
        let name = word.text.isEmpty ? "A word" : "“\(word.text)”"
        return "\(name) at \(ClipsTime.fine(word.from)) is \(word.isHidden ? "hidden" : "heard")\(hand). Click \(word.isHidden ? "lets it be heard" : "hides it")"
    }
}
