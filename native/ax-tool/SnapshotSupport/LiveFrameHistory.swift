import CoreGraphics
import Foundation

/// Only downsampled grayscale images are retained. The timestamp comes from the
/// sample's presentation clock, never from delivery of the callback.
public struct LiveFrameHistory {
    public struct Frame {
        public let sequence: Int
        public let captured: Double
        public let image: GrayImage
        public let changes: [CGRect]
    }

    public private(set) var frames: [Frame] = []
    public init() {}

    public mutating func record(_ image: GrayImage, captured: Double) -> Bool {
        guard captured.isFinite, captured > (frames.last?.captured ?? -.infinity) else { return false }
        let bounds = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        let changes: [CGRect]
        if let old = frames.last?.image, old.width == image.width, old.height == image.height {
            changes = ocrTiles(in: bounds, tile: 32).filter { ocrTileChanged(image, old, tile: $0, divisor: 1) }
        } else {
            changes = [bounds]
        }
        guard !changes.isEmpty else { return false }
        frames.append(Frame(sequence: (frames.last?.sequence ?? 0) + 1, captured: captured, image: image, changes: changes))
        if frames.count > 4 { frames.removeFirst() }
        return true
    }
}
