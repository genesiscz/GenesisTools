import AVFoundation
import GenesisKit
import Observation
import SwiftUI

/// Where a zoom looks: the picture of its middle with a frame on it. A hand moves the frame, and its corners say how close.
struct ZoomAim: View {
    let model: EditorModel
    let zoom: EditProject.Zoom
    @State private var stage = ZoomAimPicture()
    @State private var attempt = 0
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomAim")
        let layout = FocusPickerLayout.make(project: model.project, zoom: zoom), isCanvas = zoom.target == .canvas, color = ToolNames[.zoom].color
        VStack(alignment: .leading, spacing: 6) {
            frameStage(layout, color)
                .task(id: Moment(zoom: zoom.id, atUs: middleUs, project: isCanvas ? plain : nil, attempt: attempt)) { await stage.load(model, zoom: zoom, atUs: middleUs, plain: isCanvas ? plain : nil) }
            if let failure = stage.failure {
                FailureInline(message: failure, outcome: "The picture to aim at did not load", action: "Draw the picture for a zoom", area: "recorder",
                              identifier: "recorder.zoom.focus.failure") { attempt += 1 }
            }
        }
    }

    private func frameStage(_ layout: FocusPickerLayout, _ color: Color) -> some View {
        GeometryReader { place in
            let size = place.size, box = CGRect(x: layout.box.minX * size.width, y: layout.box.minY * size.height, width: layout.box.width * size.width, height: layout.box.height * size.height)
            ZStack(alignment: .topLeading) {
                Color.black
                if let picture = stage.picture {
                    Image(decorative: picture, scale: 1).resizable().frame(width: size.width, height: size.height)
                } else if stage.isCut {
                    Text("Its seconds are cut out of the movie").font(.system(size: 12)).foregroundStyle(.white.opacity(0.75)).multilineTextAlignment(.center)
                        .padding(8).frame(width: size.width, height: size.height, alignment: .top).allowsHitTesting(false)
                }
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
        .accessibilityElement()
        .accessibilityLabel("Where the zoom looks")
        .accessibilityValue("\(Int((zoom.heldFocus.x * 100).rounded())) % from the left, \(Int((zoom.heldFocus.y * 100).rounded())) % from the top")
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
        let attempt: Int
    }

    /// A zoom with keys looks somewhere else at each moment, so its picture is the one of the playhead.
    private var middleUs: Int64 {
        let middle = zoom.playedMiddle(in: model.project.clips)
        guard zoom.track != nil else { return middle }
        let now = min(max(zoom.startUs, model.restUs), max(zoom.startUs, zoom.endUs - 1))
        return TimelineMap.outputTime(ofSource: now, in: model.project) == nil ? middle : now
    }

    private var plain: EditProject {
        var project = model.project
        (project.zooms, project.transitions, project.revision) = ([], nil, 0)
        return project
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
        // The way that the hand went further decides, so that one straight drag inward shrinks as one outward grows.
        let across = (corner.isRight ? hand.width : -hand.width) / max(1, start.width), down = (corner.isBottom ? hand.height : -hand.height) / max(1, start.height)
        let grows = abs(across) >= abs(down) ? across : down
        let width = min(size.width, max(size.width / 4, start.width * (1 + grows))), height = width * start.height / max(1, start.width)
        return CGRect(x: corner.isRight ? start.minX : start.maxX - width, y: corner.isBottom ? start.minY : start.maxY - height, width: width, height: height)
    }
}

extension EditorModel {
    /// 2 % of the picture for each press of an arrow key, held inside it.
    func nudgeZoom(_ id: String, dx: Double, dy: Double) {
        updateZoom(id) {
            $0.nudgeFocus(dx: dx, dy: dy)
            if $0.mode == .follow { $0.mode = .manual }
        }
    }
}

extension EditProject.Zoom {
    /// The middle of what plays of it, in source time. The movie has no picture of a moment that is cut out.
    func playedMiddle(in clips: [EditProject.Clip]) -> Int64 {
        let parts = clips.map { (from: max($0.fromUs, startUs), to: min($0.toUs, endUs)) }.filter { $0.from < $0.to }
        var rest = parts.reduce(0) { $0 + $1.to - $1.from } / 2
        for part in parts {
            if rest < part.to - part.from { return part.from + rest }
            rest -= part.to - part.from
        }
        return (startUs + endUs) / 2
    }

    /// The middle that the frame and the export use: a view this close never leaves the picture.
    var heldFocus: (x: Double, y: Double) {
        let half = 0.5 / max(1, scale)
        return (min(max(half, focusX), 1 - half), min(max(half, focusY), 1 - half))
    }

    /// From where the frame is drawn, and never past where it can go, so that the next press back moves it at once.
    mutating func nudgeFocus(dx: Double, dy: Double) {
        let from = heldFocus
        (focusX, focusY) = (from.x + dx, from.y + dy)
        (focusX, focusY) = heldFocus
    }
}

/// The picture under the aim, or why it did not come.
@MainActor
@Observable
final class ZoomAimPicture {
    private(set) var picture: CGImage?
    private(set) var failure: String?
    /// Nothing of the zoom plays, so there is no picture of the canvas to aim at.
    private(set) var isCut = false

    /// `plain` is the edit without its zooms, for a zoom of the whole canvas; nil takes the moment from the movie.
    func load(_ model: EditorModel, zoom: EditProject.Zoom, atUs: Int64, plain: EditProject?) async {
        if picture != nil { try? await Task.sleep(for: .milliseconds(200)) }
        guard !Task.isCancelled else { return }
        let span = HubPerf.begin("recorder.zoom.aimPicture", "\(atUs) us", awaits: true)
        defer { span.end() }
        do {
            let made: CGImage?
            if let plain {
                guard let at = TimelineMap.outputTime(ofSource: atUs, in: model.project) else { return (picture, failure, isCut) = (nil, nil, true) }
                made = try await stillFrames(project: plain, atOutput: [at], zoom: ZoomState(project: plain, cursor: model.cursor), maxHeight: 720).first
            } else {
                let generator = AVAssetImageGenerator(asset: model.asset)
                generator.appliesPreferredTrackTransform = true
                generator.maximumSize = CGSize(width: 1280, height: 1280)
                made = try await generator.image(at: EditRenderer.us(atUs)).image
            }
            guard !Task.isCancelled else { return }
            (picture, failure, isCut) = (made, nil, false)
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            HubPerf.log("recorder.zoom.aim failed at \(atUs) µs: \(error.localizedDescription)")
            (picture, failure, isCut) = (nil, error.localizedDescription, false)
        }
    }
}
