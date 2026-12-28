import SwiftUI

/// The curve of a zoom on its block in the timeline, with a key at each moment where it changes.
struct ZoomLaneCurve: View {
    let item: EffectItem

    var body: some View {
        Canvas { context, size in
            // A short block has no room for a curve that says something.
            guard size.width > 46, size.height > 16 else { return }
            let moments = ZoomMoments(lengthMs: Int((item.endUs - item.startUs) / 1000), inMs: item.easeInMs, outMs: item.easeOutMs)
            let rect = CGRect(x: 4, y: 5, width: size.width - 8, height: size.height - 11), ink = GraphicsContext.Shading.color(.black.opacity(0.55))
            context.stroke(moments.path(in: rect), with: ink, style: StrokeStyle(lineWidth: 1.5, lineJoin: .round))
            for share in [moments.close, moments.leaves] where moments.close <= moments.leaves {
                let x = rect.minX + rect.width * CGFloat(share)
                context.fill(ZoomKey.path(at: CGPoint(x: x, y: rect.minY), radius: 3.5), with: .color(.black.opacity(0.8)))
            }
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

enum ZoomKey {
    static func path(at point: CGPoint, radius: CGFloat) -> Path {
        Path { path in
            path.move(to: CGPoint(x: point.x, y: point.y - radius))
            path.addLine(to: CGPoint(x: point.x + radius, y: point.y))
            path.addLine(to: CGPoint(x: point.x, y: point.y + radius))
            path.addLine(to: CGPoint(x: point.x - radius, y: point.y))
            path.closeSubpath()
        }
    }
}

/// How close the picture is over time, with four keys that a hand moves: when it starts, when it is close, when it leaves and
/// when it is gone. The two upper ones also say how close.
struct ZoomCurveView: View {
    let model: EditorModel
    let zoom: EditProject.Zoom
    @Environment(\.editorSkin) private var skin
    @State private var held: (key: Key, zoom: EditProject.Zoom)?

    enum Key: CaseIterable { case starts, close, leaves, gone }

    static let height: CGFloat = 118
    /// The zoom takes the middle, with room at both sides to pull it longer.
    private static let side: CGFloat = 0.13
    /// The drawing goes up to this strength, so that a stronger one is higher.
    private static let most = 4.0

    var body: some View {
        ToolSection("How close, \(model.plays(fromUs: zoom.startUs, toUs: zoom.endUs))") {
            GeometryReader { place in
                let rect = Self.room(place.size, zoom.scale), moments = ZoomMoments(zoom), color = ToolNames[.zoom].color
                ZStack(alignment: .topLeading) {
                    Canvas { context, size in
                        var area = moments.path(in: rect)
                        context.fill(area, with: .color(color.opacity(0.28)))
                        area = Path { path in
                            path.move(to: CGPoint(x: 0, y: rect.maxY))
                            path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
                            path.addPath(moments.path(in: rect))
                            path.move(to: CGPoint(x: rect.maxX, y: rect.maxY))
                            path.addLine(to: CGPoint(x: size.width, y: rect.maxY))
                        }
                        context.stroke(area, with: .color(color), style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
                    }
                    ForEach(Key.allCases, id: \.self) { key in
                        ZoomKey.path(at: CGPoint(x: 11, y: 11), radius: 8).fill(held?.key == key ? .white : color).stroke(skin.colors.stage, lineWidth: 1.5)
                            .frame(width: 22, height: 22).contentShape(Rectangle())
                            .offset(x: Self.x(key, moments, rect) - 11, y: (key == .starts || key == .gone ? rect.maxY : rect.minY) - 11)
                            .gesture(DragGesture(minimumDistance: 1, coordinateSpace: .named("zoom.curve")).onChanged { move(key, $0, rect) }.onEnded { _ in held = nil })
                            .instantTooltip(Self.tip(key))
                            .accessibilityElement().accessibilityLabel(Self.tip(key)).accessibilityIdentifier("recorder.zoom.key.\(key)")
                    }
                }
                .coordinateSpace(name: "zoom.curve")
            }
            .frame(height: Self.height)
        } trailing: { Text(verbatim: NumberWords.times(zoom.scale)) }
    }

    static func room(_ size: CGSize, _ scale: Double) -> CGRect {
        let up = CGFloat(min(1, 0.35 + 0.65 * (scale - 1) / (most - 1))) * (size.height - 26)
        return CGRect(x: size.width * side, y: size.height - 13 - up, width: size.width * (1 - 2 * side), height: up)
    }

    private static func x(_ key: Key, _ moments: ZoomMoments, _ rect: CGRect) -> CGFloat {
        let share: Double = switch key { case .starts: 0; case .close: moments.close; case .leaves: moments.leaves; case .gone: 1 }
        return rect.minX + rect.width * CGFloat(share)
    }

    private static func tip(_ key: Key) -> String {
        switch key {
        case .starts: "The zoom starts here"
        case .close: "It is close from here on. Up is closer"
        case .leaves: "It goes back from here on. Up is closer"
        case .gone: "The whole picture again"
        }
    }

    private func move(_ key: Key, _ drag: DragGesture.Value, _ rect: CGRect) {
        let from = held?.zoom ?? zoom
        held = (key, from)
        let next = Self.moved(key, from, byShare: Double(drag.translation.width / max(1, rect.width)), up: Double(-drag.translation.height / (Self.height - 26)))
        if key == .starts || key == .gone {
            model.moveZoom(zoom.id, startUs: max(0, next.startUs), endUs: min(model.project.source.durationUs, next.endUs))
        } else {
            model.updateZoom(zoom.id) { ($0.easeInMs, $0.easeOutMs, $0.scale) = (next.easeInMs, next.easeOutMs, next.scale) }
        }
    }

    /// A zoom with one key moved by a share of its length, and by a share of the height of the drawing.
    static func moved(_ key: Key, _ zoom: EditProject.Zoom, byShare share: Double, up: Double) -> EditProject.Zoom {
        var next = zoom
        let length = Double(ZoomPreset.lengthMs(zoom)), ms = share * length, scale = min(4, max(1.05, zoom.scale + up / 0.65 * (most - 1)))
        let step = { (value: Double) in Int((value / 10).rounded()) * 10 }
        switch key {
        case .starts: next.startUs = min(zoom.endUs - 200_000, zoom.startUs + Int64(ms * 1000))
        case .gone: next.endUs = max(zoom.startUs + 200_000, zoom.endUs + Int64(ms * 1000))
        case .close: (next.easeInMs, next.scale) = (step(min(length - Double(zoom.easeOutMs), max(0, Double(zoom.easeInMs) + ms))), (scale * 20).rounded() / 20)
        case .leaves: (next.easeOutMs, next.scale) = (step(min(length - Double(zoom.easeInMs), max(0, Double(zoom.easeOutMs) - ms))), (scale * 20).rounded() / 20)
        }
        next.easeInMs = min(5000, max(0, next.easeInMs))
        next.easeOutMs = min(5000, max(0, next.easeOutMs))
        return next
    }
}
