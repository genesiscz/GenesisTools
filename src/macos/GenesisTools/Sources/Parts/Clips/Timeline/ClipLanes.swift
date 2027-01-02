import AppKit

// The rows of a clip: its words, its effects and its music, in the colours of the skin.
extension TimelinePainter {
    func drawClip(_ context: CGContext) {
        drawWords(context)
        drawRude(context)
        drawScenes(context)
        drawMoments(context)
        var names: [CGRect] = []
        for bar in content.bars {
            let frame = layout.barFrame(bar, scale: scale)
            guard let moved, moved.id == bar.id else {
                drawBlock(bar, in: frame, names: &names, context)
                continue
            }
            if moved.isCopy { drawBlock(bar, in: frame, names: &names, context) }
            drawBlock(bar, in: layout.barFrame(lane: bar.lane, row: bar.row, from: moved.from, to: moved.to, scale: scale), names: &names, context)
        }
        drawMusic(context)
        drawTrim(context)
    }

    /// A thing that a hand can take: it has an edge like a key.
    func key(_ frame: CGRect, _ color: NSColor, _ context: CGContext) {
        let corner = Self.corner(frame), edge = CGPath(roundedRect: frame.offsetBy(dx: 0, dy: TimelineLayout.edge), cornerWidth: corner, cornerHeight: corner, transform: nil)
        for shade in [color, NSColor.black.withAlphaComponent(0.3)] {
            context.addPath(edge)
            context.setFillColor(shade.cgColor)
            context.fillPath()
        }
        context.addPath(CGPath(roundedRect: frame, cornerWidth: corner, cornerHeight: corner, transform: nil))
        context.setFillColor(color.cgColor)
        context.fillPath()
    }

    private static func corner(_ frame: CGRect) -> CGFloat { min(11, frame.width / 2, frame.height * 0.32) }

    /// The line round a chosen block, with air between them.
    func ring(_ frame: CGRect, _ context: CGContext) {
        let corner = Self.corner(frame), line = CGRect(x: frame.minX - 3.5, y: frame.minY - 3.5, width: frame.width + 7, height: frame.height + TimelineLayout.edge + 7)
        context.addPath(CGPath(roundedRect: line, cornerWidth: corner + 3, cornerHeight: corner + 3, transform: nil))
        context.setStrokeColor(TimelineSkin.color(.text).cgColor)
        context.setLineWidth(2.5)
        context.strokePath()
    }

    // MARK: Words

    func drawWords(_ context: CGContext) {
        guard layout.wordsFrame.height > 0 else { return }
        for chip in TimelineWords.chips(content.words, content.phrases, edges: content.edges, scale: scale, row: layout.wordsFrame) {
            let ink: NSColor
            guard !chip.boxes.isEmpty else {
                // An empty box asks to be read, so a word without room is only a mark: here he says something.
                let mark = CGRect(x: chip.frame.minX, y: chip.frame.midY - 2, width: chip.frame.width, height: 4)
                context.addPath(CGPath(roundedRect: mark, cornerWidth: 2, cornerHeight: 2, transform: nil))
                context.setFillColor(TimelineSkin.color(.said, content.showsWords ? .full : .offered).cgColor)
                context.fillPath()
                continue
            }
            if content.showsWords {
                // His words have the colour of paper wherever they stand. Orange is for a shout.
                key(chip.frame, TimelineSkin.color(.said), context)
                ink = TimelineSkin.color(.ink)
            } else {
                // The clip has no captions, so its words are only there to find a moment.
                let corner = Self.corner(chip.frame)
                context.addPath(CGPath(roundedRect: chip.frame, cornerWidth: corner, cornerHeight: corner, transform: nil))
                context.setFillColor(TimelineSkin.color(.field).cgColor)
                context.fillPath()
                ink = TimelineSkin.color(.text)
            }
            if chip.goesOn, let last = chip.boxes.last {
                NSAttributedString(string: "…", attributes: [.font: chip.font, .foregroundColor: ink]).draw(at: CGPoint(x: last.frame.maxX, y: last.frame.midY - chip.font.pointSize * 0.62))
            }
            for box in chip.boxes {
                let word = content.words[box.word], isNow = playing.map { word.fromSec <= $0 && $0 < word.toSec } ?? false
                if word.index == hoveredWord || isNow {
                    context.addPath(CGPath(roundedRect: box.frame.insetBy(dx: -2, dy: min(6, box.frame.height * 0.16)), cornerWidth: 5, cornerHeight: 5, transform: nil))
                    context.setFillColor(ink.withAlphaComponent(isNow ? 0.2 : 0.12).cgColor)
                    context.fillPath()
                }
                NSAttributedString(string: word.text, attributes: [.font: chip.font, .foregroundColor: ink]).draw(at: CGPoint(x: box.frame.minX, y: box.frame.midY - chip.font.pointSize * 0.62))
            }
        }
    }

    // MARK: Effects

    /// What is only proposed: a dashed edge, and the page shows through.
    func idea(_ frame: CGRect, _ color: NSColor, _ context: CGContext) {
        let corner = Self.corner(frame), line = frame.insetBy(dx: 1, dy: 1)
        context.addPath(CGPath(roundedRect: frame, cornerWidth: corner, cornerHeight: corner, transform: nil))
        context.setFillColor(color.withAlphaComponent(0.26).cgColor)
        context.fillPath()
        context.saveGState()
        context.addPath(CGPath(roundedRect: line, cornerWidth: max(0, min(corner - 1, line.width / 2)), cornerHeight: max(0, min(corner - 1, line.height / 2)), transform: nil))
        context.setStrokeColor(color.cgColor)
        context.setLineWidth(1.5)
        context.setLineDash(phase: 0, lengths: [5, 4])
        context.strokePath()
        context.restoreGState()
    }

    /// What is in the clip stands there like a key; an idea has a dashed edge and lets the page through.
    private func drawBlock(_ bar: TimelineContent.Bar, in frame: CGRect, names: inout [CGRect], _ context: CGContext) {
        guard frame.maxX > 0, frame.minX < scale.width else { return }
        let isIn = bar.state == .accepted, color = TimelineSkin.tool(bar.tool), font = TimelineSkin.block(frame.height)
        if isIn { key(frame, color, context) } else { idea(frame, color, context) }
        if bar.id == selected { ring(frame, context) }

        let keys = keyPlaces(bar, in: frame), middle = frame.midY - (keys.isEmpty ? 0 : KeyRow(height: frame.height).lift)
        defer { if !keys.isEmpty { drawKeys(keys, of: bar, in: frame, context) } }
        let ink = TimelineSkin.color(isIn ? .ink : .text), sign: CGFloat = 20
        let inside = NSAttributedString(string: bar.title, attributes: [.font: font, .foregroundColor: ink]), size = inside.size()
        let left = max(playedLeft(frame), frame.minX), room = min(scale.width, frame.maxX) - left - 18
        if bar.id == selected, bar.stretches, frame.width > 34 { drawEdges(of: frame, ink, context) }
        // One rule for all: the whole name in its block, else right of it, else only on hover. Some letters say nothing.
        guard size.width <= room else {
            if frame.width >= 18, frame.height >= 15 { drawSign(bar, at: CGPoint(x: frame.midX, y: middle), isInk: isIn, context) }
            guard let beside = besidePlace(of: bar, frame, needs: size.width, names: names) else { return }
            names.append(CGRect(x: beside, y: frame.minY, width: size.width, height: frame.height))
            NSAttributedString(string: bar.title, attributes: [.font: font, .foregroundColor: TimelineSkin.color(.text)]).draw(at: CGPoint(x: beside, y: frame.midY - size.height / 2))
            return
        }
        var x = left + 11
        if size.width + sign <= room, frame.height >= 15 {
            drawSign(bar, at: CGPoint(x: x + 6, y: middle), isInk: isIn, context)
            x += sign
        }
        inside.draw(at: CGPoint(x: x, y: middle - size.height / 2))
    }

    /// A name begins where the clip plays: what is before it lies under the shade of the trim, and half a word would too.
    func playedLeft(_ frame: CGRect) -> CGFloat {
        let start = (trim ?? content.trim).map { scale.x($0.lowerBound) } ?? 0
        return start > 0 && start < frame.maxX - 24 ? start : 0
    }

    private func drawSign(_ bar: TimelineContent.Bar, at middle: CGPoint, isInk: Bool, _ context: CGContext) {
        guard let image = MainActor.assumeIsolated({ TimelineSkin.sign(bar.own ?? bar.tint.symbol, isInk: isInk) }) else { return }
        image.draw(in: CGRect(x: middle.x - image.size.width / 2, y: middle.y - image.size.height / 2, width: image.size.width, height: image.size.height),
                   from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
    }

    /// Where the whole name of a short block stands: right of it, when nothing else is there.
    private func besidePlace(of bar: TimelineContent.Bar, _ frame: CGRect, needs width: CGFloat, names: [CGRect]) -> CGFloat? {
        let left = frame.maxX + 10
        let others = content.bars.filter { $0.lane == bar.lane && $0.row == bar.row && $0.id != bar.id }.map { layout.barFrame($0, scale: scale) } + names.filter { $0.midY == frame.midY }
        return left >= 0 && left + width <= scale.width && !others.contains { $0.minX - 6 < left + width && $0.maxX + 6 > left } ? left : nil
    }

    /// Two short lines that say: pull here.
    private func drawEdges(of frame: CGRect, _ ink: NSColor, _ context: CGContext) {
        context.setFillColor(ink.withAlphaComponent(0.6).cgColor)
        for x in [frame.minX + 4, frame.maxX - 6] {
            context.addPath(CGPath(roundedRect: CGRect(x: x, y: frame.midY - frame.height * 0.25, width: 2, height: frame.height * 0.5), cornerWidth: 1, cornerHeight: 1, transform: nil))
        }
        context.fillPath()
    }

    private func drawMusic(_ context: CGContext) {
        guard layout.musicFrame.height > 0 else { return }
        for part in content.music {
            let block = TimelineSkin.block(layout.musicFrame.height)
            let left = scale.x(part.lowerBound), right = scale.x(part.upperBound)
            guard right > 0, left < scale.width else { continue }
            let frame = CGRect(x: left, y: layout.musicFrame.minY, width: max(6, right - left), height: layout.musicFrame.height)
            key(frame, TimelineSkin.color(.sound), context)
            guard let sign = MainActor.assumeIsolated({ TimelineSkin.sign("music.note", isInk: true) }), frame.width > 20 else { continue }
            let x = max(0, left) + 11
            sign.draw(in: CGRect(x: x, y: frame.midY - sign.size.height / 2, width: sign.size.width, height: sign.size.height), from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
            let words = NSAttributedString(string: "A song", attributes: [.font: block, .foregroundColor: TimelineSkin.color(.ink)]), size = words.size()
            if x + 20 + size.width + 8 <= frame.maxX { words.draw(at: CGPoint(x: x + 20, y: frame.midY - size.height / 2)) }
        }
    }

    // MARK: Around them

    /// Where the condition of the selected effect holds: small diamonds.
    func drawMoments(_ context: CGContext) {
        let row = layout.momentsFrame, color = TimelineSkin.tool(.effects)
        for moment in content.moments {
            let left = scale.x(moment.fromSec), right = scale.x(moment.toSec), y = row.midY - 1
            guard right > 0, left < scale.width else { continue }
            context.setFillColor(color.withAlphaComponent(0.4).cgColor)
            context.fill(CGRect(x: left, y: y - 1, width: max(1, right - left), height: 2))
            let middle = (left + right) / 2, size: CGFloat = 4.5
            context.addLines(between: [CGPoint(x: middle, y: y - size), CGPoint(x: middle + size, y: y), CGPoint(x: middle, y: y + size), CGPoint(x: middle - size, y: y)])
            context.closePath()
            context.setFillColor(color.cgColor)
            context.fillPath()
        }
    }

    /// The part that does not play is pale, and a quiet grip stands at each end of the part that does.
    func drawTrim(_ context: CGContext) {
        guard let trim = trim ?? content.trim else { return }
        let left = scale.x(trim.lowerBound), right = scale.x(trim.upperBound), top = TimelineLayout.ruler + 2, height = layout.size.height - top - 2
        context.setFillColor(TimelineSkin.color(.window).withAlphaComponent(0.72).cgColor)
        if left > 0 { context.fill(CGRect(x: 0, y: top, width: left, height: height)) }
        if right < scale.width { context.fill(CGRect(x: right, y: top, width: scale.width - right, height: height)) }
        for (x, isStart) in [(left, true), (right, false)] where x > -TimelineLayout.trailing && x < scale.width + TimelineLayout.trailing {
            let isPointed = isStart == hoveredTrim || self.trim != nil
            let bar = CGRect(x: isStart ? x - TimelineLayout.grip - 1 : x + 3, y: top, width: isPointed ? 4 : 3, height: height)
            context.addPath(CGPath(roundedRect: bar, cornerWidth: 1.5, cornerHeight: 1.5, transform: nil))
            context.setFillColor(TimelineSkin.color(.text).withAlphaComponent(isPointed ? 0.95 : 0.32).cgColor)
            context.fillPath()
        }
    }
}
