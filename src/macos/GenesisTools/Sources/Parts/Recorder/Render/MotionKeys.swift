import CoreGraphics
import Foundation

/// Things of an edit that move: a layer with places over time (`layers.media[].track`) and a shape that follows
/// something in the picture (`shapes[].track`). Between two keys everything moves evenly; the ends hold.
enum MotionKeys {
    /// The keys around a time and how far it is from the first to the second, 0...1.
    static func around<Key>(_ keys: [Key], us: Int64, time: (Key) -> Int64) -> (from: Key, to: Key, share: Double)? {
        guard let first = keys.first, let last = keys.last else { return nil }
        guard let next = keys.firstIndex(where: { time($0) > us }) else { return (last, last, 0) }
        guard next > 0 else { return (first, first, 0) }
        let from = keys[next - 1], to = keys[next]
        return (from, to, Double(us - time(from)) / Double(time(to) - time(from)))
    }

    static func mix(_ a: Double, _ b: Double, _ share: Double) -> Double { a + (b - a) * share }

    static func placed(_ layer: EditProject.MediaLayer, atSourceUs us: Int64) -> EditProject.MediaLayer {
        guard let keys = layer.track, let (from, to, share) = around(keys, us: us, time: \.atUs) else { return layer }
        var moved = layer
        moved.x = mix(from.x, to.x, share)
        moved.y = mix(from.y, to.y, share)
        moved.width = mix(from.width, to.width, share)
        if let a = from.crop, let b = to.crop {
            moved.crop = .init(x: mix(a.x, b.x, share), y: mix(a.y, b.y, share),
                               width: mix(a.width, b.width, share), height: mix(a.height, b.height, share))
        } else {
            moved.crop = from.crop ?? layer.crop
        }
        return moved
    }

    /// A box or a circle takes the place of the followed thing. An arrow keeps its length and its direction, and its
    /// head stays at the edge of the thing.
    static func placed(_ shape: EditProject.Shape, atSourceUs us: Int64) -> EditProject.Shape {
        guard let keys = shape.track, let (from, to, share) = around(keys, us: us, time: \.atUs) else { return shape }
        let rect = CGRect(x: mix(from.x, to.x, share), y: mix(from.y, to.y, share),
                          width: mix(from.width, to.width, share), height: mix(from.height, to.height, share))
        var moved = shape
        guard shape.kind == .arrow else {
            (moved.x1, moved.y1, moved.x2, moved.y2) = (rect.minX, rect.minY, rect.maxX, rect.maxY)
            return moved
        }
        let dx = shape.x2 - shape.x1, dy = shape.y2 - shape.y1
        // From the middle of the thing back along the arrow until its edge.
        let back = min(abs(dx) > 1e-6 ? rect.width / 2 / abs(dx) : .infinity, abs(dy) > 1e-6 ? rect.height / 2 / abs(dy) : .infinity)
        guard back.isFinite else { return shape }
        moved.x2 = rect.midX - dx * back
        moved.y2 = rect.midY - dy * back
        moved.x1 = moved.x2 - dx
        moved.y1 = moved.y2 - dy
        return moved
    }
}
