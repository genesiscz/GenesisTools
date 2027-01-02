import AVFoundation
import SwiftUI

/// What stands where on the preview, and what a click on it takes.
extension EditorModel {
    // MARK: Layers

    /// The width over the height of all of a layer's source; nil until its file was read.
    func wholeAspect(of layer: EditProject.MediaLayer) -> Double? {
        layer.source == .movie ? Double(project.source.width) / Double(max(1, project.source.height)) : fileShapes[layer.file]
    }

    /// Where a layer stands at the playhead, in points of an overlay as large as the picture.
    func area(of layer: EditProject.MediaLayer, in size: CGSize) -> HandleArea? {
        let now = shown(layer)
        guard let whole = layer.shape == nil ? wholeAspect(of: layer) : 1, whole > 0 else { return nil }
        let ratio = layer.shape == nil ? whole * (now.crop?.width ?? 1) / max(0.001, now.crop?.height ?? 1) : 1, width = now.width * size.width, height = width / ratio
        return HandleArea(CGRect(x: now.x * size.width - width / 2, y: now.y * size.height - height / 2, width: width, height: height), turn: now.turn ?? 0)
    }

    func readShape(of layer: EditProject.MediaLayer) async {
        guard layer.source != .movie, layer.kind != .drawing, fileShapes[layer.file] == nil else { return }
        let url = URL(fileURLWithPath: layer.file, relativeTo: URL(fileURLWithPath: project.source.video).deletingLastPathComponent())
        let span = HubPerf.begin("recorder.editor.layerShape", "\(layer.kind.rawValue) \(layer.id)")
        defer { span.end() }
        if let shape = await Self.shape(of: url, kind: layer.kind) { fileShapes[layer.file] = Double(shape) }
    }

    private nonisolated static func shape(of url: URL, kind: EditProject.MediaLayer.Kind) async -> CGFloat? {
        switch kind {
        case .image:
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let info = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
                  let w = info[kCGImagePropertyPixelWidth] as? NSNumber, let h = info[kCGImagePropertyPixelHeight] as? NSNumber,
                  w.doubleValue > 0, h.doubleValue > 0 else { return nil }
            let turned = (5...8).contains((info[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1)
            return turned ? h.doubleValue / w.doubleValue : w.doubleValue / h.doubleValue
        case .video:
            guard let track = try? await AVURLAsset(url: url).loadTracks(withMediaType: .video).first,
                  let (natural, transform) = try? await track.load(.naturalSize, .preferredTransform) else { return nil }
            let size = EditRenderer.displaySize(natural, transform: transform)
            return size.width > 0 && size.height > 0 ? size.width / size.height : nil
        case .drawing:
            // It covers the canvas, so as a thing to click it would take every click from what lies under it.
            return nil
        }
    }

    // MARK: A click

    /// Everything that a click can take at a point of the picture (0...1 from its top left), the top one first. A window of
    /// another part has the layout of the movie in its own hands.
    func things(at point: CGPoint, size: CGSize) -> [ItemRef] {
        let us = restUs, at = CGPoint(x: point.x * size.width, y: point.y * size.height), canvas = layerCanvasSize
        let layers = project.layerOrder().reversed().compactMap { layer -> (id: String, depth: EditProject.MediaLayer.Depth?)? in
            switch layer {
            case .camera:
                guard !isQuiet, let camera = project.camera, camera.shows(atSourceUs: us), camera.rect(canvas: size).contains(at) else { return nil }
                return (layer.id, nil)
            case .media(let media):
                guard !media.hidden, media.startUs <= us, us < media.endUs, !(isQuiet && media.source == .movie), media.source != .movie || media.behind != .person,
                      area(of: media, in: size)?.contains(at) == true else { return nil }
                return (media.id, media.source == .movie ? .texts : media.behind)
            }
        }
        let texts = (project.texts ?? []).reversed().filter { note in
            guard note.startUs <= us, us < note.endUs, let area = TextArea.of(note, in: project, atSourceUs: us, canvas: canvas, ink: zoom.cardInk) else { return false }
            let rect = CGRect(x: area.rect.minX * size.width, y: area.rect.minY * size.height, width: area.rect.width * size.width, height: area.rect.height * size.height)
            return HandleArea(rect.insetBy(dx: -5, dy: -4), turn: area.turn).contains(at)
        }
        // A shape and a hidden part belong to the movie, so they show in every place of it. The one in front at the point is
        // the one that is seen there, and only the part of them that its picture shows can be clicked.
        let places = moviePlaces(atOutput: clock.outUs)
        func viewed(_ rect: CGRect) -> CGRect { HiddenPartDrag.viewRect(rect, size: size) }
        let place = Looks.place(at: point, in: places) ?? places.last { viewed($0.shown).insetBy(dx: -6, dy: -6).contains(at) }
        let onCopy = place.map { found in places.firstIndex(of: found) != 0 } ?? false
        func onSource(_ x: Double, _ y: Double, _ width: Double, _ height: Double) -> Bool {
            guard let place else { return false }
            let rect = place.rect(CGRect(x: x, y: y, width: width, height: height)).intersection(place.shown)
            return !rect.isNull && viewed(rect).insetBy(dx: -6, dy: -6).contains(at)
        }
        let shapes = (project.shapes ?? []).reversed().filter { $0.startUs <= us && us < $0.endUs }.map { MotionKeys.placed($0, atSourceUs: us) }
            .filter { onSource(min($0.x1, $0.x2), min($0.y1, $0.y2), abs($0.x2 - $0.x1), abs($0.y2 - $0.y1)) }
        let pointer = CursorTrack.Pointer(project)
        let hidden = (project.redactions ?? []).reversed().filter { $0.startUs <= us && us < $0.endUs }.map { ZoomState.placed($0, atSourceUs: us, track: cursor, pointer: pointer) }
            .filter { onSource($0.x, $0.y, $0.width, $0.height) }
        let below = layers.filter { $0.depth != nil }.map { ItemRef(kind: "layer", id: $0.id) }
        let drawn = shapes.map { ItemRef(kind: "shape", id: $0.id) } + hidden.map { ItemRef(kind: "redaction", id: $0.id) }
        // On a copy of the movie they are drawn over the layer that holds the copy; on the main picture they lie under the layers.
        return layers.filter { $0.depth == nil }.map { ItemRef(kind: "layer", id: $0.id) }
            + texts.map { ItemRef(kind: isNote($0.id) ? "note" : "text", id: $0.id) }
            + (onCopy ? drawn + below : below + drawn)
    }

    /// Takes what lies under a click, and with a second click at the same place the thing below it. False: nothing is there.
    @discardableResult
    func clickPicture(at point: CGPoint, size: CGSize) -> Bool {
        if let onClick { return onClick(point, size) }
        let hits = things(at: point, size: size)
        guard let next = clicks.pick(hits, at: CGPoint(x: point.x * size.width, y: point.y * size.height), chosen: ref(of: selection)) else { return false }
        if next != ref(of: selection) { choose(next) }
        return true
    }
}
