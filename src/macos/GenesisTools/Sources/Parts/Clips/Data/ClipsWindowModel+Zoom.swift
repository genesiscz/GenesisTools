import CoreGraphics
import Foundation

// A clip lays pieces of the stream over each other, so a zoom by hand goes into the finished picture. A person still points at
// the stream: these maps turn the one into the other.
extension ClipsWindowModel {
    /// A piece of the stream, and where it stands on the clip. All numbers are 0...1.
    struct Laid: Equatable {
        let source: CGRect
        let canvas: CGRect

        func onCanvas(_ point: CGPoint) -> CGPoint {
            CGPoint(x: canvas.minX + (point.x - source.minX) / max(0.001, source.width) * canvas.width, y: canvas.minY + (point.y - source.minY) / max(0.001, source.height) * canvas.height)
        }
        func onStream(_ point: CGPoint) -> CGPoint {
            CGPoint(x: source.minX + (point.x - canvas.minX) / max(0.001, canvas.width) * source.width, y: source.minY + (point.y - canvas.minY) / max(0.001, canvas.height) * source.height)
        }
    }

    /// The pieces at a second, from the top down.
    func laid(at second: Double) -> [Laid] {
        if let scene, scene.holds(second), let parts = layoutShown?.parts.filter({ !$0.soft }), !parts.isEmpty {
            return parts.map { Laid(source: CGRect(x: $0.source.x, y: $0.source.y, width: $0.source.width, height: $0.source.height), canvas: CGRect(x: $0.canvas.x, y: $0.canvas.y, width: $0.canvas.width, height: $0.canvas.height)) }
        }
        guard let cut = stripCuts.last(where: { $0.from <= second }) ?? stripCuts.first else { return [] }
        let stream = CGSize(width: sourceShape * 10_000, height: 10_000)
        return cut.parts.map { part in
            let shown = StripCut.filled(part.source, aspect: part.place.width * 9 / max(0.001, part.place.height * 16), of: stream)
            return Laid(source: CGRect(x: shown.minX / stream.width, y: shown.minY / stream.height, width: shown.width / stream.width, height: shown.height / stream.height), canvas: part.place)
        }
    }

    /// Where an element stands on the stream. A zoom of the finished picture shows as the piece of the stream that it fills it with.
    func streamBox(of item: ClipsItem) -> ClipsBox? {
        guard let box = item.box, item.space == .canvas else { return item.box }
        let middle = CGPoint(x: box.middle.x, y: box.middle.y), all = laid(at: item.fromSec)
        guard let part = all.first(where: { $0.canvas.contains(middle) }) ?? all.last else { return nil }
        let at = part.onStream(middle), width = box.width / part.canvas.width * part.source.width, height = box.height / part.canvas.height * part.source.height
        return ClipsBox(x: at.x - width / 2, y: at.y - height / 2, width: width, height: height)
    }

    /// The zoom of the finished picture that a frame on the stream means. Its middle stays on what the clip shows there.
    func canvasZoom(_ item: ClipsItem, at box: ClipsBox) -> [String: ClipsJSON] {
        let middle = CGPoint(x: box.middle.x, y: box.middle.y), all = laid(at: item.fromSec)
        guard let part = all.first(where: { $0.source.contains(middle) }) ?? all.min(by: { Self.distance(middle, $0.source) < Self.distance(middle, $1.source) }) else { return [:] }
        let inside = CGPoint(x: min(part.source.maxX, max(part.source.minX, middle.x)), y: min(part.source.maxY, max(part.source.minY, middle.y))), at = part.onCanvas(inside)
        let side = box.width / part.source.width * part.canvas.width
        return ["scale": .number((min(4, max(1.05, 1 / max(0.25, side))) * 100).rounded() / 100), "focus": .fields(["x": .number(min(1, max(0, at.x))), "y": .number(min(1, max(0, at.y)))])]
    }

    private static func distance(_ point: CGPoint, _ rect: CGRect) -> CGFloat { hypot(point.x - min(rect.maxX, max(rect.minX, point.x)), point.y - min(rect.maxY, max(rect.minY, point.y))) }

    /// A new zoom looks at the middle of the game, or of whatever fills the foot of the clip.
    var zoomStart: ClipsJSON {
        let foot = laid(at: player.second).last?.canvas ?? CGRect(x: 0, y: 0, width: 1, height: 1)
        return .fields(["x": .number(foot.midX), "y": .number(foot.midY)])
    }
}
