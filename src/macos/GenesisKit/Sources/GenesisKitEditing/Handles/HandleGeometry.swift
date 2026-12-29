import CoreGraphics

/// The four corners of a thing on the picture, counted from its top left.
public enum HandleCorner: CaseIterable, Hashable, Sendable {
    case topLeft, topRight, bottomLeft, bottomRight

    public var isRight: Bool { self == .topRight || self == .bottomRight }
    public var isBottom: Bool { self == .bottomLeft || self == .bottomRight }

    public func point(of rect: CGRect) -> CGPoint {
        CGPoint(x: isRight ? rect.maxX : rect.minX, y: isBottom ? rect.maxY : rect.minY)
    }
}

/// Where a hand holds a frame: a corner, or the middle of one side.
public struct HandleGrip: Hashable, Sendable {
    /// -1 is the left or the top side, 1 the right or the bottom one, 0 neither.
    public let across: Int
    public let down: Int

    public init(across: Int, down: Int) {
        self.across = across
        self.down = down
    }

    public init(_ corner: HandleCorner) { self.init(across: corner.isRight ? 1 : -1, down: corner.isBottom ? 1 : -1) }

    public var isCorner: Bool { across != 0 && down != 0 }

    /// The eight grips of a frame, from its top left, row by row.
    public static let all = [-1, 0, 1].flatMap { down in [-1, 0, 1].map { HandleGrip(across: $0, down: down) } }.filter { $0.across != 0 || $0.down != 0 }

    /// Where it stands, kept inside `room` so that a grip at the picture's edge stays whole.
    public func point(of rect: CGRect, in room: CGRect? = nil) -> CGPoint {
        let point = CGPoint(x: rect.midX + CGFloat(across) * rect.width / 2, y: rect.midY + CGFloat(down) * rect.height / 2)
        guard let room else { return point }
        return CGPoint(x: min(max(point.x, room.minX), room.maxX), y: min(max(point.y, room.minY), room.maxY))
    }
}

public enum HandleGeometry {
    /// The sides that the grip holds move and the other ones stay: at least `least` apart, and inside `room`. A thing
    /// that has less than `least` between its fixed side and the edge of the room gets what there is.
    public static func pulled(_ rect: CGRect, grip: HandleGrip, by delta: CGSize, least: CGSize, in room: CGRect) -> CGRect {
        var (left, top, right, bottom) = (rect.minX, rect.minY, rect.maxX, rect.maxY)
        if grip.across < 0 { left = min(max(room.minX, left + delta.width), right - min(least.width, max(0, right - room.minX))) }
        if grip.across > 0 { right = max(min(room.maxX, right + delta.width), left + min(least.width, max(0, room.maxX - left))) }
        if grip.down < 0 { top = min(max(room.minY, top + delta.height), bottom - min(least.height, max(0, bottom - room.minY))) }
        if grip.down > 0 { bottom = max(min(room.maxY, bottom + delta.height), top + min(least.height, max(0, room.maxY - top))) }
        return CGRect(x: left, y: top, width: right - left, height: bottom - top)
    }

    /// A corner dragged by `delta` while the rect keeps its shape: the opposite corner stays, the corner follows the
    /// hand along the diagonal, and the width stays inside `width`.
    public static func scaled(_ rect: CGRect, corner: HandleCorner, by delta: CGSize, width range: ClosedRange<CGFloat>) -> CGRect {
        guard rect.width > 0 else { return rect }
        let slope = rect.height / rect.width
        let grow = ((corner.isRight ? delta.width : -delta.width) + (corner.isBottom ? delta.height : -delta.height) * slope) / (1 + slope * slope)
        let width = min(range.upperBound, max(range.lowerBound, rect.width + grow))
        let height = width * slope
        return CGRect(x: corner.isRight ? rect.minX : rect.maxX - width, y: corner.isBottom ? rect.minY : rect.maxY - height,
                      width: width, height: height)
    }

    /// A corner dragged by `delta` with each edge free, at least `least` each way; the opposite corner stays.
    public static func stretched(_ rect: CGRect, corner: HandleCorner, by delta: CGSize, least: CGSize) -> CGRect {
        let width = max(least.width, rect.width + (corner.isRight ? delta.width : -delta.width))
        let height = max(least.height, rect.height + (corner.isBottom ? delta.height : -delta.height))
        return CGRect(x: corner.isRight ? rect.minX : rect.maxX - width, y: corner.isBottom ? rect.minY : rect.maxY - height,
                      width: width, height: height)
    }

    // MARK: A turned thing

    /// A point turned about another one by degrees, clockwise as a viewer sees it (y goes down).
    public static func turned(_ point: CGPoint, about middle: CGPoint, by degrees: Double) -> CGPoint {
        let angle = degrees * .pi / 180, x = point.x - middle.x, y = point.y - middle.y
        return CGPoint(x: middle.x + x * cos(angle) - y * sin(angle), y: middle.y + x * sin(angle) + y * cos(angle))
    }

    /// How far a hand went along the sides of a turned thing.
    public static func along(_ delta: CGSize, turn: Double) -> CGSize {
        guard turn != 0 else { return delta }
        let point = turned(CGPoint(x: delta.width, y: delta.height), about: .zero, by: -turn)
        return CGSize(width: point.x, height: point.y)
    }

    /// Where a turned thing stands after its sides changed from `old` to `new`, both as if it were straight. It turns about its
    /// own middle, so a new middle moves the side that shall stay; this puts it back.
    public static func settled(_ new: CGRect, from old: CGRect, turn: Double) -> CGRect {
        guard turn != 0 else { return new }
        let middle = turned(CGPoint(x: new.midX, y: new.midY), about: CGPoint(x: old.midX, y: old.midY), by: turn)
        return CGRect(x: middle.x - new.width / 2, y: middle.y - new.height / 2, width: new.width, height: new.height)
    }

    /// The turn after a hand went from one point to another round the middle. It holds on to every eighth of a circle, and in
    /// `steps` (⇧) it goes by 15 degrees. Always between -180 and 180.
    public static func turn(_ start: Double, from: CGPoint, to: CGPoint, about middle: CGPoint, isFree: Bool = false, inSteps: Bool = false) -> Double {
        let angle = { (point: CGPoint) in atan2(point.y - middle.y, point.x - middle.x) * 180 / .pi }
        var next = start + angle(to) - angle(from)
        next -= (next / 360).rounded() * 360
        if inSteps { return (next / 15).rounded() * 15 }
        let near = (next / 45).rounded() * 45
        return !isFree && abs(near - next) < 3 ? near : (next * 10).rounded() / 10
    }

    /// The rect moved as little as needed for its middle to lie in a picture of `size`.
    public static func held(_ rect: CGRect, middleIn size: CGSize) -> CGRect {
        rect.offsetBy(dx: min(size.width, max(0, rect.midX)) - rect.midX, dy: min(size.height, max(0, rect.midY)) - rect.midY)
    }
}

/// The lines that a moved thing holds on to, and the ones it holds now.
public enum HandleSnap {
    /// A line across the picture, and which part of the thing lands on it.
    public struct Line: Equatable, Sendable {
        public enum Anchor: Equatable, Sendable { case low, middle, high }
        public let at: CGFloat
        public let anchor: Anchor

        public init(_ at: CGFloat, _ anchor: Anchor) {
            self.at = at
            self.anchor = anchor
        }
    }

    public struct Guides: Equatable, Sendable {
        public var x: CGFloat?
        public var y: CGFloat?

        public init(x: CGFloat? = nil, y: CGFloat? = nil) {
            self.x = x
            self.y = y
        }
    }

    /// Pulls the rect onto the nearest line each way within `reach`.
    public static func snapped(_ rect: CGRect, x: [Line], y: [Line], reach: CGFloat) -> (rect: CGRect, guides: Guides) {
        let across = pull(x, low: rect.minX, high: rect.maxX, reach), down = pull(y, low: rect.minY, high: rect.maxY, reach)
        return (rect.offsetBy(dx: across?.by ?? 0, dy: down?.by ?? 0), Guides(x: across?.line, y: down?.line))
    }

    /// Only the side or the corner that the hand holds goes to a line; the lines say where its sides like to stand.
    public static func snapped(_ rect: CGRect, grip: HandleGrip, x: [CGFloat], y: [CGFloat], reach: CGFloat, least: CGSize,
                               in room: CGRect) -> (rect: CGRect, guides: Guides) {
        let hand = CGRect(origin: CGPoint(x: grip.across < 0 ? rect.minX : rect.maxX, y: grip.down < 0 ? rect.minY : rect.maxY), size: .zero)
        let (held, guides) = snapped(hand, x: grip.across == 0 ? [] : x.map { Line($0, .low) }, y: grip.down == 0 ? [] : y.map { Line($0, .low) },
                                     reach: reach)
        let by = CGSize(width: held.minX - hand.minX, height: held.minY - hand.minY)
        let pulled = by == .zero ? rect : HandleGeometry.pulled(rect, grip: grip, by: by, least: least, in: room)
        // The least size or the room can stop a side short of its line, and then there is nothing to show.
        let reached = { (line: CGFloat?, side: CGFloat) in line.flatMap { abs($0 - side) < 0.001 ? $0 : nil } }
        return (pulled, Guides(x: reached(guides.x, grip.across < 0 ? pulled.minX : pulled.maxX),
                               y: reached(guides.y, grip.down < 0 ? pulled.minY : pulled.maxY)))
    }

    private static func pull(_ lines: [Line], low: CGFloat, high: CGFloat, _ reach: CGFloat) -> (by: CGFloat, line: CGFloat)? {
        lines.map { line -> (by: CGFloat, line: CGFloat) in
            let now = switch line.anchor {
            case .low: low
            case .middle: (low + high) / 2
            case .high: high
            }
            return (line.at - now, line.at)
        }
        .filter { abs($0.by) < reach }
        .min { abs($0.by) < abs($1.by) }
    }
}
