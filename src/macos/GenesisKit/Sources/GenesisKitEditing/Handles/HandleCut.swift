import CoreGraphics

/// Cutting a picture at its own frame. The frame shows a part of a picture that lies still under it: a side that is pulled
/// inwards cuts, and outwards it shows more, as far as the picture goes.
public struct HandleCut: Equatable, Sendable {
    /// Where all of the picture lies while the frame shows a part of it.
    public let whole: CGRect

    /// `part`: what the frame shows, 0...1 of the picture from its top left.
    public init(frame: CGRect, part: CGRect) {
        let size = CGSize(width: frame.width / max(0.001, part.width), height: frame.height / max(0.001, part.height))
        whole = CGRect(x: frame.minX - part.minX * size.width, y: frame.minY - part.minY * size.height, width: size.width, height: size.height)
    }

    /// The frame with the held sides moved by the hand, at least a twentieth of the picture.
    public func pulled(_ frame: CGRect, grip: HandleGrip, by delta: CGSize) -> CGRect {
        HandleGeometry.pulled(frame, grip: grip, by: delta, least: CGSize(width: whole.width / 20, height: whole.height / 20), in: whole)
    }

    /// The part that a frame shows.
    public func part(of frame: CGRect) -> CGRect {
        let share = { (value: CGFloat) in (min(1, max(0, value)) * 10_000).rounded() / 10_000 }
        let x = share((frame.minX - whole.minX) / whole.width), y = share((frame.minY - whole.minY) / whole.height)
        return CGRect(x: x, y: y, width: min(1 - x, share(frame.width / whole.width)), height: min(1 - y, share(frame.height / whole.height)))
    }
}
