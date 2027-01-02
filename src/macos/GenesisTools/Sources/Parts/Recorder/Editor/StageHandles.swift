import AVFoundation
import SwiftUI

/// The frame of a text on the preview: a drag moves it, a corner makes it larger, and the dot over it turns it. The other texts
/// show their frame under the pointer. A text is of the canvas, so a zoom never moves it.
struct TextHandles: View {
    @Bindable var model: EditorModel
    let clock: PlayheadClock
    /// The canvas the export draws (PreviewView). This overlay has its shape, so a share of it times `size` is a point here.
    let canvas: CGSize
    @State private var pointed: String?
    /// The text when the hand took it.
    @State private var taken: MotionPlace?

    var body: some View {
        let _ = RenderProbe.hit("recorder.textHandles")
        GeometryReader { geometry in
            let size = geometry.size, us = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            ZStack(alignment: .topLeading) {
                Color.clear.allowsHitTesting(false)
                ForEach((model.project.texts ?? []).filter { us >= $0.startUs && us < $0.endUs }) { note in
                    if let area = TextArea.of(note, in: model.project, atSourceUs: us, canvas: canvas, ink: model.zoom.cardInk) { box(note, area, in: size).zIndex(model.selectedText == note.id ? 1 : 0) }
                }
            }
        }
    }

    private func box(_ note: EditProject.TextNote, _ area: HandleArea, in size: CGSize) -> some View {
        let isChosen = model.selectedText == note.id, id = note.id
        let rect = CGRect(x: area.rect.minX * size.width, y: area.rect.minY * size.height, width: area.rect.width * size.width, height: area.rect.height * size.height)
        let now = model.shown(note).place
        return HandleBox(rect: rect.insetBy(dx: min(-5, (rect.width - 24) / 2), dy: min(-4, (rect.height - 22) / 2)),
                         look: HandleLook(line: .white.opacity(isChosen ? 1 : pointed == id ? 0.8 : 0.35), radius: 4), corners: isChosen ? HandleCorner.allCases : [], sizeTip: "Drag to change the size",
                         move: { _, by in
                             let start = take(id, now)
                             model.updateText(id) { ($0.x, $0.y) = (min(1, max(0, start.x + by.width / max(1, size.width))), min(1, max(0, start.y + by.height / max(1, size.height)))) }
                         }, resize: { corner, frame, by in
                             let start = take(id, now), factor = HandleGeometry.factor(frame, corner: corner, by: by)
                             model.updateText(id) { $0.size = min($0.sizeMax, max(0.02, (start.size * factor * 1000).rounded() / 1000)) }
                         }, drop: {
                             taken = nil
                             model.finishGesture()
                         }) { frame in
            frame.shadow(color: .black.opacity(0.6), radius: 1)
                .simultaneousGesture(SpatialTapGesture().onEnded { tap in model.clickPicture(at: CGPoint(x: tap.location.x / size.width, y: tap.location.y / size.height), size: size) })
                .simultaneousGesture(TapGesture(count: 2).onEnded {
                    model.selectedText = id
                    model.textToType = id
                })
                .onHover { inside in pointed = inside ? id : pointed == id ? nil : pointed }
                .instantTooltip("\(note.text): drag to move, double-click to write")
                .accessibilityElement()
                .accessibilityLabel("Text \(note.text)")
                .accessibilityAddTraits(isChosen ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { model.selectedText = id }
        }
        .turning(area.turn, set: isChosen ? { turn in model.updateText(id) { $0.turn = turn == 0 ? nil : turn } } : nil)
    }

    private func take(_ id: String, _ now: MotionPlace) -> MotionPlace {
        if let taken { return taken }
        if model.selectedText != id { model.selectedText = id }
        taken = now
        return now
    }
}

/// Where a text stands on the canvas, as the renderer draws it.
enum TextArea {
    /// 0...1 of the canvas from its top left, straight; the turn is beside it. Nil when nothing is drawn.
    static func of(_ note: EditProject.TextNote, in project: EditProject, atSourceUs us: Int64, canvas: CGSize, ink: TextCardInk) -> HandleArea? {
        guard canvas.width >= 1, canvas.height >= 1 else { return nil }
        guard let scene = TextCardScene(note, looks: project.looks, atSourceUs: us, speed: 1) else {
            let now = MotionKeys.placed(note, atSourceUs: us)
            return Looks.textPlateUnitRect(now, canvas: canvas).map { HandleArea($0, turn: now.turn ?? 0) }
        }
        let card = Looks.laid(note, scene: scene, ink: ink, size: canvas), box = card.layout.box.scaled(scene.scale)
        return HandleArea(CGRect(x: (card.centre.x + box.left) / canvas.width, y: (card.centre.y + box.top) / canvas.height,
                                 width: (box.right - box.left) / canvas.width, height: (box.bottom - box.top) / canvas.height), turn: scene.place.turn)
    }
}

/// The frame of a picture or a video on top: moved, sized, turned by the dot over it, and cut by its sides. While a side is
/// pulled the whole picture shows pale behind it.
struct MediaLayerHandle: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer
    let clock: PlayheadClock
    @State private var cutting: Cutting?
    @State private var preview = CropPreview()

    /// The layer when the hand took a side, and where all of its picture lies then.
    private struct Cutting {
        let frame: CGRect
        let cut: HandleCut
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.mediaLayerHandle")
        GeometryReader { geometry in
            let size = geometry.size, time = TimelineMap.sourceTime(atOutput: clock.outUs, in: model.project)
            if !layer.hidden, layer.startUs <= time, time < layer.endUs, size.width > 0, size.height > 0, let area = model.area(of: layer, in: size) {
                let rect = area.rect, now = model.shown(layer)
                ZStack(alignment: .topLeading) {
                    if let cutting, let picture = preview.picture {
                        Image(decorative: picture, scale: 1).resizable().frame(width: cutting.cut.whole.width, height: cutting.cut.whole.height).opacity(0.45)
                            .rotationEffect(.degrees(area.turn), anchor: UnitPoint(x: (cutting.frame.midX - cutting.cut.whole.minX) / cutting.cut.whole.width, y: (cutting.frame.midY - cutting.cut.whole.minY) / cutting.cut.whole.height))
                            .offset(x: cutting.cut.whole.minX, y: cutting.cut.whole.minY).allowsHitTesting(false)
                    }
                    HandleBox(rect: rect, look: HandleLook(radius: layer.shape.map { CameraFeed.cornerRadius($0, side: rect.width) } ?? 0), sizeTip: "Drag to resize \(layer.displayName)",
                              move: { start, by in put(HandleGeometry.held(start.offsetBy(dx: by.width, dy: by.height), middleIn: size), nil, in: size) },
                              resize: { corner, start, by in
                                  let next = HandleGeometry.scaled(start, corner: corner, by: by, width: size.width * 0.05...size.width)
                                  put(HandleGeometry.held(HandleGeometry.settled(next, from: start, turn: area.turn), middleIn: size), next.width, in: size)
                              }, drop: {
                                  cutting = nil
                                  preview.forget()
                                  model.finishGesture()
                              }) { frame in
                        frame
                            .simultaneousGesture(SpatialTapGesture().onEnded { tap in model.clickPicture(at: CGPoint(x: tap.location.x / size.width, y: tap.location.y / size.height), size: size) })
                            .instantTooltip("Drag \(layer.displayName) to move it")
                            .accessibilityLabel("Move \(layer.displayName)")
                    }
                    .turning(now.turn ?? 0) { turn in model.changeLayer(layer.id) { $0.turn = turn == 0 ? nil : turn } }
                    // A square or a circle takes its own middle part of the picture, so its sides have nothing to cut.
                    .cutting(layer.shape != nil ? nil : { grip, start, by in cut(grip, start, by, now, in: size) })
                }
            }
        }
        .task(id: layer.file) { await model.readShape(of: layer) }
    }

    private func put(_ rect: CGRect, _ width: CGFloat?, in size: CGSize) {
        model.changeLayer(layer.id) {
            ($0.x, $0.y) = (rect.midX / size.width, rect.midY / size.height)
            if let width { $0.width = min(1, max(0.05, width / size.width)) }
        }
    }

    private func cut(_ grip: HandleGrip, _ start: CGRect, _ by: CGSize, _ now: EditProject.MediaLayer, in size: CGSize) {
        let old = now.crop ?? .init(x: 0, y: 0, width: 1, height: 1)
        let taken = cutting ?? Cutting(frame: start, cut: HandleCut(frame: start, part: CGRect(x: old.x, y: old.y, width: old.width, height: old.height)))
        if cutting == nil {
            cutting = taken
            readPicture()
        }
        let part = taken.cut.part(of: taken.cut.pulled(taken.frame, grip: grip, by: by)), whole = model.wholeAspect(of: layer) ?? Double(taken.cut.whole.width / taken.cut.whole.height)
        let next = EditProject.MediaLayer.Crop(x: part.minX, y: part.minY, width: part.width, height: part.height)
        model.changeLayer(layer.id) { $0.cut(to: part.width > 0.995 && part.height > 0.995 ? nil : next, source: whole, canvas: Double(size.width / size.height)) }
    }

    private func readPicture() {
        let us = max(layer.startUs, min(layer.endUs - 1, model.restUs)), shown = layer, movie = model.asset
        preview.read {
            let span = HubPerf.begin("recorder.stage.cropPicture", shown.file)
            defer { span.end() }
            return await LayerSource.picture(shown, movie: movie, atUs: us)
        }
    }
}

/// The frame that stands pale behind a picture while its sides are pulled. Each pull reads its own: the playhead moves
/// between two pulls, and a read of an earlier one must not land in a later one.
@MainActor @Observable
final class CropPreview {
    private(set) var picture: CGImage?
    @ObservationIgnored private var reading: Task<Void, Never>?

    @discardableResult
    func read(_ load: @escaping @MainActor () async -> CGImage?) -> Task<Void, Never> {
        forget()
        let next = Task { [weak self] in
            let found = await load()
            if !Task.isCancelled { self?.picture = found }
        }
        reading = next
        return next
    }

    func forget() {
        reading?.cancel()
        picture = nil
    }
}

extension HandleGeometry {
    /// How much larger a thing gets when a hand pulls a corner of its frame away from the middle, whichever corner it has.
    static func factor(_ rect: CGRect, corner: HandleCorner, by: CGSize) -> Double {
        let half = CGSize(width: max(1, rect.width / 2), height: max(1, rect.height / 2)), out = CGSize(width: by.width * (corner.isRight ? 1 : -1), height: by.height * (corner.isBottom ? 1 : -1))
        return min(8, max(0.1, 1 + (out.width * half.width + out.height * half.height) / (half.width * half.width + half.height * half.height)))
    }
}
