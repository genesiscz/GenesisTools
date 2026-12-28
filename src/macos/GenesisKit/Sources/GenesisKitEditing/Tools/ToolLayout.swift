import CoreGraphics

/// Where the parts of an editor stand in its window. The tools have the left side from top to bottom. The rest is the room
/// with the picture, the row of keys under it, and the timeline. The picture stands at the right as high as the room allows,
/// with the head and the desk beside it; a wide one leaves no room for a desk and takes the width under the head.
///
/// Nothing here asks which tool is open, so the picture never changes its size when the tool changes.
public struct ToolLayout: Equatable, Sendable {
    public let size: CGSize
    public let isSmall: Bool
    /// The signs and the page together, or the list of all tools.
    public let column: CGFloat
    public let room: CGRect
    public let head: CGRect
    /// Where the lists of the tools stand beside the picture; nil beside a wide one, and then they stand at the end of a page.
    public let desk: CGRect?
    public let stage: CGRect
    public let keys: CGRect
    public let timeline: CGRect

    static let rail: CGFloat = 86, edge: CGFloat = 12, keysHeight: CGFloat = 48
    /// A list needs this much width beside the picture.
    static let leastDesk: CGFloat = 300

    /// `shape` is the width of the picture over its height.
    public init(size: CGSize, shape: CGFloat, timeline timelineHeight: CGFloat) {
        self.size = size
        isSmall = size.width < 1300
        let margin: CGFloat = isSmall ? 14 : 18, shape = max(0.1, shape)
        column = Self.rail + (isSmall ? 316 : 382) + Self.edge
        let wide = max(200, size.width - column)
        timeline = CGRect(x: column, y: size.height - timelineHeight, width: wide, height: timelineHeight)
        keys = CGRect(x: column, y: timeline.minY - Self.keysHeight, width: wide, height: Self.keysHeight)
        room = CGRect(x: column, y: 0, width: wide, height: max(120, keys.minY))
        let full = room.height - 24, right = isSmall ? 12 : margin, beside = wide - (full * shape).rounded() - right - margin - 20
        if beside >= Self.leastDesk {
            let width = (full * shape).rounded()
            stage = CGRect(x: size.width - right - width, y: 12, width: width, height: full)
            head = CGRect(x: column + margin, y: 12, width: beside, height: 46)
            let top: CGFloat = isSmall ? 66 : 70
            desk = CGRect(x: head.minX, y: top, width: beside, height: max(0, room.height - top - 14))
        } else {
            let width = min(wide - 32, ((room.height - 74) * shape).rounded(.down)), height = (width / shape).rounded()
            // In the middle of what the head leaves, so that a low picture does not hang under the title.
            stage = CGRect(x: column + ((wide - width) / 2).rounded(), y: 60 + max(0, ((room.height - 74 - height) / 2).rounded()), width: width, height: height)
            head = CGRect(x: column + margin, y: 12, width: wide - 2 * margin + 2, height: 36)
            desk = nil
        }
    }
}
