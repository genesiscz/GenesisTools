import AVFoundation
import SwiftUI

/// Where a zoom looks: the picture of its middle with a frame on it. A hand moves the frame, and its corners say how close.
struct ZoomAim: View {
    let model: EditorModel
    let zoom: EditProject.Zoom
    @State private var picture: CGImage?
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let layout = FocusPickerLayout.make(project: model.project, zoom: zoom), isCanvas = zoom.target == .canvas, color = ToolNames[.zoom].color
        GeometryReader { place in
            let size = place.size, box = CGRect(x: layout.box.minX * size.width, y: layout.box.minY * size.height, width: layout.box.width * size.width, height: layout.box.height * size.height)
            ZStack(alignment: .topLeading) {
                Color.black
                if let picture { Image(decorative: picture, scale: 1).resizable().frame(width: size.width, height: size.height) }
                Path { path in
                    path.addRect(CGRect(origin: .zero, size: size))
                    path.addRect(box)
                }
                .fill(.black.opacity(0.5), style: FillStyle(eoFill: true)).allowsHitTesting(false)
                frame(box, in: size, color)
                Text(verbatim: NumberWords.times(zoom.scale)).font(.system(size: 11.5, weight: .heavy, design: .rounded)).foregroundStyle(.black.opacity(0.85))
                    .padding(.horizontal, 7).padding(.vertical, 3).background(color, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .offset(x: box.minX + 5, y: box.minY + 5).allowsHitTesting(false)
            }
        }
        .aspectRatio(layout.aspect, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .task(id: Moment(zoom: zoom.id, atUs: middleUs, project: isCanvas ? plain : nil)) { await load(isCanvas) }
        .accessibilityElement()
        .accessibilityLabel("Where the zoom looks")
        .accessibilityValue("\(Int((zoom.focusX * 100).rounded())) % from the left, \(Int((zoom.focusY * 100).rounded())) % from the top")
        .accessibilityAdjustableAction { model.nudgeZoom(zoom.id, dx: $0 == .increment ? 0.02 : -0.02, dy: 0) }
        .accessibilityAction(named: "Move Up") { model.nudgeZoom(zoom.id, dx: 0, dy: -0.02) }
        .accessibilityAction(named: "Move Down") { model.nudgeZoom(zoom.id, dx: 0, dy: 0.02) }
        .focusable()
        .onMoveCommand { direction in
            let step = [MoveCommandDirection.left: (-0.02, 0.0), .right: (0.02, 0.0), .up: (0.0, -0.02), .down: (0.0, 0.02)][direction] ?? (0, 0)
            model.nudgeZoom(zoom.id, dx: step.0, dy: step.1)
        }
        .accessibilityIdentifier("recorder.zoom.focus")
    }

    // MARK: The picture

    /// The picture of the whole canvas needs everything that stands on it; the one of the movie only its moment.
    private struct Moment: Equatable {
        let zoom: String
        let atUs: Int64
        let project: EditProject?
    }

    private var middleUs: Int64 { (zoom.startUs + zoom.endUs) / 2 }

    private var plain: EditProject {
        var project = model.project
        (project.zooms, project.transitions, project.revision) = ([], nil, 0)
        return project
    }

    private func load(_ isCanvas: Bool) async {
        if picture != nil { try? await Task.sleep(for: .milliseconds(200)) }
        guard !Task.isCancelled else { return }
        let made: CGImage?
        if isCanvas, let at = TimelineMap.outputTime(ofSource: middleUs, in: model.project) {
            let project = plain, cursor = model.cursor
            made = try? await stillFrames(project: project, atOutput: [at], zoom: ZoomState(project: project, cursor: cursor), maxHeight: 720).first
        } else {
            let generator = AVAssetImageGenerator(asset: model.asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: 1280, height: 1280)
            made = try? await generator.image(at: EditRenderer.us(middleUs)).image
        }
        if let made, !Task.isCancelled { picture = made }
    }

    // MARK: The frame

    private func frame(_ box: CGRect, in size: CGSize, _ color: Color) -> some View {
        HandleBox(rect: box, look: HandleLook(line: color), sizeTip: "Drag a corner: a smaller frame is closer", move: { (start: CGRect, hand: CGSize) in
            aim(start.offsetBy(dx: hand.width, dy: hand.height), in: size)
        }, resize: { (corner: HandleCorner, start: CGRect, hand: CGSize) in
            aim(Self.resized(start, corner, hand, in: size), in: size)
        }, drop: { model.finishGesture() }) { (frame: HandleFrame) in frame.instantTooltip("Drag the frame to aim") }
    }

    private func aim(_ rect: CGRect, in size: CGSize) {
        let next = Self.aimed(rect, in: size)
        model.updateZoom(zoom.id) {
            ($0.scale, $0.focusX, $0.focusY) = (next.scale, next.x, next.y)
            // Who aims by hand does not want the view to go with the cursor.
            if $0.mode == .follow { $0.mode = .manual }
        }
    }

    /// The strength and the middle of a frame, held inside the picture.
    static func aimed(_ rect: CGRect, in size: CGSize) -> (scale: Double, x: Double, y: Double) {
        let scale = min(4, max(1.05, (Double(size.width / max(1, rect.width)) * 20).rounded() / 20)), half = 0.5 / scale
        let held = { (value: CGFloat, whole: CGFloat) in min(1 - half, max(half, Double(value / max(1, whole)))) }
        return (scale, held(rect.midX, size.width), held(rect.midY, size.height))
    }

    /// The frame with one corner under the hand and the opposite one still. It keeps the shape of the picture.
    static func resized(_ start: CGRect, _ corner: HandleCorner, _ hand: CGSize, in size: CGSize) -> CGRect {
        let grows = max((corner.isRight ? hand.width : -hand.width) / max(1, start.width), (corner.isBottom ? hand.height : -hand.height) / max(1, start.height))
        let width = min(size.width, max(size.width / 4, start.width * (1 + grows))), height = width * start.height / max(1, start.width)
        return CGRect(x: corner.isRight ? start.minX : start.maxX - width, y: corner.isBottom ? start.minY : start.maxY - height, width: width, height: height)
    }
}

extension EditorModel {
    /// 2 % of the picture for each press of an arrow key, held inside it.
    func nudgeZoom(_ id: String, dx: Double, dy: Double) {
        updateZoom(id) {
            $0.focusX = min(max(0, $0.focusX + dx), 1)
            $0.focusY = min(max(0, $0.focusY + dy), 1)
            if $0.mode == .follow { $0.mode = .manual }
        }
    }
}
