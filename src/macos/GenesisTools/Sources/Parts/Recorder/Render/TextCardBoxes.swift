import CoreGraphics
import Foundation

/// How far a box and its bar have opened, 0...1.
struct TextCardOpening: Equatable {
    var how = TextLook.PlateWay.none
    var bar = 1.0
    var plate = 1.0

    var isOpen: Bool { bar >= 1 && plate >= 1 }
}

/// The box of a text or a line with its bar, as far as it has opened: pixels from the centre of the card, y down as the
/// layout counts. Its edges stand on whole pixels when it is open, so they are sharp.
struct TextCardPlate: Equatable {
    /// The box when it is open.
    let full: CGRect
    private(set) var rect: CGRect
    private(set) var bar: CGRect?
    let opening: TextCardOpening
    let side: TextLook.BarSide?
    /// How far the bar stays away from the corners.
    let inset: Double
    /// Letters on their way are seen only in here.
    private(set) var window: CGRect?

    init(round letters: CGRect, box: TextLook.Box, px: Double, opening: TextCardOpening) {
        let thick: Double = box.bar.map { max(1, ($0.width * px).rounded()) } ?? 0
        side = box.bar?.side
        self.opening = opening
        var left = letters.minX - box.padX * px
        var right = letters.maxX + box.padX * px
        var top = letters.minY - box.padY * px
        var bottom = letters.maxY + box.padY * px
        switch side {
        case .left: left -= thick
        case .right: right += thick
        case .top: top -= thick
        case .bottom: bottom += thick
        case nil: break
        }
        (left, right, top, bottom) = (left.rounded(), right.rounded(), top.rounded(), bottom.rounded())
        full = CGRect(x: left, y: top, width: right - left, height: bottom - top)
        rect = full
        let moves = opening.how == .wipe || opening.how == .grow
        let long: Double = side == .top || side == .bottom ? full.width : full.height
        inset = min(((box.bar?.inset ?? 0) * px).rounded(), long * 0.45)
        guard let side else {
            if moves {
                rect.size.width = full.width * opening.plate
                if opening.how == .grow { rect.origin.x = full.midX - rect.width / 2 }
                window = rect
            }
            return
        }
        var strip = switch side {
        case .left: CGRect(x: left, y: top + inset, width: thick, height: long - 2 * inset)
        case .right: CGRect(x: right - thick, y: top + inset, width: thick, height: long - 2 * inset)
        case .top: CGRect(x: left + inset, y: top, width: long - 2 * inset, height: thick)
        case .bottom: CGRect(x: left + inset, y: bottom - thick, width: long - 2 * inset, height: thick)
        }
        defer { bar = strip }
        guard moves else { return }
        let far = 1.0e5
        // The bar begins at its foot or on the left, and the box leaves from the bar.
        let start: Double = opening.how == .grow ? (1 - opening.bar) / 2 : 0
        switch side {
        case .left, .right:
            strip = CGRect(x: strip.minX, y: strip.maxY - strip.height * (start + opening.bar), width: thick, height: strip.height * opening.bar)
            rect.size.width = full.width * opening.plate
            if side == .right { rect.origin.x = right - rect.width }
        case .top, .bottom:
            strip = CGRect(x: strip.minX + strip.width * start, y: strip.minY, width: strip.width * opening.bar, height: thick)
            rect.size.height = full.height * opening.plate
            if side == .bottom { rect.origin.y = bottom - rect.height }
        }
        guard box.opacity <= 0 else {
            window = rect
            return
        }
        // Without a plate the letters come out from behind the bar.
        window = switch side {
        case .left: CGRect(x: left + thick, y: -far, width: 2 * far, height: 2 * far)
        case .right: CGRect(x: right - thick - 2 * far, y: -far, width: 2 * far, height: 2 * far)
        case .top: CGRect(x: -far, y: top + thick, width: 2 * far, height: 2 * far)
        case .bottom: CGRect(x: -far, y: bottom - thick - 2 * far, width: 2 * far, height: 2 * far)
        }
    }

    /// The outline of the box as far as it has opened, y up. The corners beside a bar are no rounder than its inset.
    func path(_ box: TextLook.Box, px: Double, seed: Int) -> CGPath {
        let up = { (rect: CGRect) in CGRect(x: rect.minX, y: -rect.maxY, width: rect.width, height: rect.height) }
        switch box.shape {
        case .round, .square, .pill:
            let radius = box.shape == .square ? 0 : box.shape == .pill ? full.height / 2 : box.radius * px
            return Self.corners(up(rect), radius: radius, beside: side, bar: min(radius, inset))
        case .marker, .paper, .bubble, .underline:
            let whole = TextCardBoxes.path(box.shape, rect: up(full), radius: box.radius * px, px: px, seed: seed)
            return rect == full ? whole : whole.intersection(CGPath(rect: up(rect).insetBy(dx: 0, dy: -px), transform: nil))
        }
    }

    private static func corners(_ rect: CGRect, radius: Double, beside side: TextLook.BarSide?, bar: Double) -> CGPath {
        guard rect.width > 0, rect.height > 0 else { return CGMutablePath() }
        let of = { (sides: TextLook.BarSide...) -> Double in
            let own = side.map { sides.contains($0) } == true ? bar : radius
            return min(own, rect.width / 2, rect.height / 2)
        }
        let path = CGMutablePath()
        path.move(to: CGPoint(x: rect.minX, y: rect.midY))
        path.addArc(tangent1End: CGPoint(x: rect.minX, y: rect.maxY), tangent2End: CGPoint(x: rect.midX, y: rect.maxY), radius: of(.left, .top))
        path.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.maxY), tangent2End: CGPoint(x: rect.maxX, y: rect.midY), radius: of(.right, .top))
        path.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.minY), tangent2End: CGPoint(x: rect.midX, y: rect.minY), radius: of(.right, .bottom))
        path.addArc(tangent1End: CGPoint(x: rect.minX, y: rect.minY), tangent2End: CGPoint(x: rect.minX, y: rect.midY), radius: of(.left, .bottom))
        path.closeSubpath()
        return path
    }
}

/// The shapes of the box behind a text, a line or a word.
enum TextCardBoxes {
    static func path(_ shape: TextLook.BoxShape, rect: CGRect, radius: Double, px: Double, seed: Int) -> CGPath {
        switch shape {
        case .square: CGPath(rect: rect, transform: nil)
        case .round: rounded(rect, radius)
        case .pill: rounded(rect, rect.height / 2)
        case .marker: marker(rect, px: px, seed: seed)
        case .paper: paper(rect, px: px, seed: seed)
        case .bubble: bubble(rect, radius: radius, px: px)
        case .underline: underline(rect, px: px, seed: seed)
        }
    }

    private static func rounded(_ rect: CGRect, _ radius: Double) -> CGPath {
        let radius = min(radius, rect.width / 2, rect.height / 2)
        return CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    }

    /// The same numbers for the same word, so a hand-made edge never trembles from frame to frame.
    struct Dice {
        private var state: UInt64

        init(_ seed: Int) { state = UInt64(bitPattern: Int64(seed)) &* 0x9E37_79B9_7F4A_7C15 | 1 }

        /// -1...1
        mutating func roll() -> Double {
            state ^= state << 13
            state ^= state >> 7
            state ^= state << 17
            return Double(state % 2001) / 1000 - 1
        }
    }

    /// A stroke of a broad pen: it leans a little, and its ends are not straight.
    private static func marker(_ rect: CGRect, px: Double, seed: Int) -> CGPath {
        var dice = Dice(seed)
        let lean = rect.height * 0.1
        let path = CGMutablePath()
        let steps = max(4, Int(rect.width / (px * 0.7)))
        let top = (0...steps).map { step in
            CGPoint(x: rect.minX + rect.width * Double(step) / Double(steps) + (step == 0 ? lean : 0),
                    y: rect.maxY + dice.roll() * px * 0.022 - lean * 0.35 + lean * 0.7 * Double(step) / Double(steps))
        }
        let bottom = (0...steps).map { step in
            CGPoint(x: rect.maxX - rect.width * Double(step) / Double(steps) - (step == 0 ? lean : 0),
                    y: rect.minY + dice.roll() * px * 0.022 + lean * 0.35 - lean * 0.7 * Double(step) / Double(steps))
        }
        path.addLines(between: top)
        path.addQuadCurve(to: bottom[0], control: CGPoint(x: rect.maxX + px * 0.12, y: rect.midY + dice.roll() * px * 0.1))
        path.addLines(between: bottom)
        path.addQuadCurve(to: top[0], control: CGPoint(x: rect.minX - px * 0.1, y: rect.midY + dice.roll() * px * 0.1))
        path.closeSubpath()
        return path
    }

    /// A strip that was torn off: the long sides are rough.
    private static func paper(_ rect: CGRect, px: Double, seed: Int) -> CGPath {
        var dice = Dice(seed)
        let step = px * 0.11
        let count = max(6, Int(rect.width / step))
        let rough = px * 0.035
        let path = CGMutablePath()
        let along = { (share: Double) in rect.minX + rect.width * share }
        path.addLines(between: (0...count).map { CGPoint(x: along(Double($0) / Double(count)), y: rect.maxY + dice.roll() * rough) })
        path.addLine(to: CGPoint(x: rect.maxX + dice.roll() * rough, y: rect.midY))
        for at in (0...count).reversed() {
            path.addLine(to: CGPoint(x: along(Double(at) / Double(count)), y: rect.minY + dice.roll() * rough))
        }
        path.addLine(to: CGPoint(x: rect.minX + dice.roll() * rough, y: rect.midY))
        path.closeSubpath()
        return path
    }

    /// A speech bubble; its tail points down to the left.
    private static func bubble(_ rect: CGRect, radius: Double, px: Double) -> CGPath {
        let path = CGMutablePath()
        path.addPath(rounded(rect, max(radius, px * 0.3)))
        let foot = rect.minX + min(rect.width * 0.3, px * 1.2)
        path.move(to: CGPoint(x: foot, y: rect.minY + 2))
        path.addLine(to: CGPoint(x: foot - px * 0.32, y: rect.minY - px * 0.34))
        path.addLine(to: CGPoint(x: foot + px * 0.42, y: rect.minY + 2))
        path.closeSubpath()
        return path
    }

    /// A stroke under the letters.
    private static func underline(_ rect: CGRect, px: Double, seed: Int) -> CGPath {
        var dice = Dice(seed)
        let thick = px * 0.12
        let y = rect.minY - thick * 0.2
        let path = CGMutablePath()
        path.move(to: CGPoint(x: rect.minX, y: y + dice.roll() * thick * 0.3))
        path.addQuadCurve(to: CGPoint(x: rect.maxX, y: y + thick * 0.5), control: CGPoint(x: rect.midX, y: y + thick * 0.9))
        path.addLine(to: CGPoint(x: rect.maxX - thick * 0.3, y: y - thick * 0.45))
        path.addQuadCurve(to: CGPoint(x: rect.minX + thick * 0.4, y: y - thick), control: CGPoint(x: rect.midX, y: y - thick * 0.15))
        path.closeSubpath()
        return path
    }
}
