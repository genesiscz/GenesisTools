import AVFoundation
import SwiftUI

/// The numbers of a picture or a video on top, under the hand.
extension EditorModel {
    /// Changes one layer and shows it at once. The steps of a hand are one step of Undo.
    func changeLayer(_ id: String, _ change: (inout EditProject.MediaLayer) -> Void) {
        let key = "layer:\(id)"
        if let open = gesture, open.key != key { finishGesture() }
        // As `change` does: each step is built on the window's own draft, not on the service's answer, so another writer's
        // change in that answer never becomes part of this drag's ops.
        let base = gesture?.draft ?? project
        guard let at = base.layers?.media.firstIndex(where: { $0.id == id }), let before = base.layers?.media[at] else { return }
        // With keys a new place, size, opacity or turn is a key at the playhead.
        var layer = before.changed(atSourceUs: restUs, change)
        // Another cut ends a movement that was measured for the old one, as the engine does.
        if layer.crop != before.crop, before.motion?.isByHand == false { layer.track = nil }
        guard layer != before else { return }
        var next = base
        next.layers?.media[at] = layer
        guard let ops = EditOpDiff.ops(from: gesture?.mark ?? base, to: next) else { return show("This change cannot be sent to the edit.", error: true) }
        continuous(key, ops)
        gesture?.draft = next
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

extension EditProject.MediaLayer {
    /// Shows another part of its source while the picture lies still under the new edges, also where its keys put it.
    /// `source` is the shape of all of the source and `canvas` the one of the canvas, width over height.
    mutating func cut(to next: Crop?, source: Double, canvas: Double) {
        let old = crop ?? Crop(x: 0, y: 0, width: 1, height: 1), new = next ?? Crop(x: 0, y: 0, width: 1, height: 1), motion = motion
        func moved(_ place: MotionPlace) -> MotionPlace {
            // In widths of the canvas, so that a turned layer keeps its angles.
            let whole = place.size / max(0.001, old.width), right = (new.x + new.width / 2 - old.x - old.width / 2) * whole
            let down = (new.y + new.height / 2 - old.y - old.height / 2) * whole / max(0.001, source), angle = place.turn * .pi / 180
            var next = place
            next.x = min(1, max(0, place.x + right * cos(angle) - down * sin(angle)))
            next.y = min(1, max(0, place.y + (right * sin(angle) + down * cos(angle)) * canvas))
            next.size = min(1, max(0.05, whole * new.width))
            return next
        }
        crop = next
        if let motion, motion.isByHand { self.motion = MotionTrack(motion.keys.map { MotionKey(atUs: $0.atUs, place: moved($0.place), ease: $0.ease) }) }
        place = moved(place)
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
        // A large picture or a frame of a long video takes a while: the span says how long, also when nothing came of it.
        let span = HubPerf.begin("recorder.editor.layerPicture", "\(layer.kind.rawValue) \(layer.id)")
        defer { span.end() }
        if layer.source == .movie { return await frame(movie, us) }
        guard layer.kind != .drawing else { return nil }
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
