import CoreGraphics

/// Which of the things that lie over each other a click takes: the top one, and a second click at the same place the one below
/// it. After the lowest one comes the top one again.
public struct HandleStack<ID: Hashable> {
    private var last: CGPoint?
    /// A hand that clicks twice moves by a point or two.
    private let reach: CGFloat = 5

    public init() {}

    /// `hits`: what lies under the click, the top one first.
    public mutating func pick(_ hits: [ID], at point: CGPoint, chosen: ID?) -> ID? {
        defer { last = point }
        guard let chosen, let at = hits.firstIndex(of: chosen), let last, hypot(last.x - point.x, last.y - point.y) <= reach else { return hits.first }
        return hits[(at + 1) % hits.count]
    }
}

/// A box on the picture that can stand turned.
public struct HandleArea: Equatable, Sendable {
    public var rect: CGRect
    /// Degrees, clockwise, about its middle.
    public var turn: Double

    public init(_ rect: CGRect, turn: Double = 0) { (self.rect, self.turn) = (rect, turn) }

    /// The straight box around it.
    public var bounds: CGRect {
        let corners = HandleCorner.allCases.map { HandleGeometry.turned($0.point(of: rect), about: CGPoint(x: rect.midX, y: rect.midY), by: turn) }
        return corners.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: .zero)) }
    }

    public func contains(_ point: CGPoint) -> Bool {
        rect.contains(HandleGeometry.turned(point, about: CGPoint(x: rect.midX, y: rect.midY), by: -turn))
    }
}
