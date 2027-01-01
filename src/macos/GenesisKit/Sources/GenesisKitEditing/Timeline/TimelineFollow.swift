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

    /// Where the view starts after a zoom, so that the playhead stays at its place on the screen; nil when it was not in sight.
    public static func zoomed(from old: CGFloat, to x: CGFloat, offset: CGFloat, viewport: CGFloat, content: CGFloat) -> CGFloat? {
        guard viewport > 0, (offset...(offset + viewport)).contains(old) else { return nil }
        return held(x - (old - offset), viewport: viewport, content: content)
    }

    private static func held(_ offset: CGFloat, viewport: CGFloat, content: CGFloat) -> CGFloat {
        min(max(0, offset), max(0, content - viewport))
    }
}
