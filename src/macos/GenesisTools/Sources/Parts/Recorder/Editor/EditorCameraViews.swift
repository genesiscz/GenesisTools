import AVFoundation
import GenesisKit
import ImageIO
import SwiftUI

/// Shared between Style and Layers. The layer inspector uses layer ops for properties the stack exposes.
struct CameraBubbleSection: View {
    @Bindable var model: EditorModel
    var layerControls = false

    private static let corners: [(EditProject.CameraCorner, String, String)] = [
        (.topLeft, "↖", "Top left"), (.topRight, "↗", "Top right"),
        (.bottomLeft, "↙", "Bottom left"), (.bottomRight, "↘", "Bottom right"), (.custom, "Free", "Where you dragged it"),
    ]

    var body: some View {
        if let camera = model.project.camera {
            VStack(alignment: .leading, spacing: 10) {
                SwitchRow("Camera bubble", isOn: Binding(get: { camera.show }, set: { on in
                    if layerControls { model.edit([.layer(.init(id: EditProject.cameraLayerID, hidden: !on))]) }
                    else { model.changeCamera(.init(show: on)) }
                }))
                    .accessibilityIdentifier("recorder.style.camera")
                Text("Drag the bubble in the preview to move it, or its handle to size it.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
                SectionLabel(text: "Place")
                GenSegmentedTabs("Place", items: Self.corners.map { .init($0.0, $0.1) },
                                 selection: Binding(get: { camera.corner }, set: { model.changeCamera(.init(corner: $0)) }),
                                 minSegmentWidth: 30, identifier: "recorder.style.cameraCorner", fillsWidth: true)
                    .instantTooltip("A corner keeps the bubble the margin from two edges; Free is where you dragged it")
                InspectorSlider("Size", shows: "\(Int((camera.size * 100).rounded()))%", value: camera.size, in: EditProject.CameraChange.sizeRange, step: 1.0 / 100,
                                id: "recorder.style.cameraSize", spoken: "Camera bubble size",
                                help: "The side as a share of the canvas's short side") { value in
                    let size = value
                    let width = EditProject.layerWidth(forCameraSize: size, canvas: model.layerCanvasSize)
                    if layerControls && (0.05...1).contains(width) {
                        model.continuous("layer:camera:width", [.layer(.init(id: EditProject.cameraLayerID, width: width))])
                    } else { model.changeCamera(.init(size: size)) }
                }
                SectionLabel(text: "Shape")
                GenSegmentedTabs("Shape", items: EditProject.CameraShape.allCases.map { .init($0, $0.rawValue.capitalized) },
                                 selection: Binding(get: { camera.shape }, set: { shape in
                                     if layerControls { model.edit([.layer(.init(id: EditProject.cameraLayerID, shape: .some(shape)))]) }
                                     else { model.changeCamera(.init(shape: shape)) }
                                 }),
                                 minSegmentWidth: 50, identifier: "recorder.style.cameraShape", fillsWidth: true)
                SwitchRow("Mirror", isOn: Binding(get: { camera.mirror }, set: { model.changeCamera(.init(mirror: $0)) }))
                    .instantTooltip("Flips the camera picture as a mirror does, the way you saw yourself while recording")
                    .accessibilityIdentifier("recorder.style.cameraMirror")
            }
        }
    }
}

/// The bubble on the preview while the Style tab is open: its outline where the picture draws it, a drag on it moves it,
/// and the grip on its inner corner sizes it. A drag is many camera changes and one undo step.
struct CameraBubbleHandle: View {
    @Bindable var model: EditorModel
    let clock: PlayheadClock
    /// The bubble's corner of the canvas as the hand took a corner of the bubble: it can change under the drag.
    @State private var heldCorner: EditProject.CameraCorner?

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            if let camera = model.project.camera {
                let rect = camera.rect(canvas: size)
                let here = camera.shows(atSourceUs: TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project))
                let grip = Self.grip(heldCorner ?? camera.corner)
                HandleBox(rect: rect, look: HandleLook(line: .white.opacity(here ? 0.95 : 0.6), fill: .white.opacity(here ? 0.04 : 0.1),
                                                       radius: CameraFeed.cornerRadius(camera.shape, side: rect.width), isDashed: !here,
                                                       takesCorners: false),
                          corners: model.inspectedLayer == nil ? [grip] : HandleCorner.allCases, sizeTip: "Drag to size the bubble",
                          move: { start, by in
                              model.changeCamera(CameraPlacement.moved(camera, center: CGPoint(x: start.midX + by.width, y: start.midY + by.height), in: size))
                          }, resize: { corner, start, by in
                              if corner == grip {
                                  let side = CameraPlacement.side(start: start.width, translation: by, corner: camera.corner)
                                  model.changeCamera(CameraPlacement.resized(camera, side: side, in: size))
                              } else {
                                  if heldCorner == nil { heldCorner = camera.corner }
                                  resize(camera, corner, from: start, by: by, in: size)
                              }
                          }, drop: {
                              heldCorner = nil
                              model.finishGesture()
                          }) { frame in
                    frame
                        .instantTooltip(here ? "Camera bubble: drag to move" : "Camera bubble, hidden here: drag to move")
                        .accessibilityElement()
                        .accessibilityLabel(here ? "Camera bubble" : "Camera bubble, hidden at the playhead")
                        .accessibilityHint("Drag to move it")
                        .accessibilityAction(named: "Bigger") { model.changeCamera(.init(size: camera.size + 0.02)) }
                        .accessibilityAction(named: "Smaller") { model.changeCamera(.init(size: camera.size - 0.02)) }
                }
            }
        }
    }

    private static func grip(_ corner: EditProject.CameraCorner) -> HandleCorner {
        let grip = CameraPlacement.grip(corner)
        return HandleCorner.allCases.first { $0.isRight == (grip.x >= 0) && $0.isBottom == (grip.y >= 0) } ?? .topLeft
    }

    /// A corner that is not the bubble's own grip: the opposite corner stays where it is.
    private func resize(_ camera: EditProject.Camera, _ corner: HandleCorner, from start: CGRect, by: CGSize, in size: CGSize) {
        let delta = ((corner.isRight ? 1.0 : -1.0) * by.width + (corner.isBottom ? 1.0 : -1.0) * by.height) / 2
        guard let fraction = CameraPlacement.resized(camera, side: start.width + delta, in: size).size else { return }
        let half = fraction * min(size.width, size.height) / 2
        let x = corner.isRight ? start.minX + half : start.maxX - half
        let y = corner.isBottom ? start.minY + half : start.maxY - half
        model.changeCamera(.init(x: min(1, max(0, x / size.width)), y: min(1, max(0, y / size.height)), size: fraction))
    }
}

struct MediaLayerHandle: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer
    let clock: PlayheadClock
    @State private var aspect: CGFloat?
    @State private var draft: CGRect?

    var body: some View {
        GeometryReader { geometry in
            let size = geometry.size
            let time = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            if !layer.hidden, layer.startUs <= time, time < layer.endUs,
               let ratio = layer.shape == nil ? shownAspect : 1, ratio > 0, size.width > 0, size.height > 0 {
                let width = layer.width * size.width
                let height = width / ratio
                let saved = CGRect(x: layer.x * size.width - width / 2, y: layer.y * size.height - height / 2,
                                   width: width, height: height)
                let rect = draft ?? saved
                HandleBox(rect: rect, look: HandleLook(radius: layer.shape.map { CameraFeed.cornerRadius($0, side: rect.width) } ?? 0),
                          sizeTip: "Drag to resize \(layer.displayName)",
                          move: { start, by in
                              draft = HandleGeometry.held(start.offsetBy(dx: by.width, dy: by.height), middleIn: size)
                          }, resize: { corner, start, by in
                              draft = HandleGeometry.held(HandleGeometry.scaled(start, corner: corner, by: by, width: size.width * 0.05...size.width),
                                                          middleIn: size)
                          }, drop: { drop(saved: saved, size: size) }) { frame in
                    frame
                        .instantTooltip("Drag \(layer.displayName) to move it")
                        .accessibilityLabel("Move \(layer.displayName)")
                }
            }
        }
        .task(id: layer.file) {
            aspect = nil
            guard layer.source != .movie else { return }
            let folder = URL(fileURLWithPath: model.project.source.video).deletingLastPathComponent()
            let url = URL(fileURLWithPath: layer.file, relativeTo: folder)
            let result = await Self.aspect(of: url, kind: layer.kind)
            if !Task.isCancelled { aspect = result }
        }
    }

    /// Width over height of the part the layer shows.
    private var shownAspect: CGFloat? {
        let source = model.project.source
        let whole = layer.source == .movie ? CGFloat(source.width) / CGFloat(max(1, source.height)) : aspect
        guard let crop = layer.crop, crop.height > 0 else { return whole }
        return whole.map { $0 * crop.width / crop.height }
    }

    /// One op for the whole drag; the width goes with it only when a corner changed it.
    private func drop(saved: CGRect, size: CGSize) {
        defer { draft = nil }
        guard let rect = draft, rect != saved else { return }
        model.edit([.layer(.init(id: layer.id, x: rect.midX / size.width, y: rect.midY / size.height,
                                 width: rect.width == saved.width ? nil : rect.width / size.width))])
    }

    private nonisolated static func aspect(of url: URL, kind: EditProject.MediaLayer.Kind) async -> CGFloat? {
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
        }
    }
}
