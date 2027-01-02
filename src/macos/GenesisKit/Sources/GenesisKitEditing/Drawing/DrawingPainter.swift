import AppKit

/// Paints a drawing for one moment of the movie. What stands still is painted once for each size and kept, so a frame of
/// a film costs two pictures and the few marks that move.
public final class DrawingPainter {
    public struct Moment {
        /// Of the source movie.
        public let us: Int64
        /// How much of the clip that plays is over, and its length in the film. A countdown runs on it.
        public let clip: (share: Double, seconds: Double)?

        public init(us: Int64, clip: (share: Double, seconds: Double)? = nil) {
            self.us = us
            self.clip = clip
        }
    }

    private let drawing: Drawing
    private var kept: (size: CGSize, still: CGImage?, past: CGImage?)?

    public init(_ drawing: Drawing) { self.drawing = drawing }

    /// The origin of the context is at the bottom left, as in a bitmap. `place` puts a point of the movie's picture (shares
    /// from its top left) on the canvas (points from its top left); without it the picture fills the canvas.
    public func draw(in context: CGContext, size: CGSize, at moment: Moment, place: ((CGPoint) -> CGPoint)? = nil) {
        if kept?.size != size {
            kept = (size, picture(size) { self.still($0, size) }, picture(size) { self.past($0, size) })
        }
        let whole = CGRect(origin: .zero, size: size)
        if let still = kept?.still { context.draw(still, in: whole) }
        Self.topDown(context, size) {
            let strips = timeStrips(size, moment.us)
            if let past = kept?.past, !strips.isEmpty {
                context.saveGState()
                // In one go: where two lanes overlap, a second time would be twice as strong.
                context.clip(to: strips)
                context.translateBy(x: 0, y: size.height)
                context.scaleBy(x: 1, y: -1)
                context.draw(past, in: whole)
                context.restoreGState()
            }
            for mark in drawing.marks { moving(mark, context, size, moment, place ?? { CGPoint(x: $0.x * size.width, y: $0.y * size.height) }) }
        }
    }

    // MARK: What stands still

    private func still(_ context: CGContext, _ size: CGSize) {
        for mark in drawing.marks {
            switch mark {
            case .panel(let panel): paint(panel, context, size)
            case .curve(let curve): paint(curve, context, size, strength: 0.35)
            case .events(let events): paint(events, context, size, strength: 0.5)
            case .gauge(let gauge): paint(gauge, context, size, upTo: nil)
            case .outline, .text, .countdown: break
            }
        }
    }

    /// The same curves and events in full strength. Only what is over is shown of it.
    private func past(_ context: CGContext, _ size: CGSize) {
        for mark in drawing.marks {
            switch mark {
            case .curve(let curve): paint(curve, context, size, strength: 1)
            case .events(let events): paint(events, context, size, strength: 1)
            case .gauge, .panel, .outline, .text, .countdown: break
            }
        }
    }

    /// For each curve and row of events, the part that is over.
    private func timeStrips(_ size: CGSize, _ us: Int64) -> [CGRect] {
        drawing.marks.compactMap { mark in
            let (box, shows): (Drawing.Box, Drawing.Span)
            switch mark {
            case .curve(let curve): (box, shows) = (curve.box, curve.shows)
            case .events(let events): (box, shows) = (events.box, events.shows)
            case .gauge, .panel, .outline, .text, .countdown: return nil
            }
            var rect = box.rect(in: size)
            rect.size.width *= min(1, max(0, shows.share(of: us)))
            return rect.width > 0 ? rect : nil
        }
    }

    private func paint(_ panel: Drawing.Panel, _ context: CGContext, _ size: CGSize) {
        let rect = panel.box.rect(in: size)
        let radius = panel.corner * min(rect.width, rect.height)
        context.saveGState()
        context.addPath(CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil))
        context.clip()
        context.setFillColor(panel.color.cgColor())
        context.fill(rect)
        if let edge = panel.edge {
            context.setFillColor(edge.cgColor())
            context.fill(CGRect(x: rect.minX, y: rect.minY, width: Self.width(panel.line, size) * 1.5, height: rect.height))
        }
        context.restoreGState()
    }

    private func paint(_ curve: Drawing.Curve, _ context: CGContext, _ size: CGSize, strength: CGFloat) {
        let rect = curve.box.rect(in: size)
        let y = { (value: Double) in rect.maxY - Self.share(value, curve.low, curve.high) * rect.height }
        if let usual = curve.usual {
            context.saveGState()
            context.setLineDash(phase: 0, lengths: [size.height * 0.006, size.height * 0.005])
            context.setStrokeColor(curve.color.cgColor(0.45))
            context.setLineWidth(Self.width(nil, size) / 2)
            context.strokeLineSegments(between: [CGPoint(x: rect.minX, y: y(usual)), CGPoint(x: rect.maxX, y: y(usual))])
            context.restoreGState()
        }
        context.saveGState()
        context.clip(to: rect)
        switch curve.as {
        case .line:
            context.setStrokeColor(curve.color.cgColor(strength))
            context.setLineWidth(Self.width(curve.line, size))
            context.setLineJoin(.round)
            context.setLineCap(.round)
            for run in runs(curve, rect, y) { context.addLines(between: run.count > 1 ? run : [run[0], run[0]]) }
            context.strokePath()
        case .bars:
            context.setFillColor(curve.color.cgColor(strength))
            let step = max(2, size.height * 0.0035)
            var tallest = [CGFloat](repeating: 0, count: Int(rect.width / step) + 1)
            for (at, value) in zip(curve.atUs, curve.values) {
                let x = curve.shows.share(of: at)
                guard let value, x >= 0, x < 1 else { continue }
                let bar = Int(x * rect.width / step)
                tallest[bar] = max(tallest[bar], Self.share(value, curve.low, curve.high))
            }
            for (bar, share) in tallest.enumerated() where share > 0 {
                let height = max(step / 2, share * rect.height)
                context.fill(CGRect(x: rect.minX + CGFloat(bar) * step, y: rect.midY - height / 2, width: step * 0.6, height: height))
            }
        }
        context.restoreGState()
    }

    /// The stretches of a curve between two holes. A hole stays a hole: a line over it would be a value that nobody read.
    private func runs(_ curve: Drawing.Curve, _ rect: CGRect, _ y: (Double) -> CGFloat) -> [[CGPoint]] {
        var runs: [[CGPoint]] = [], open = false
        for (at, value) in zip(curve.atUs, curve.values) {
            guard let value else { open = false; continue }
            if !open { runs.append([]) }
            open = true
            runs[runs.count - 1].append(CGPoint(x: rect.minX + curve.shows.share(of: at) * rect.width, y: y(value)))
        }
        return runs
    }

    private func paint(_ events: Drawing.Events, _ context: CGContext, _ size: CGSize, strength: CGFloat) {
        let rect = events.box.rect(in: size), line = Self.width(events.line, size), letters = size.height * 0.016
        for event in events.spans {
            let from = rect.minX + events.shows.share(of: event.fromUs) * rect.width
            let to = rect.minX + events.shows.share(of: event.toUs) * rect.width
            guard to >= rect.minX, from <= rect.maxX else { continue }
            // A span without a name is a shade behind the curve, and one with a name is a flag.
            guard !event.label.isEmpty else {
                context.setFillColor(events.color.cgColor(0.3 * strength))
                context.fill(CGRect(x: from, y: rect.minY, width: max(line, to - from), height: rect.height).intersection(rect))
                continue
            }
            context.setFillColor(events.color.cgColor(strength))
            context.fill(CGRect(x: from, y: rect.minY + letters * 1.3, width: line, height: rect.height - letters * 1.3))
            say(event.label, in: CGRect(x: from, y: rect.minY, width: letters * 12, height: letters * 1.4), size: letters,
                weight: .semibold, digits: true, color: events.color.cgColor(strength), context)
        }
    }

    // MARK: What moves

    private func moving(_ mark: Drawing.Mark, _ context: CGContext, _ size: CGSize, _ moment: Moment, _ place: (CGPoint) -> CGPoint) {
        switch mark {
        case .panel, .events: break
        case .curve(let curve): playhead(curve, context, size, moment.us)
        case .gauge(let gauge):
            if let value = gauge.atUs.index(at: moment.us).flatMap({ gauge.values[$0] }) { paint(gauge, context, size, upTo: value) }
        case .outline(let outline): paint(outline, context, size, moment.us, place)
        case .text(let words):
            guard let said = words.spans.first(where: { $0.fromUs <= moment.us && moment.us < $0.toUs }) else { return }
            let weight: NSFont.Weight = switch words.weight { case .regular: .regular; case .semibold: .semibold; case .bold: .bold }
            let align: NSTextAlignment = switch words.align { case .left: .left; case .center: .center; case .right: .right }
            say(said.text, in: words.box.rect(in: size), size: words.size * size.height, weight: weight, digits: words.digits,
                align: align, color: words.color.cgColor(), context)
        case .countdown(let countdown):
            if let clip = moment.clip { paint(countdown, context, size, clip) }
        }
    }

    private func playhead(_ curve: Drawing.Curve, _ context: CGContext, _ size: CGSize, _ us: Int64) {
        let rect = curve.box.rect(in: size), share = curve.shows.share(of: us)
        guard (0...1).contains(share) else { return }
        let x = rect.minX + share * rect.width
        context.setFillColor(CGColor(gray: 1, alpha: 0.9))
        context.fill(CGRect(x: x - Self.width(nil, size) / 2, y: rect.minY, width: Self.width(nil, size), height: rect.height))
        guard curve.as == .line, let value = curve.atUs.index(at: us).flatMap({ curve.values[$0] }) else { return }
        let dot = size.height * 0.005, y = rect.maxY - Self.share(value, curve.low, curve.high) * rect.height
        context.fillEllipse(in: CGRect(x: x - dot, y: y - dot, width: 2 * dot, height: 2 * dot))
    }

    /// Without a value the whole scale, dark. With one, the part of it up to the value.
    private func paint(_ gauge: Drawing.Gauge, _ context: CGContext, _ size: CGSize, upTo value: Double?) {
        let rect = gauge.box.rect(in: size), end = value.map { Self.share($0, gauge.low, gauge.high) } ?? 1
        let color = gauge.color.cgColor(value == nil ? 0.25 : 1)
        let count = gauge.as == .arc ? 41 : max(8, Int(rect.width / max(3, size.height * 0.006)))
        context.setLineWidth(Self.width(gauge.line, size))
        context.setStrokeColor(color)
        context.setFillColor(color)
        let radius = min(rect.width, rect.height) / 2
        // Three quarters of a circle, open at the bottom.
        func tick(_ share: Double, _ length: CGFloat) -> [CGPoint] {
            let angle = .pi * (0.75 + 1.5 * share), way = CGPoint(x: cos(angle), y: sin(angle))
            return [radius, radius * (1 - length)].map { CGPoint(x: rect.midX + way.x * $0, y: rect.midY + way.y * $0) }
        }
        for i in 0..<count where value == nil || Double(i) / Double(count - 1) <= end {
            switch gauge.as {
            case .arc: context.strokeLineSegments(between: tick(Double(i) / Double(count - 1), 0.14))
            case .bar:
                let step = rect.width / CGFloat(count)
                context.fill(CGRect(x: rect.minX + CGFloat(i) * step, y: rect.minY, width: step * 0.55, height: rect.height))
            }
        }
        guard value == nil, let usual = gauge.usual else { return }
        let share = Self.share(usual, gauge.low, gauge.high)
        context.setStrokeColor(CGColor(gray: 1, alpha: 0.85))
        context.strokeLineSegments(between: gauge.as == .arc ? tick(share, 0.26) : [
            CGPoint(x: rect.minX + share * rect.width, y: rect.minY - rect.height * 0.3),
            CGPoint(x: rect.minX + share * rect.width, y: rect.maxY + rect.height * 0.3),
        ])
    }

    private func paint(_ outline: Drawing.Outline, _ context: CGContext, _ size: CGSize, _ us: Int64, _ place: (CGPoint) -> CGPoint) {
        guard let index = outline.atUs.index(at: us), let places = outline.points[index] else { return }
        let points = places.map { place(CGPoint(x: $0[0], y: $0[1])) }
        let line = Self.width(outline.line, size)
        context.setStrokeColor(outline.color.cgColor())
        context.setFillColor(outline.color.cgColor())
        context.setLineWidth(line)
        let around = points.dropFirst().reduce(CGRect(origin: points[0], size: .zero)) { $0.union(CGRect(origin: $1, size: .zero)) }
        switch outline.as {
        case .line, .closed:
            context.addLines(between: points)
            if outline.as == .closed { context.closePath() }
            context.strokePath()
        case .points:
            for point in points { context.fillEllipse(in: CGRect(origin: point, size: .zero).insetBy(dx: -1.5 * line, dy: -1.5 * line)) }
        case .corners:
            let arm = 0.18 * min(around.width, around.height)
            for (x, toX) in [(around.minX, arm), (around.maxX, -arm)] {
                for (y, toY) in [(around.minY, arm), (around.maxY, -arm)] {
                    context.addLines(between: [CGPoint(x: x + toX, y: y), CGPoint(x: x, y: y), CGPoint(x: x, y: y + toY)])
                }
            }
            context.strokePath()
        }
        if let said = outline.label?.first(where: { $0.fromUs <= us && us < $0.toUs }) {
            let isOpen = outline.as != .corners
            tag(said.text, beside: around, left: isOpen ? points.min { $0.x < $1.x } : nil, right: isOpen ? points.max { $0.x < $1.x } : nil,
                color: outline.color.cgColor(), context, size)
        }
    }

    /// A small dark field left of the outline, or right of it when the canvas ends there, with a thin line to its outermost
    /// point, or to the middle of its side.
    private func tag(_ text: String, beside rect: CGRect, left leftmost: CGPoint?, right rightmost: CGPoint?, color: CGColor,
                     _ context: CGContext, _ size: CGSize) {
        let letters = size.height * 0.018
        let words = Self.attributed(text, size: letters, weight: .semibold, digits: true, align: .center, color: color)
        let field = CGSize(width: words.size().width + letters, height: letters * 1.7), away = size.height * 0.035
        let left = rect.minX - away - field.width
        let isLeft = left >= 0
        let frame = CGRect(x: isLeft ? left : min(rect.maxX + away, size.width - field.width),
                           y: min(max(0, rect.midY - field.height - away / 2), size.height - field.height),
                           width: field.width, height: field.height)
        context.setLineWidth(Self.width(nil, size) / 2)
        context.setStrokeColor(color)
        context.strokeLineSegments(between: [CGPoint(x: isLeft ? frame.maxX : frame.minX, y: frame.midY),
                                             isLeft ? leftmost ?? CGPoint(x: rect.minX, y: rect.midY) : rightmost ?? CGPoint(x: rect.maxX, y: rect.midY)])
        context.setFillColor(CGColor(srgbRed: 0.04, green: 0.07, blue: 0.08, alpha: 0.85))
        context.addPath(CGPath(roundedRect: frame, cornerWidth: letters * 0.3, cornerHeight: letters * 0.3, transform: nil))
        context.fillPath()
        words.draw(with: frame.insetBy(dx: 0, dy: letters * 0.22), options: .usesLineFragmentOrigin)
    }

    private func paint(_ countdown: Drawing.Countdown, _ context: CGContext, _ size: CGSize, _ clip: (share: Double, seconds: Double)) {
        let rect = countdown.box.rect(in: size), bar = max(2, rect.height * 0.1), letters = rect.height * 0.5
        let share = min(1, max(0, clip.share))
        say(countdown.text, in: rect, size: letters, color: CGColor(gray: 1, alpha: 0.95), context)
        say(String(format: "%.1f s", (1 - share) * clip.seconds), in: rect, size: letters, weight: .semibold, digits: true,
            align: .right, color: countdown.color.cgColor(), context)
        for (width, strength) in [(1, 0.25), (share, 1)] {
            context.setFillColor(countdown.color.cgColor(strength))
            context.fill(CGRect(x: rect.minX, y: rect.maxY - bar, width: rect.width * width, height: bar))
        }
    }

    // MARK: Tools

    private static func share(_ value: Double, _ low: Double, _ high: Double) -> CGFloat {
        CGFloat(min(1, max(0, (value - low) / (high - low))))
    }

    private static func width(_ line: Double?, _ size: CGSize) -> CGFloat { max(1, (line ?? 0.0022) * size.height) }

    private func say(_ text: String, in rect: CGRect, size: CGFloat, weight: NSFont.Weight = .regular, digits: Bool = false,
                     align: NSTextAlignment = .left, color: CGColor, _ context: CGContext) {
        Self.attributed(text, size: size, weight: weight, digits: digits, align: align, color: color)
            .draw(with: rect, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
    }

    private static func attributed(_ text: String, size: CGFloat, weight: NSFont.Weight, digits: Bool, align: NSTextAlignment,
                                   color: CGColor) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = align
        let font = digits ? NSFont.monospacedDigitSystemFont(ofSize: size, weight: weight) : .systemFont(ofSize: size, weight: weight)
        return NSAttributedString(string: text, attributes: [
            .font: font, .foregroundColor: NSColor(cgColor: color) ?? .white, .paragraphStyle: paragraph,
        ])
    }

    /// From here on y counts from the top, and texts stand upright.
    private static func topDown(_ context: CGContext, _ size: CGSize, _ paint: () -> Void) {
        let before = NSGraphicsContext.current
        context.saveGState()
        context.translateBy(x: 0, y: size.height)
        context.scaleBy(x: 1, y: -1)
        NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
        paint()
        NSGraphicsContext.current = before
        context.restoreGState()
    }

    private func picture(_ size: CGSize, _ paint: (CGContext) -> Void) -> CGImage? {
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: Int(size.width.rounded(.up)), height: Int(size.height.rounded(.up)), bitsPerComponent: 8,
                                      bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        Self.topDown(context, size) { paint(context) }
        return context.makeImage()
    }
}
