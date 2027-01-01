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
            let shown = StripCut.filled(part.source, aspect: part.place.width * stageShape / max(0.001, part.place.height), of: stream)
            return Laid(source: CGRect(x: shown.minX / stream.width, y: shown.minY / stream.height, width: shown.width / stream.width, height: shown.height / stream.height), canvas: part.place)
        }
    }

    /// Where an element stands on the stream. A zoom of the finished picture shows as the piece of the stream that it fills it with.
    func streamBox(of item: ClipsItem) -> ClipsBox? {
        let second = zoomSecond(item)
        guard let box = item.box(at: second), item.space == .canvas else { return item.box }
        let middle = CGPoint(x: box.middle.x, y: box.middle.y), all = laid(at: second)
        guard let part = all.first(where: { $0.canvas.contains(middle) }) ?? all.last else { return nil }
        let at = part.onStream(middle), width = box.width / part.canvas.width * part.source.width, height = box.height / part.canvas.height * part.source.height
        return ClipsBox(x: at.x - width / 2, y: at.y - height / 2, width: width, height: height)
    }

    /// The frame as it is drawn over the stream: it never leaves the picture. A zoom of the whole picture that lies over two
    /// pieces would otherwise be taller than the stream, and lie over the list above it.
    func drawn(_ box: ClipsBox) -> ClipsBox {
        let left = min(1, max(0, box.x)), top = min(1, max(0, box.y))
        return ClipsBox(x: left, y: top, width: max(0, min(1, box.x + box.width) - left), height: max(0, min(1, box.y + box.height) - top))
    }

    /// A zoom with keys shows its frame at the playhead, and any other one at its start.
    private func zoomSecond(_ item: ClipsItem) -> Double { item.motion == nil ? item.fromSec : item.keySecond(player.second) }

    /// The zoom of the finished picture that a frame on the stream means, or a key of it at the playhead. Its middle stays on what the clip shows there.
    func canvasZoom(_ item: ClipsItem, at box: ClipsBox) -> [String: ClipsJSON] {
        let second = zoomSecond(item), middle = CGPoint(x: box.middle.x, y: box.middle.y), all = laid(at: second)
        guard let part = all.first(where: { $0.source.contains(middle) }) ?? all.min(by: { Self.distance(middle, $0.source) < Self.distance(middle, $1.source) }) else { return [:] }
        let inside = CGPoint(x: min(part.source.maxX, max(part.source.minX, middle.x)), y: min(part.source.maxY, max(part.source.minY, middle.y))), at = part.onCanvas(inside)
        let side = box.width / part.source.width * part.canvas.width
        let scale = ClipsJSON.number((min(4, max(1.05, 1 / max(0.25, side))) * 100).rounded() / 100), x = ClipsJSON.number(min(1, max(0, at.x))), y = ClipsJSON.number(min(1, max(0, at.y)))
        if item.motion?.isByHand == true { return ["key": .fields(["at": .number(second), "scale": scale, "x": x, "y": y])] }
        return ["scale": scale, "focus": .fields(["x": x, "y": y])]
    }

    private static func distance(_ point: CGPoint, _ rect: CGRect) -> CGFloat { hypot(point.x - min(rect.maxX, max(rect.minX, point.x)), point.y - min(rect.maxY, max(rect.minY, point.y))) }

    /// A new zoom looks at the middle of the game, or of whatever fills the foot of the clip.
    var zoomStart: ClipsJSON {
        let foot = laid(at: player.second).last?.canvas ?? CGRect(x: 0, y: 0, width: 1, height: 1)
        return .fields(["x": .number(foot.midX), "y": .number(foot.midY)])
    }
}
