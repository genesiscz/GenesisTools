import CoreGraphics

/// What the clip shows of the source in one stretch: each part, and its place in the upright picture. The small pictures of
/// the timeline are put together from it, so they look like the clip and not like the stream.
struct StripCut: Equatable {
    struct Part: Equatable { let source: CGRect; let place: CGRect }

    let from: Double
    let parts: [Part]

    /// The part of a picture that fills a place of this shape, from the middle of what the clip shows. In pixels.
    static func filled(_ share: CGRect, aspect: CGFloat, of size: CGSize) -> CGRect {
        let box = CGRect(x: share.minX * size.width, y: share.minY * size.height, width: share.width * size.width, height: share.height * size.height)
        let width = min(box.width, box.height * aspect), height = min(box.height, box.width / max(0.01, aspect))
        return CGRect(x: box.midX - width / 2, y: box.midY - height / 2, width: width, height: height).integral.intersection(CGRect(origin: .zero, size: size))
    }
}

extension ClipsWindowModel {
    var stripCuts: [StripCut] {
        guard let scenes = clip.value?.spans, !scenes.isEmpty else { return [] }
        let layout = layoutInClip, face = layout?.params?.first { $0.id == "face-height" }.flatMap { edit.value($0, of: layout!)?.number } ?? 0.36
        return scenes.map { StripCut(from: $0.fromSec, parts: Self.parts(of: $0, face: face)) }
    }

    private static func parts(of scene: ClipsScene, face: Double) -> [StripCut.Part] {
        func share(_ part: String) -> CGRect? { scene.box(part).map { CGRect(x: $0.x, y: $0.y, width: $0.width, height: $0.height) } }
        let all = CGRect(x: 0, y: 0, width: 1, height: 1), band = CGFloat(81.0 / 256)
        let camera = share("camera"), game = share("game")
        func row(_ top: Double, _ height: Double) -> CGRect { CGRect(x: 0, y: top, width: 1, height: height) }
        if let one = share("camera-person"), let other = share("camera-person-2") {
            if scene.layout == "two-people" { return [.init(source: one, place: row(0, 0.5)), .init(source: other, place: row(0.5, 0.5))] }
            // Hard cuts between two people: nobody here knows who speaks at this second, so both are small beside each other.
            if scene.layout == "speaker" { return [.init(source: one, place: CGRect(x: 0, y: 0, width: 0.5, height: 1)), .init(source: other, place: CGRect(x: 0.5, y: 0, width: 0.5, height: 1))] }
        }
        switch (scene.layout, camera, game) {
        case ("camera-below", let camera?, let game?): return [.init(source: game, place: row(0, 1 - face)), .init(source: camera, place: row(1 - face, face))]
        case ("half", let camera?, let game?): return [.init(source: camera, place: row(0, 0.5)), .init(source: game, place: row(0.5, 0.5))]
        case ("game-full", _, let game?), ("small-camera", _, let game?), ("round-camera", _, let game?): return [.init(source: game, place: all)]
        case ("camera-full", let camera?, _), ("camera-wide", let camera?, _): return [.init(source: camera, place: all)]
        case ("whole", _, _): return [.init(source: all, place: CGRect(x: 0, y: (1 - band) / 2, width: 1, height: band))]
        case (_, let camera?, let game?): return [.init(source: camera, place: row(0, face)), .init(source: game, place: row(face, 1 - face))]
        case (_, let one?, nil), (_, nil, let one?): return [.init(source: one, place: all)]
        default: return [.init(source: all, place: all)]
        }
    }
}
