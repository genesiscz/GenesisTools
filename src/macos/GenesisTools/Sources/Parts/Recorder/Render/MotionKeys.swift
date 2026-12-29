import CoreGraphics
import Foundation
import GenesisKitEditing

/// Things of an edit that move, for the renderer: a layer, a text and a zoom with keys over time, and a shape that follows
/// something in the picture (`shapes[].track`). How far it is between two keys says MotionCurve.
enum MotionKeys {
    static func mix(_ a: Double, _ b: Double, _ share: Double) -> Double { MotionCurve.mix(a, b, share) }

    static func placed(_ layer: EditProject.MediaLayer, atSourceUs us: Int64) -> EditProject.MediaLayer {
        guard let keys = layer.track, let (from, to, share) = MotionCurve.around(keys, us: us) else { return layer }
        var moved = layer
        moved.x = mix(from.x, to.x, share)
        moved.y = mix(from.y, to.y, share)
        moved.width = mix(from.width, to.width, share)
        moved.opacity = mix(from.opacity ?? layer.opacity, to.opacity ?? layer.opacity, share)
        moved.turn = mix(from.turn ?? layer.turn ?? 0, to.turn ?? layer.turn ?? 0, share)
        moved.crop = crop(from.crop, to.crop, share) ?? layer.crop
        return moved
    }

    /// The part of its source that the keys of a layer show at a time; nil where they say none.
    static func crop(_ keys: [EditProject.MediaLayer.Key], atUs us: Int64) -> EditProject.MediaLayer.Crop? {
        MotionCurve.around(keys, us: us).flatMap { crop($0.from.crop, $0.to.crop, $0.share) }
    }

    private static func crop(_ a: EditProject.MediaLayer.Crop?, _ b: EditProject.MediaLayer.Crop?, _ share: Double) -> EditProject.MediaLayer.Crop? {
        guard let a, let b else { return a }
        return .init(x: mix(a.x, b.x, share), y: mix(a.y, b.y, share), width: mix(a.width, b.width, share), height: mix(a.height, b.height, share))
    }

    static func placed(_ note: EditProject.TextNote, atSourceUs us: Int64) -> EditProject.TextNote {
        guard let keys = note.track, let (from, to, share) = MotionCurve.around(keys, us: us) else { return note }
        var moved = note
        (moved.x, moved.y) = (mix(from.x, to.x, share), mix(from.y, to.y, share))
        moved.size = mix(from.size ?? note.size, to.size ?? note.size, share)
        moved.opacity = mix(from.opacity ?? note.opacity ?? 1, to.opacity ?? note.opacity ?? 1, share)
        moved.turn = mix(from.turn ?? note.turn ?? 0, to.turn ?? note.turn ?? 0, share)
        return moved
    }

    static func placed(_ zoom: EditProject.Zoom, atSourceUs us: Int64) -> EditProject.Zoom {
        guard let keys = zoom.track, let (from, to, share) = MotionCurve.around(keys, us: us) else { return zoom }
        var moved = zoom
        (moved.scale, moved.focusX, moved.focusY) = (mix(from.scale, to.scale, share), mix(from.x, to.x, share), mix(from.y, to.y, share))
        return moved
    }

    /// A box or a circle takes the place of the followed thing. An arrow keeps its length and its direction, and its
    /// head stays at the edge of the thing.
    static func placed(_ shape: EditProject.Shape, atSourceUs us: Int64) -> EditProject.Shape {
        guard let keys = shape.track, let (from, to, share) = MotionCurve.around(keys, us: us) else { return shape }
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
