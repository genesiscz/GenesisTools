import CoreGraphics

/// Every place of the canvas where a piece of the movie shows: the main picture, and the layers that show a part of the movie,
/// as the layouts of a clip have them. A hidden part belongs to the movie, so its grips stand where that piece is seen.
extension Looks {
    /// A layout of layers of the movie covers the whole canvas, so a frame with room, round corners or a shadow goes round
    /// the finished layout: around the picture under it, it was never seen. Nil: the frame goes round the picture, as always.
    static func frameAroundLayout(_ frame: EditProject.Frame?, hasMovieParts: Bool) -> EditProject.Frame? {
        guard hasMovieParts, let frame, frame.fit == .cover, frame.padding > 0 || frame.cornerRadius > 0 || frame.shadow else { return nil }
        return frame
    }

    /// The picture under such a layout fills the canvas; the room and the corners belong to the layout.
    static func plain(_ frame: EditProject.Frame) -> EditProject.Frame {
        var plain = frame
        (plain.padding, plain.cornerRadius, plain.shadow) = (0, 0, false)
        return plain
    }

    /// Where the finished layout stands inside its frame.
    static func layoutRoom(_ frame: EditProject.Frame, canvas: CGSize) -> FramePlacement {
        var whole = frame
        (whole.fit, whole.layout) = (nil, nil)
        return framePlacement(whole, picture: canvas, canvas: canvas)
    }

    /// From the back to the front, in one frame.
    static func moviePlaces(project: EditProject, cursor: CursorTrack?, atOutput outUs: Int64) -> [SourceToCanvas] {
        let us = TimelineMap.sourceTime(atOutput: outUs, in: project), source = CGSize(width: project.source.width, height: project.source.height)
        let canvas = EditRenderer.outputSizes(source: source, maxHeight: 0, aspect: project.frame?.aspect).canvas
        let view = ZoomCurve.canvasView(atSource: us, project: project)
        let hasMovieParts = (project.layers?.media ?? []).contains { $0.source == .movie && $0.behind == nil }
        let around = frameAroundLayout(project.frame, hasMovieParts: hasMovieParts)
        var under = project
        under.frame = around.map(plain) ?? project.frame
        let shown = EditProject.layers(project.layerOrder(), inClip: TimelineMap.clip(atOutput: outUs, in: project)?.clip.id)
        let parts = shown.compactMap { layer -> SourceToCanvas? in
            guard case let .media(asked) = layer, asked.source == .movie, asked.behind == nil else { return nil }
            let layer = MotionKeys.placed(asked, atSourceUs: us)
            guard !layer.hidden, layer.opacity > 0, us >= layer.startUs, us < layer.endUs else { return nil }
            return place(of: layer, source: source, canvas: canvas).map { view.scale > 1.0005 ? $0.zoomedCanvas(view) : $0 }
        }
        let places = [sourceToCanvas(project: under, cursor: cursor, atOutput: outUs)] + parts
        guard let around else { return places }
        // The room is the same above and below, so it needs no turn of the y axis.
        let inner = layoutRoom(around, canvas: canvas).inner
        let inside = CGAffineTransform(scaleX: inner.width / canvas.width, y: inner.height / canvas.height)
            .concatenating(CGAffineTransform(translationX: inner.minX / canvas.width, y: inner.minY / canvas.height))
        return places.map { place in
            var moved = place
            (moved.scaleX, moved.offsetX) = (place.scaleX * inside.a, place.offsetX * inside.a + inside.tx)
            (moved.scaleY, moved.offsetY) = (place.scaleY * inside.d, place.offsetY * inside.d + inside.ty)
            moved.shown = place.shown.applying(inside)
            return moved
        }
    }

    /// As MediaLayers.draw puts it there.
    private static func place(of layer: EditProject.MediaLayer, source: CGSize, canvas: CGSize) -> SourceToCanvas? {
        let crop = layer.crop ?? .init(x: 0, y: 0, width: 1, height: 1)
        let part = CGRect(x: crop.x * source.width, y: crop.y * source.height, width: crop.width * source.width, height: crop.height * source.height)
        guard part.width > 0, part.height > 0 else { return nil }
        let width = layer.width * canvas.width, height = layer.shape == nil ? width * part.height / part.width : width
        let scale = max(width / part.width, height / part.height), middle = CGPoint(x: layer.x * canvas.width, y: layer.y * canvas.height)
        return SourceToCanvas(scaleX: source.width * scale / canvas.width, offsetX: (middle.x - part.midX * scale) / canvas.width,
                              scaleY: source.height * scale / canvas.height, offsetY: (middle.y - part.midY * scale) / canvas.height,
                              shown: CGRect(x: (middle.x - width / 2) / canvas.width, y: (middle.y - height / 2) / canvas.height, width: width / canvas.width, height: height / canvas.height)
                                  .intersection(CGRect(x: 0, y: 0, width: 1, height: 1)))
    }

    /// The place that shows most of a part of the movie, or the main picture when nothing of it is seen. A layer in front covers
    /// what lies behind it.
    static func place(showing part: CGRect, in places: [SourceToCanvas]) -> SourceToCanvas? {
        let steps = stride(from: 0.1, through: 0.9, by: 0.2), points = steps.flatMap { x in steps.map { CGPoint(x: part.minX + x * part.width, y: part.minY + $0 * part.height) } }
        let seen = places.indices.map { index in
            points.count { point in
                let at = places[index].point(point)
                return places[index].shown.contains(at) && !places[(index + 1)...].contains { $0.shown.contains(at) }
            }
        }
        guard let most = seen.max(), most > 0, let index = seen.lastIndex(of: most) else { return nil }
        return places[index]
    }

    /// The place in front at a point of the canvas.
    static func place(at point: CGPoint, in places: [SourceToCanvas]) -> SourceToCanvas? { places.last { $0.shown.contains(point) } }
}
