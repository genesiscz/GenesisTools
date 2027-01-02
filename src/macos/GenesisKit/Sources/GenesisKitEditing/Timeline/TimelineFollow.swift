import CoreGraphics

/// How a scrolled timeline goes with its playhead. Only a playhead that was in sight is followed, so a pan is never undone.
public enum TimelineFollow {
    /// The share of the view before the playhead after a new page.
    static let lead: CGFloat = 0.14

    /// Where the view starts when the playhead goes from `old` to `x`; nil when the view stays.
    public static func page(from old: CGFloat, to x: CGFloat, offset: CGFloat, viewport: CGFloat, content: CGFloat) -> CGFloat? {
        let seen = offset...(offset + max(0, viewport))
        guard viewport > 0, seen.contains(old), !seen.contains(x) else { return nil }
        return held(x - viewport * lead, viewport: viewport, content: content)
    }

    /// A page that a press of the mouse held back: where the playhead was still in sight, and where the view stood.
    public struct Late: Equatable {
        let from: CGFloat
        let offset: CGFloat
    }

    /// `page` for a playhead that may move while the mouse is down: nothing scrolls then, and the first step after the
    /// release catches up, unless the view was moved meanwhile.
    public static func follow(from old: CGFloat, to x: CGFloat, offset: CGFloat, viewport: CGFloat, content: CGFloat, isPressed: Bool,
                              late: inout Late?) -> CGFloat? {
        let start = late.flatMap { $0.offset == offset ? $0.from : nil } ?? old
        let next = page(from: start, to: x, offset: offset, viewport: viewport, content: content)
        late = isPressed && next != nil ? Late(from: start, offset: offset) : nil
        return isPressed ? nil : next
    }

    /// Where the view starts after a zoom, so that the playhead stays at its place on the screen; nil when it was not in sight.
    public static func zoomed(from old: CGFloat, to x: CGFloat, offset: CGFloat, viewport: CGFloat, content: CGFloat) -> CGFloat? {
        guard viewport > 0, (offset...(offset + viewport)).contains(old) else { return nil }
        return held(x - (old - offset), viewport: viewport, content: content)
    }

    private static func held(_ offset: CGFloat, viewport: CGFloat, content: CGFloat) -> CGFloat {
        min(max(0, offset), max(0, content - viewport))
    }
}
