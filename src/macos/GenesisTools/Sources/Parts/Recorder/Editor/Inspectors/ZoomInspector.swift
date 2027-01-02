import SwiftUI

extension EditProject.Zoom {
    /// A picture zoom may follow the cursor. A canvas zoom holds its focus (0...1 of the canvas): the cursor moves inside
    /// the picture, so the renderer never follows it there (ZoomCurve.canvasView) and the service refuses follow for one.
    var offersFollowCursor: Bool { target != .canvas }
}

struct ZoomInspector: View {
    @Bindable var model: EditorModel

    /// The chosen zoom as it is at the playhead: with keys, its controls show the values of this moment.
    static func selected(_ model: EditorModel) -> EditProject.Zoom? {
        guard case let .zoom(id) = model.selection, let zoom = model.project.zooms.first(where: { $0.id == id }) else { return nil }
        return model.shown(zoom)
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomInspector")
        if let zoom = Self.selected(model) {
            let index = (model.project.zooms.firstIndex(where: { $0.id == zoom.id }) ?? 0) + 1
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: "Zoom \(index) of \(model.project.zooms.count)").font(RecorderSkin.title)
                let range = editRange(model.project, fromUs: zoom.startUs, toUs: zoom.endUs)
                Text(verbatim: [range.edit, range.recording].compactMap { $0 }.joined(separator: " · "))
                    .font(.system(size: 12).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
            }
            ZoomValues(model: model, zoom: zoom)
            Divider().overlay(RecorderPalette.hairline)
            MotionBlurSection(model: model)
        } else {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .firstTextBaseline) {
                    Text("Zoom").font(RecorderSkin.title)
                    if !model.project.zooms.isEmpty {
                        Text(verbatim: Plural.count(model.project.zooms.count, "zoom"))
                            .font(.system(size: 12)).foregroundStyle(RecorderPalette.dim)
                    }
                }
                Text("Click or drag in the zoom lane to add a zoom, or select one to change it. Z adds one at the playhead.")
                    .font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
                WideButton(title: "Add a zoom at the playhead", systemImage: "plus.magnifyingglass") { model.addZoom() }
                    .instantTooltip("A 2 s zoom from the playhead (Z)")
                AutoZoomButton(model: model)
                Divider().overlay(RecorderPalette.hairline)
                MotionBlurSection(model: model)
            }
        }
    }
}

/// One zoom for each group of clicks, or why there is none.
struct AutoZoomButton: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.autoZoomButton")
        WideButton(title: "Auto zoom from clicks", systemImage: "cursorarrow.click.2") { model.autoZoom() }
            .disabled(model.cursor == nil)
            .instantTooltip(model.cursor == nil ? "This recording has no cursor track" : "One zoom per group of clicks, following the cursor")
        if model.cursor == nil {
            Text("Needs a cursor track. A recording made with the recorder has one.")
                .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// How close one zoom goes, where it looks, and how it comes and goes.
struct ZoomValues: View {
    @Bindable var model: EditorModel
    let zoom: EditProject.Zoom

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomValues")
        let id = zoom.id
        VStack(alignment: .leading, spacing: 8) {
            InspectorSlider("Zoom level", words: NumberWords.percent, value: zoom.scale, in: 1.1...4, step: 1.0 / 20,
                            id: "recorder.zoom.level") { value in model.updateZoom(id) { $0.scale = value } }
            let alike = model.project.zooms.filter { EditorModel.sameTarget($0, zoom) }.count
            if alike > 1 {
                let title = alike == model.project.zooms.count ? "Apply Zoom Level to All"
                    : zoom.target == .canvas ? "Apply Zoom Level to All Canvas Zooms" : "Apply Zoom Level to All Picture Zooms"
                WideButton(title: title) { model.applyScaleToAll(of: zoom.id) }
            }
        }
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Zoom mode")
            if zoom.offersFollowCursor {
                GenSegmentedTabs("Zoom mode", items: [.init(EditProject.ZoomMode.follow, "Follow cursor"), .init(.manual, "Manual")],
                                 selection: Binding(get: { zoom.mode }, set: { mode in model.updateZoom(id) { $0.mode = mode } }),
                                 minSegmentWidth: 110, identifier: "recorder.zoom.mode", fillsWidth: true)
                if zoom.mode == .follow && model.cursor == nil {
                    Text("This recording has no cursor track, so the zoom holds the focus below.")
                        .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                }
            } else {
                Text("A canvas zoom holds the focus below. The cursor moves inside the picture, so only a picture zoom follows it.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("recorder.zoom.mode.canvas")
            }
            FocusPicker(model: model, zoom: zoom)
        }
        VStack(alignment: .leading, spacing: 8) {
            InspectorSlider("Zoom in", words: NumberWords.ms, value: Double(zoom.easeInMs), in: 0...1500,
                            spoken: "Zoom in time") { value in
                model.updateZoom(id) { $0.easeInMs = Int((value / 50).rounded()) * 50 }
            }
            InspectorSlider("Zoom out", words: NumberWords.ms, value: Double(zoom.easeOutMs), in: 0...1500,
                            spoken: "Zoom out time") { value in
                model.updateZoom(id) { $0.easeOutMs = Int((value / 50).rounded()) * 50 }
            }
        }
        WideButton(title: "Delete zoom", systemImage: "trash", role: .destructive) { model.deleteSelection() }
    }
}

/// One setting for all zooms, shown with a zoom selected too: how much the picture smears while a zoom moves.
struct MotionBlurSection: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.motionBlurSection")
        let blur = (model.project.motion ?? .init()).blur
        let label = blur == 0 ? "Off" : "\(Int((blur * 100).rounded()))%"
        VStack(alignment: .leading, spacing: 6) {
            InspectorSlider("Motion blur, all zooms", words: { $0 == 0 ? "Off" : "\(Int(($0 * 100).rounded()))%" }, value: blur, in: 0...1, step: 1.0 / 20,
                            id: "recorder.zoom.motionBlur", spoken: "Motion blur for all zooms",
                            help: "Smears the picture while a zoom moves in, out or along with the cursor, as a camera would (50% by default). 0 keeps every frame sharp.",
                            isOff: model.project.zooms.isEmpty) { value in
                model.setLooks { $0.motion = EditProject.Motion(blur: value) }
            }
            if model.project.zooms.isEmpty {
                Text("Applies while a zoom moves; this edit has no zoom yet.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// The zoom focus picker's geometry, in the space a zoom's focus counts in. All rects are 0...1 of that space or of the
/// picture, from the top left. A picture zoom's space is the movie's picture. A canvas zoom's is the framed canvas
/// (R5 4: ZoomCurve.canvasView, Looks.zoomCanvas), so its picker shows the canvas with the tile where the frame puts the
/// picture, and a point in the picker is the focus the export reads. Before 2026-11-09 every zoom's picker showed the
/// bare picture: a drag onto the phone of a phone-left frame stored 0.5, and the export zoomed into the background.
struct FocusPickerLayout: Equatable {
    /// Width over height of the space.
    var aspect: CGFloat
    /// Where the picture's tile is drawn in the space.
    var tile: CGRect
    /// The part of the picture the tile shows.
    var crop: CGRect
    /// The zoomed view at the zoom's full scale, as ZoomCurve.View draws it.
    var box: CGRect
    /// The frame drawn around the tile; nil when the space is the picture.
    var frame: EditProject.Frame?

    static func make(project: EditProject, zoom: EditProject.Zoom) -> FocusPickerLayout {
        let source = CGSize(width: max(1, CGFloat(project.source.width)), height: max(1, CGFloat(project.source.height)))
        let half = 0.5 / max(1, zoom.scale)
        let box = ZoomCurve.View(scale: zoom.scale, centerX: min(max(zoom.focusX, half), 1 - half),
                                 centerY: min(max(zoom.focusY, half), 1 - half)).rect
        let whole = CGRect(x: 0, y: 0, width: 1, height: 1)
        // Without a frame the canvas is the picture.
        guard zoom.target == .canvas, let frame = project.frame else {
            return FocusPickerLayout(aspect: source.width / source.height, tile: whole, crop: whole, box: box, frame: nil)
        }
        let sizes = EditRenderer.outputSizes(source: source, maxHeight: 0, aspect: frame.aspect)
        // The renderer's placement. A cover crop follows the cursor while the movie plays; the picker shows it centred.
        let placement = Looks.framePlacement(frame, picture: sizes.picture, canvas: sizes.canvas)
        // Core Image counts y from the bottom, the picker from the top.
        func topLeft(_ rect: CGRect, of size: CGSize) -> CGRect {
            CGRect(x: rect.minX / size.width, y: 1 - rect.maxY / size.height, width: rect.width / size.width, height: rect.height / size.height)
        }
        return FocusPickerLayout(aspect: sizes.canvas.width / sizes.canvas.height, tile: topLeft(placement.inner, of: sizes.canvas),
                                 crop: placement.crop.map { topLeft($0, of: sizes.picture) } ?? whole, box: box, frame: frame)
    }

    /// The focus a point of a picker `size` large stands for, kept inside the space.
    func focus(at point: CGPoint, size: CGSize) -> (x: Double, y: Double) {
        (min(max(0, Double(point.x / max(1, size.width))), 1), min(max(0, Double(point.y / max(1, size.height))), 1))
    }
}

/// The frame under the zoom with the zoomed rectangle on it; dragging moves the focus.
private struct FocusPicker: View {
    @Bindable var model: EditorModel
    let zoom: EditProject.Zoom

    var body: some View {
        let _ = RenderProbe.hit("recorder.focusPicker")
        let layout = FocusPickerLayout.make(project: model.project, zoom: zoom)
        GeometryReader { geometry in
            let size = geometry.size
            let rect = Self.scaled(layout.box, to: size)
            let tile = Self.scaled(layout.tile, to: size)
            ZStack(alignment: .topLeading) {
                if let frame = layout.frame {
                    Rectangle().fill(Self.fill(frame.background))
                } else {
                    Color.black
                }
                Group {
                    if let image = model.filmstrip.tile(atSource: zoom.track == nil ? zoom.startUs : min(max(zoom.startUs, model.restUs), max(zoom.startUs, zoom.endUs - 1)))?.image {
                        let full = CGSize(width: tile.width / max(1e-6, layout.crop.width), height: tile.height / max(1e-6, layout.crop.height))
                        Image(decorative: image, scale: 1).resizable()
                            .frame(width: full.width, height: full.height)
                            .offset(x: -layout.crop.minX * full.width, y: -layout.crop.minY * full.height)
                    } else {
                        Color.black
                    }
                }
                .frame(width: tile.width, height: tile.height, alignment: .topLeading)
                .clipShape(RoundedRectangle(cornerRadius: (layout.frame?.cornerRadius ?? 0) * min(size.width, size.height), style: .continuous))
                .offset(x: tile.minX, y: tile.minY)
                Color.black.opacity(0.35)
                RoundedRectangle(cornerRadius: 4).strokeBorder(Color.white, lineWidth: 1.5)
                    .frame(width: rect.width, height: rect.height)
                    .offset(x: rect.minX, y: rect.minY)
                Circle().fill(Color.white).frame(width: 12, height: 12)
                    .offset(x: rect.midX - 6, y: rect.midY - 6)
            }
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                let focus = layout.focus(at: value.location, size: size)
                model.updateZoom(zoom.id) {
                    $0.focusX = focus.x
                    $0.focusY = focus.y
                    if $0.mode == .follow, model.cursor != nil {
                        $0.mode = .manual
                        model.show("Set to Manual: the zoom holds the place you picked.", error: false)
                    }
                }
            })
        }
        .aspectRatio(layout.aspect, contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel("Zoom focus")
        .accessibilityValue("x \(Int((zoom.heldFocus.x * 100).rounded()))%, y \(Int((zoom.heldFocus.y * 100).rounded()))%"
            + (layout.frame == nil ? "" : " of the canvas"))
        .accessibilityAdjustableAction { direction in nudgeFocus(dx: direction == .increment ? 0.02 : -0.02, dy: 0) }
        .accessibilityAction(named: "Move Up") { nudgeFocus(dx: 0, dy: -0.02) }
        .accessibilityAction(named: "Move Down") { nudgeFocus(dx: 0, dy: 0.02) }
        .focusable()
        .onKeyPress(.leftArrow) { nudgeFocus(dx: -0.02, dy: 0); return .handled }
        .onKeyPress(.rightArrow) { nudgeFocus(dx: 0.02, dy: 0); return .handled }
        .onKeyPress(.upArrow) { nudgeFocus(dx: 0, dy: -0.02); return .handled }
        .onKeyPress(.downArrow) { nudgeFocus(dx: 0, dy: 0.02); return .handled }
        .accessibilityIdentifier("recorder.zoom.focus")
    }

    /// The keyboard and VoiceOver path to aim the zoom: 2 % of the picker's space per step (the picture, or the canvas
    /// for a canvas zoom), kept where the frame can go.
    private func nudgeFocus(dx: Double, dy: Double) {
        model.nudgeZoom(zoom.id, dx: dx, dy: dy)
    }

    private static func scaled(_ rect: CGRect, to size: CGSize) -> CGRect {
        CGRect(x: rect.minX * size.width, y: rect.minY * size.height, width: rect.width * size.width, height: rect.height * size.height)
    }

    /// The frame's background as the picker draws it: an image background shows its first color, as the renderer does
    /// while the picture is missing, so the inspector reads no file.
    private static func fill(_ background: EditProject.Background) -> AnyShapeStyle {
        switch background.kind {
        case .none: AnyShapeStyle(Color.black)
        case .gradient where background.colors.count > 1:
            AnyShapeStyle(LinearGradient(colors: background.colors.map(swiftColor), startPoint: .topLeading, endPoint: .bottomTrailing))
        case .color, .gradient, .image: AnyShapeStyle(background.colors.first.map(swiftColor) ?? .black)
        }
    }
}
