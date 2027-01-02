import SwiftUI

/// How a zoom comes and goes, ready to take. Its aim stays with the zoom.
struct ZoomPreset: Identifiable, Equatable {
    let id: String
    let title: String
    let scale: Double
    /// nil: it comes closer over its whole length.
    let inMs: Int?
    let outMs: Int
    var follows = false
    /// How long a new one is.
    var seconds = 2.0

    static func all(hasCursor: Bool) -> [ZoomPreset] {
        [ZoomPreset(id: "punch", title: "Punch in", scale: 1.8, inMs: 120, outMs: 120),
         ZoomPreset(id: "push", title: "Slow push", scale: 1.35, inMs: nil, outMs: 0, seconds: 4),
         ZoomPreset(id: "inout", title: "In and out", scale: 1.5, inMs: 450, outMs: 450),
         hasCursor ? ZoomPreset(id: "follow", title: "Follow", scale: 1.8, inMs: 450, outMs: 450, follows: true)
             : ZoomPreset(id: "nudge", title: "A nudge", scale: 1.15, inMs: 100, outMs: 300, seconds: 0.8)]
    }

    /// A zoom of the whole canvas holds its place, so it gets no preset that follows the cursor.
    static func offered(for zoom: EditProject.Zoom?, hasCursor: Bool) -> [ZoomPreset] { all(hasCursor: hasCursor && zoom?.offersFollowCursor != false) }

    static func lengthMs(_ zoom: EditProject.Zoom) -> Int { Int((zoom.endUs - zoom.startUs) / 1000) }

    /// Whether a zoom moves like this one, however close it goes.
    func fits(_ zoom: EditProject.Zoom, hasCursor: Bool) -> Bool {
        let follows = zoom.mode == .follow && zoom.offersFollowCursor && hasCursor
        guard follows == self.follows, zoom.easeOutMs == outMs else { return false }
        return inMs.map { zoom.easeInMs == $0 } ?? (zoom.easeInMs * 10 >= Self.lengthMs(zoom) * 9)
    }

    func put(on zoom: inout EditProject.Zoom) {
        zoom.scale = scale
        zoom.easeInMs = inMs ?? min(5000, Self.lengthMs(zoom))
        zoom.easeOutMs = outMs
        if zoom.offersFollowCursor { zoom.mode = follows ? .follow : .manual }
    }
}

/// The moments of a zoom, 0 to 1 over its length: it is close at `close`, and it starts to leave at `leaves`.
struct ZoomMoments: Equatable {
    let lengthMs: Int
    let inMs: Int
    let outMs: Int

    init(_ zoom: EditProject.Zoom) { self.init(lengthMs: ZoomPreset.lengthMs(zoom), inMs: zoom.easeInMs, outMs: zoom.easeOutMs) }

    init(lengthMs: Int, inMs: Int, outMs: Int) { (self.lengthMs, self.inMs, self.outMs) = (max(1, lengthMs), max(0, inMs), max(0, outMs)) }

    var close: Double { min(1, Double(inMs) / Double(lengthMs)) }
    var leaves: Double { max(0, 1 - Double(outMs) / Double(lengthMs)) }

    /// How far it is in, by the renderer's own curve. One that is shorter than its two ways turns back before it is close.
    func amount(at share: Double) -> Double {
        let ms = share * Double(lengthMs)
        return ZoomCurve.amount(comes: inMs == 0 ? 1 : min(1, ms / Double(inMs)), left: outMs == 0 ? 1 : min(1, (Double(lengthMs) - ms) / Double(outMs)))
    }

    func path(in rect: CGRect) -> Path {
        Path { path in
            path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
            for step in 0...60 {
                let share = Double(step) / 60
                path.addLine(to: CGPoint(x: rect.minX + rect.width * CGFloat(share), y: rect.maxY - rect.height * CGFloat(amount(at: share))))
            }
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        }
    }
}

/// The curve of a preset as a small picture.
struct ZoomPresetPicture: View {
    let preset: ZoomPreset

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomPresetPicture")
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size), look = StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round), color = GraphicsContext.Shading.color(ToolNames[.zoom].color)
            guard !preset.follows else {
                let wave = Path { path in
                    path.move(to: CGPoint(x: 0, y: size.height * 0.8))
                    for step in 1...24 { path.addLine(to: CGPoint(x: size.width * CGFloat(step) / 24, y: size.height * (0.8 - CGFloat(step) / 24 * 0.6 + 0.13 * sin(CGFloat(step) * 0.9)))) }
                }
                return context.stroke(wave, with: color, style: look)
            }
            let ms = Int(preset.seconds * 1000), top = rect.height * (1 - min(1, (preset.scale - 1) / 0.8))
            let moments = ZoomMoments(lengthMs: ms, inMs: preset.inMs ?? ms, outMs: preset.outMs)
            context.stroke(moments.path(in: CGRect(x: 0, y: top, width: rect.width, height: rect.height - top)), with: color, style: look)
        }
        .padding(.horizontal, 17)
        .padding(.vertical, 13)
    }
}

extension EditorModel {
    /// Takes a preset for the chosen zoom, or draws a new one from the playhead.
    func takeZoom(_ preset: ZoomPreset, for id: String?) {
        if let id { return updateZoom(id) { preset.put(on: &$0) } }
        let span = TimelineMap.newSpan(atOutput: clock.outUs, lengthUs: Int64(preset.seconds * 1_000_000), in: project)
        let op = EditOp.Zoom(from: EditOpDiff.seconds(span.startUs), to: EditOpDiff.seconds(span.endUs), scale: preset.scale, follow: preset.follows ? true : nil, target: preset.follows ? nil : seenZoomTarget,
                             easeInMs: preset.inMs ?? Int(preset.seconds * 1000), easeOutMs: preset.outMs)
        edit([.zoom(op)]) { [weak self] before, after in
            guard let id = Self.addedID(before, after, { $0.zooms.map(\.id) }) else { return }
            self?.selection = .zoom(id)
            self?.goInto(span, zoom: id, of: after)
        }
    }

    /// The strength and the ways of one zoom for every other one of its kind; each keeps its aim and its time.
    func useZoomForAll(_ id: String) {
        guard let source = project.zooms.first(where: { $0.id == id }) else { return }
        change { project in
            for at in project.zooms.indices where Self.sameTarget(project.zooms[at], source) {
                (project.zooms[at].scale, project.zooms[at].easeInMs, project.zooms[at].easeOutMs) = (source.scale, source.easeInMs, source.easeOutMs)
            }
        }
    }

    /// Lets a zoom take everything that is on the picture, or only the movie inside its frame. The engine keeps the kind of a
    /// zoom for its life, so it is a new one in the place of the old.
    func setZoomTarget(_ id: String, _ target: EditProject.ZoomTarget) {
        guard let zoom = project.zooms.first(where: { $0.id == id }), (zoom.target ?? .picture) != target else { return }
        let op = EditOp.Zoom(from: EditOpDiff.seconds(zoom.startUs), to: EditOpDiff.seconds(zoom.endUs), scale: zoom.scale, focus: EditOp.Point(x: zoom.focusX, y: zoom.focusY), lane: zoom.lane, target: target,
                             easeInMs: zoom.easeInMs, easeOutMs: zoom.easeOutMs, track: zoom.track?.map { EditOp.ZoomKey(at: EditOpDiff.seconds($0.atUs), scale: $0.scale, x: $0.x, y: $0.y, ease: $0.ease) })
        edit([.unzoom(EditOp.Unzoom(id: id)), .zoom(op)]) { [weak self] before, after in
            guard let id = Self.addedID(before, after, { $0.zooms.map(\.id) }) else { return }
            self?.selection = .zoom(id)
        }
    }
}
