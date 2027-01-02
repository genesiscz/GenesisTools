import SwiftUI

/// How close a zoom is over its time, for a drawing: 0 is the whole picture, 1 the closest that it gets.
struct ZoomShape {
    let moments: ZoomMoments
    let motion: MotionTrack?
    let startUs: Int64
    let lengthUs: Int64
    let scale: Double
    /// The closest that it gets.
    let most: Double

    init(_ zoom: EditProject.Zoom) {
        (moments, motion, startUs, scale) = (ZoomMoments(zoom), zoom.motion, zoom.startUs, zoom.scale)
        lengthUs = max(1, zoom.endUs - zoom.startUs)
        most = max(1.01, motion?.keys.map(\.place.size).max() ?? zoom.scale)
    }

    func share(of us: Int64) -> Double { min(1, max(0, Double(us - startUs) / Double(lengthUs))) }
    func height(of scale: Double) -> Double { (scale - 1) / (most - 1) }

    /// What the keys ask for there, before the ways in and out.
    func asked(at share: Double) -> Double { height(of: motion?.place(at: startUs + Int64(share * Double(lengthUs))).size ?? scale) }

    func path(in rect: CGRect) -> Path {
        Path { path in
            path.move(to: CGPoint(x: rect.minX, y: rect.maxY))
            // A key that jumps has to stand upright, so the steps are finer with keys.
            let steps = motion == nil ? 60 : 160
            for step in 0...steps {
                let share = Double(step) / Double(steps)
                path.addLine(to: CGPoint(x: rect.minX + rect.width * CGFloat(share), y: rect.maxY - rect.height * CGFloat(moments.amount(at: share) * asked(at: share))))
            }
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY))
        }
    }
}

/// The curve of a zoom on its block in the timeline, with a key at each moment where it changes.
struct ZoomLaneCurve: View {
    let zoom: EditProject.Zoom

    private static func rect(_ size: CGSize) -> CGRect { CGRect(x: 4, y: 5, width: size.width - 8, height: size.height - 11) }

    /// A short block has no room for a curve that says something.
    static func fits(_ size: CGSize) -> Bool { size.width > 46 && size.height > 16 }

    /// Where words of this length stand on the block: under the line, between its two keys. nil: they would lie on a key or on a
    /// way in or out, so the block keeps its words and gets no curve.
    static func words(_ zoom: EditProject.Zoom, length: CGFloat, on size: CGSize) -> ClosedRange<CGFloat>? {
        guard fits(size) else { return nil }
        let moments = ZoomMoments(zoom), rect = rect(size)
        let from = rect.minX + rect.width * CGFloat(moments.close) + 5.5, to = rect.minX + rect.width * CGFloat(moments.leaves) - 5
        return to - from >= length ? from...to : nil
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomLaneCurve")
        Canvas { context, size in
            guard Self.fits(size) else { return }
            let shape = ZoomShape(zoom), moments = shape.moments
            // With keys of its own the line goes up and down through the words, so it is lighter than they are.
            let rect = Self.rect(size), ink = GraphicsContext.Shading.color(.black.opacity(shape.motion == nil ? 0.55 : 0.28))
            context.stroke(shape.path(in: rect), with: ink, style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
            // Its own keys are drawn over it, and they can be taken.
            guard shape.motion == nil else { return }
            for share in [moments.close, moments.leaves] where moments.close <= moments.leaves {
                let x = rect.minX + rect.width * CGFloat(share)
                context.fill(KeyMark.path(at: CGPoint(x: x, y: rect.minY), radius: 3.5), with: .color(.black.opacity(0.8)))
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

/// How close the picture is over time, with four keys that a hand moves: when it starts, when it is close, when it leaves and
/// when it is gone. The two upper ones also say how close. The keys over time of a zoom stand on the same curve, with a white edge.
struct ZoomCurveView: View {
    let model: EditorModel
    let zoom: EditProject.Zoom
    @Environment(\.editorSkin) private var skin
    @State private var held: (key: Key, zoom: EditProject.Zoom)?

    enum Key: Hashable {
        case starts, close, leaves, gone
        /// One of its keys over time.
        case own(Int)

        static let ends: [Key] = [.starts, .close, .leaves, .gone]
    }

    static let height: CGFloat = 118
    /// The zoom takes the middle, with room at both sides to pull it longer.
    private static let side: CGFloat = 0.13
    /// The drawing goes up to this strength, so that a stronger one is higher.
    private static let most = 4.0

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomCurveView")
        ToolSection("How close, \(model.plays(fromUs: zoom.startUs, toUs: zoom.endUs))") {
            GeometryReader { place in
                let shape = ZoomShape(zoom), rect = Self.room(place.size, shape.most), color = ToolNames[.zoom].color
                ZStack(alignment: .topLeading) {
                    Canvas { context, size in
                        let curve = shape.path(in: rect)
                        context.fill(curve, with: .color(color.opacity(0.28)))
                        let line = Path { path in
                            path.move(to: CGPoint(x: 0, y: rect.maxY))
                            path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
                            path.addPath(curve)
                            path.move(to: CGPoint(x: rect.maxX, y: rect.maxY))
                            path.addLine(to: CGPoint(x: size.width, y: rect.maxY))
                        }
                        context.stroke(line, with: .color(color), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
                    }
                    ForEach(Key.ends + (shape.motion?.isByHand == true ? shape.motion?.keys.indices.map(Key.own) ?? [] : []), id: \.self) { key in
                        let isOwn = if case .own = key { true } else { false }
                        KeyMark.path(at: CGPoint(x: 11, y: 11), radius: isOwn ? 6.5 : 8).fill(held?.key == key ? .white : color).stroke(isOwn ? .white : skin.colors.stage, lineWidth: isOwn ? 2 : 1.5)
                            .frame(width: 22, height: 22).contentShape(Rectangle())
                            .offset(Self.place(key, shape, rect))
                            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named("zoom.curve")).onChanged { move(key, $0, rect) }.onEnded { _ in
                                held = nil
                                model.finishGesture()
                            })
                            .simultaneousGesture(TapGesture().onEnded { if case .own(let index) = key, let motion = shape.motion { model.goTo(key: motion.keys[index].atUs) } })
                            .instantTooltip(Self.tip(key))
                            .accessibilityElement().accessibilityLabel(Self.tip(key)).accessibilityIdentifier("recorder.zoom.key.\(key)")
                    }
                }
                .coordinateSpace(name: "zoom.curve")
            }
            .frame(height: Self.height)
        } trailing: { Text(verbatim: NumberWords.times(model.shown(zoom).scale)) }
    }

    static func room(_ size: CGSize, _ scale: Double) -> CGRect {
        let up = CGFloat(min(1, 0.35 + 0.65 * (scale - 1) / (most - 1))) * (size.height - 26)
        return CGRect(x: size.width * side, y: size.height - 13 - up, width: size.width * (1 - 2 * side), height: up)
    }

    /// Where the sign of a key begins.
    private static func place(_ key: Key, _ shape: ZoomShape, _ rect: CGRect) -> CGSize {
        let share: Double, up: Double
        switch key {
        case .starts: (share, up) = (0, 0)
        case .gone: (share, up) = (1, 0)
        case .close: (share, up) = (shape.moments.close, shape.asked(at: shape.moments.close))
        case .leaves: (share, up) = (shape.moments.leaves, shape.asked(at: shape.moments.leaves))
        case .own(let index):
            guard let own = shape.motion?.keys[index] else { return .zero }
            (share, up) = (shape.share(of: own.atUs), shape.height(of: own.place.size))
        }
        return CGSize(width: rect.minX + rect.width * CGFloat(share) - 11, height: rect.maxY - rect.height * CGFloat(up) - 11)
    }

    private static func tip(_ key: Key) -> String {
        switch key {
        case .starts: "The zoom starts here"
        case .close: "It is close from here on. Up is closer"
        case .leaves: "It goes back from here on. Up is closer"
        case .gone: "The whole picture again"
        case .own: "A key: drag it to another time, up is closer"
        }
    }

    private func move(_ key: Key, _ drag: DragGesture.Value, _ rect: CGRect) {
        let from = held?.zoom ?? zoom
        held = (key, from)
        let next = Self.moved(key, from, byShare: Double(drag.translation.width / max(1, rect.width)), up: Double(-drag.translation.height / (Self.height - 26)))
        if key == .starts || key == .gone {
            model.moveZoom(zoom.id, startUs: max(0, next.startUs), endUs: min(model.project.source.durationUs, next.endUs))
        } else if next.track != from.track {
            model.updateZoom(zoom.id) { $0.track = next.track }
        } else {
            model.updateZoom(zoom.id) { ($0.easeInMs, $0.easeOutMs, $0.scale) = (next.easeInMs, next.easeOutMs, next.track == nil ? next.scale : $0.scale) }
        }
    }

    /// A zoom with one key moved by a share of its length, and by a share of the height of the drawing.
    static func moved(_ key: Key, _ zoom: EditProject.Zoom, byShare share: Double, up: Double) -> EditProject.Zoom {
        var next = zoom
        let length = Double(ZoomPreset.lengthMs(zoom)), ms = share * length
        let closer = { (scale: Double) in (min(4, max(1.05, scale + up / 0.65 * (most - 1))) * 20).rounded() / 20 }
        let step = { (value: Double) in Int((value / 10).rounded()) * 10 }
        switch key {
        case .starts: next.startUs = min(zoom.endUs - 200_000, zoom.startUs + Int64(ms * 1000))
        case .gone: next.endUs = max(zoom.startUs + 200_000, zoom.endUs + Int64(ms * 1000))
        case .close: (next.easeInMs, next.scale) = (step(min(length - Double(zoom.easeOutMs), max(0, Double(zoom.easeInMs) + ms))), closer(zoom.scale))
        case .leaves: (next.easeOutMs, next.scale) = (step(min(length - Double(zoom.easeInMs), max(0, Double(zoom.easeOutMs) - ms))), closer(zoom.scale))
        case .own(let index):
            guard var motion = zoom.motion, motion.keys.indices.contains(index) else { return zoom }
            let own = motion.keys[index]
            var place = own.place
            place.size = closer(own.place.size)
            motion.set(at: own.atUs, place)
            motion.move(index, to: motion.held(own.atUs + Int64(ms * 1000), moving: index, in: zoom.span))
            next.motion = motion
        }
        next.easeInMs = min(5000, max(0, next.easeInMs))
        next.easeOutMs = min(5000, max(0, next.easeOutMs))
        return next
    }
}
