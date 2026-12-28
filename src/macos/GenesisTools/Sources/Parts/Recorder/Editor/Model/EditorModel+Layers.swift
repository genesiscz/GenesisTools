import AVFoundation
import SwiftUI

/// The numbers of a picture or a video on top, under the hand.
extension EditorModel {
    /// Changes one layer and shows it at once. The steps of a hand are one step of Undo.
    func changeLayer(_ id: String, _ change: (inout EditProject.MediaLayer) -> Void) {
        let key = "layer:\(id)", mark = gesture?.key == key ? gesture?.mark ?? project : project
        guard let at = project.layers?.media.firstIndex(where: { $0.id == id }), let before = project.layers?.media[at] else { return }
        var layer = before
        change(&layer)
        // Who puts it somewhere by hand ends its movement, as the engine does.
        if (layer.x, layer.y, layer.width) != (before.x, before.y, before.width) || layer.crop != before.crop { layer.track = nil }
        guard layer != before else { return }
        var next = project
        next.layers?.media[at] = layer
        guard let ops = EditOpDiff.ops(from: mark, to: next) else { return show("This change cannot be sent to the edit.", error: true) }
        continuous(key, ops)
        // A new place needs a new movie, which is made once the hand rests; the picture follows it until then.
        adopt(next, rebuild: Self.needsNewMovie(project, next), debounceAudio: true)
    }

    /// The width over the height of what a layer shows, from the picture of its source.
    func shownAspect(_ layer: EditProject.MediaLayer, picture: CGSize?) -> Double? {
        let whole = layer.source == .movie ? CGSize(width: project.source.width, height: project.source.height) : picture
        guard let whole, whole.width > 0, whole.height > 0 else { return nil }
        return Double(whole.width * (layer.crop?.width ?? 1) / (whole.height * (layer.crop?.height ?? 1)))
    }
}

/// Where a layer stands, ready to take.
struct LayerPlace: Identifiable, Equatable {
    let id: String
    let title: String
    let width: Double
    /// The room between the layer and the nearest edges; nil: it stands in the middle of that way.
    let right: Double?
    let top: Double?
    let bottom: Double?

    static let all = [
        LayerPlace(id: "corner", title: "Corner", width: 0.3, right: 0.04, top: 0.04, bottom: nil),
        LayerPlace(id: "middle", title: "Middle", width: 0.5, right: nil, top: nil, bottom: nil),
        LayerPlace(id: "low", title: "Low", width: 0.62, right: nil, top: nil, bottom: 0.05),
        LayerPlace(id: "full", title: "Whole width", width: 1, right: nil, top: nil, bottom: nil),
    ]

    /// The middle of the layer in shares of the canvas. `aspect` is the shape of the layer, `canvas` the one of the canvas.
    func middle(aspect: Double, canvas: Double) -> CGPoint {
        let height = width * canvas / max(0.01, aspect), short = min(1, canvas)
        var x = 0.5, y = 0.5
        if let right { x = 1 - right - width / 2 }
        if let top { y = top * short + height / 2 } else if let bottom { y = 1 - bottom * short - height / 2 }
        return CGPoint(x: min(1, max(0, x)), y: min(1, max(0, y)))
    }

    func fits(_ layer: EditProject.MediaLayer, aspect: Double, canvas: Double) -> Bool {
        let middle = middle(aspect: aspect, canvas: canvas)
        return abs(layer.width - width) < 0.005 && abs(layer.x - middle.x) < 0.01 && abs(layer.y - middle.y) < 0.01
    }
}

/// The source of a layer as one picture: the file, the moment of a video, or the movie itself.
enum LayerSource {
    static func picture(_ layer: EditProject.MediaLayer, movie: AVURLAsset, atUs us: Int64) async -> CGImage? {
        if layer.source == .movie { return await frame(movie, us) }
        let url = URL(fileURLWithPath: layer.file, relativeTo: movie.url.deletingLastPathComponent())
        guard layer.kind == .image else { return await frame(AVURLAsset(url: url), max(0, us - layer.startUs) + Int64(layer.videoStartMs) * 1000) }
        return await Task.detached(priority: .userInitiated) {
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
            return CGImageSourceCreateThumbnailAtIndex(source, 0, [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                                                   kCGImageSourceThumbnailMaxPixelSize: 900] as CFDictionary)
        }.value
    }

    private static func frame(_ asset: AVURLAsset, _ us: Int64) async -> CGImage? {
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 900, height: 900)
        return try? await generator.image(at: EditRenderer.us(us)).image
    }
}
