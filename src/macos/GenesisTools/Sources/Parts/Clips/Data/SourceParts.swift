import AVFoundation
import CoreGraphics

/// A layout of two parts as numbers: which piece of the source stands above, which below, and where the line between
/// them is. The window draws it from one frame of the source while a hand moves, so nothing waits for the renderer.
struct SourceParts: Equatable {
    var above: ClipsBox
    /// The whole picture is one part when the line stands at its lower edge.
    var below: ClipsBox
    /// The height of the upper part, 0...1 of the finished picture.
    var seam: Double

    /// Width over height of the source and of the finished picture, in pixels.
    static let canvas = 9.0 / 16.0

    enum Side { case above, below }
    var isOne: Bool { seam >= 0.999 }

    subscript(_ side: Side) -> ClipsBox {
        get { side == .above ? above : below }
        set { if side == .above { above = newValue } else { below = newValue } }
    }

    func share(_ side: Side) -> Double { side == .above ? seam : 1 - seam }

    /// Width over height that a box of the source needs, in its own 0...1 units, to fill a part without a stretch.
    static func shape(share: Double, source: Double) -> Double { canvas / max(0.02, share) / source }

    /// The largest box of this shape inside `bounds`, made smaller by `zoom`, around a middle.
    static func fitted(shape: Double, in bounds: ClipsBox, zoom: Double, around middle: ClipsPoint) -> ClipsBox {
        let width = min(bounds.width, bounds.height * shape) / max(1, zoom), height = width / shape
        return ClipsBox(x: min(bounds.x + bounds.width - width, max(bounds.x, middle.x - width / 2)),
                        y: min(bounds.y + bounds.height - height, max(bounds.y, middle.y - height / 2)), width: width, height: height)
    }

    /// How much closer a box is than the largest one that its bounds allow.
    static func zoom(_ box: ClipsBox, in bounds: ClipsBox) -> Double {
        let shape = box.width / max(0.0001, box.height)
        return max(1, min(bounds.width, bounds.height * shape) / max(0.0001, box.width))
    }

    static let whole = ClipsBox(x: 0, y: 0, width: 1, height: 1)

    /// The hand drags the picture inside its part: what it holds stays under it.
    func dragged(_ side: Side, _ right: Double, _ down: Double) -> SourceParts {
        var next = self
        let box = self[side]
        next[side] = box.moved(-right * box.width, -down * box.height)
        return next
    }

    /// Closer or wider around the middle of the part.
    func scaled(_ side: Side, by factor: Double) -> SourceParts {
        var next = self
        let box = self[side], shape = box.width / max(0.0001, box.height)
        let zoom = max(1, min(8, Self.zoom(box, in: Self.whole) * factor))
        next[side] = Self.fitted(shape: shape, in: Self.whole, zoom: zoom, around: box.middle)
        return next
    }

    /// The line moves. Both parts keep how close they are; the face stays inside its webcam window when it was in it.
    func seam(at next: Double, webcam: ClipsBox?, source: Double) -> SourceParts {
        var parts = self
        parts.seam = next
        for side in [Side.above, .below] {
            let box = self[side]
            let bounds = side == .above ? webcam.flatMap { $0.holds(box) ? $0 : nil } ?? Self.whole : Self.whole
            parts[side] = Self.fitted(shape: Self.shape(share: parts.share(side), source: source), in: bounds, zoom: Self.zoom(box, in: bounds), around: box.middle)
        }
        return parts
    }
}

extension ClipsBox {
    var middle: ClipsPoint { ClipsPoint(x: x + width / 2, y: y + height / 2) }

    /// With a little air for rounding.
    func holds(_ other: ClipsBox) -> Bool {
        other.x >= x - 0.01 && other.y >= y - 0.01 && other.x + other.width <= x + width + 0.01 && other.y + other.height <= y + height + 0.01
    }

    func around(_ middle: ClipsPoint) -> ClipsBox { ClipsBox(x: middle.x - width / 2, y: middle.y - height / 2, width: width, height: height) }
}

/// One frame of the source movie, for the layout under a hand.
enum SourceFrame {
    static func read(_ movie: String, at second: Double, width: CGFloat = 1920) async -> CGImage? {
        let maker = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: movie)))
        maker.appliesPreferredTrackTransform = true
        maker.maximumSize = CGSize(width: width, height: width)
        maker.requestedTimeToleranceBefore = .zero
        maker.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 10)
        let span = HubPerf.begin("clips.source.frame", URL(fileURLWithPath: movie).lastPathComponent, awaits: true)
        defer { span.end() }
        do {
            return try await maker.image(at: CMTime(seconds: second, preferredTimescale: 600)).image
        } catch {
            HubPerf.log("clips: no frame of the source at \(second): \(error)")
            return nil
        }
    }
}
