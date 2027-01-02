import SwiftUI

/// What comes closer and when, and how the picture moves.
struct ZoomPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomPage")
        let zooms = model.project.zooms.sorted { $0.startUs < $1.startUs }, at = context.chosen("zoom").flatMap { id in zooms.firstIndex { $0.id == id } }
        let zoom = at.map { zooms[$0] }, presets = ZoomPreset.offered(for: zoom, hasCursor: model.cursor != nil)
        ToolPage(.zoom, says: at.map { "\($0 + 1)/\(zooms.count)" } ?? (zooms.isEmpty ? nil : Plural.count(zooms.count, "zoom"))) {
            ToolTiles(presets, chosen: zoom.flatMap { zoom in presets.first { $0.fits(zoom, hasCursor: model.cursor != nil) }?.id }, title: \.title, pick: { model.takeZoom($0, for: zoom?.id) }) { ZoomPresetPicture(preset: $0) }
        } chosen: {
            if let zoom {
                // Beside an upright picture the aim has the room of the desk.
                if !Self.aimsAtDesk(model) { ToolSection { ZoomAim(model: model, zoom: model.shown(zoom)) } }
                ZoomCloseness(model: model, zoom: model.shown(zoom))
                KeySection(model.keyHand(zoom) { change in model.updateZoom(zoom.id, change) }, changes: zoom.mode == .follow ? "how close it is" : "how close it is or where it looks")
                ZoomTimes(model: model, zoom: zoom)
                ToolSection {
                    VStack(spacing: 9) {
                        ElementCopyLook(model: model, ref: ItemRef(kind: "zoom", id: zoom.id), word: "zoom")
                        ZoomKeys(model: model, zoom: zoom, alike: zooms.filter { EditorModel.sameTarget($0, zoom) }.count)
                    }
                }
            } else {
                ToolSection {
                    InspectorNote(zooms.isEmpty ? "One of these draws a zoom from the playhead. Or draw it on its lane, or press Z." : "Choose a zoom below, on its lane, or take one of these for a new one.")
                    if model.cursor != nil { AutoZoomButton(model: model) }
                }
                // Without a zoom nothing moves, so there is nothing to smear.
                if !zooms.isEmpty { ToolSection { ZoomBlur(model: model) } }
                ToolSection { TiltControls(model: model) }
                ToolSection { LensControls(model: model) }
            }
        }
        .keys {
            Button { model.addZoom() } label: { Label("Add", systemImage: "plus") }.buttonStyle(EditorKeyStyle(height: 27))
                .instantTooltip("A 2 s zoom from the playhead (Z)").accessibilityIdentifier("recorder.zoom.add")
        }
    }

    static func aimsAtDesk(_ model: EditorModel) -> Bool { model.layerCanvasSize.height > model.layerCanvasSize.width }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.zoom, owns: ["zoom"], key: RecorderTools.key(.zoom), says: { _ in
            let count = model.project.zooms.count
            return count == 0 ? "No zoom yet" : [Plural.count(count, "zoom"), model.project.tilt == nil ? nil : "a tilt"].compactMap { $0 }.joined(separator: ", ")
        }, list: { AnyView(ZoomList(model: model, context: $0)) }) { AnyView(ZoomPage(model: model, context: $0)) }
    }
}

/// The aim and the curve of the chosen zoom, and all zooms of the edit.
private struct ZoomList: View {
    let model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomList")
        let zooms = model.project.zooms.sorted { $0.startUs < $1.startUs }
        if let id = context.chosen("zoom"), let zoom = zooms.first(where: { $0.id == id }) {
            if ZoomPage.aimsAtDesk(model) {
                ToolSection(zoom.target == .canvas ? "The whole picture" : "The movie") { ZoomAim(model: model, zoom: model.shown(zoom)).containerRelativeFrame(.vertical) { height, _ in min(350, height * 0.48) }.frame(maxWidth: .infinity) } trailing: { Text("Drag the frame to aim") }
            }
            ZoomCurveView(model: model, zoom: zoom)
        }
        ToolItems(.zoom, title: EditorModel.all(zooms.count, "zoom"), items: zooms.map { zoom in
            model.item(.zoom(zoom.id), NumberWords.times(zoom.scale) + (zoom.mode == .follow && zoom.offersFollowCursor && model.cursor != nil ? ", follows the cursor" : zoom.target == .canvas ? ", everything" : ""), fromUs: zoom.startUs, toUs: zoom.endUs)
        }, context: context)
    }
}

private struct ZoomCloseness: View {
    let model: EditorModel
    let zoom: EditProject.Zoom

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomCloseness")
        let id = zoom.id
        ToolSection {
            ToolSlider("How close", zoom.scale, in: 1.05...4, step: 0.05, id: "recorder.zoom.level", words: NumberWords.times) { value in model.updateZoom(id) { $0.scale = value } }
            ToolNumbers([
                InspectorRow("recorder.zoom.x", "X", .number(place(zoom.focusX) { zoom, value in zoom.focusX = value }), spoken: "Aim from the left", help: "Where it looks, from the left edge"),
                InspectorRow("recorder.zoom.y", "Y", .number(place(zoom.focusY) { zoom, value in zoom.focusY = value }), spoken: "Aim from the top", help: "Where it looks, from the top edge"),
            ], columns: 2)
            if zoom.offersFollowCursor, model.cursor != nil {
                ToolLine("Follows") {
                    GenSegmentedTabs("Follows", items: [.init(EditProject.ZoomMode.manual, "A place"), .init(.follow, "The cursor")], selection: Binding(get: { zoom.mode }, set: { mode in model.updateZoom(id) { $0.mode = mode } }),
                                     minSegmentWidth: 60, identifier: "recorder.zoom.mode")
                }
            } else if model.cursor != nil {
                InspectorNote("A zoom of everything holds its place. Only a zoom of the movie follows the cursor.")
            }
            ToolLine("Comes closer") {
                GenSegmentedTabs("Comes closer", items: [.init(EditProject.ZoomTarget.picture, "The movie"), .init(.canvas, "Everything")], selection: Binding(get: { zoom.target ?? .picture }, set: { model.setZoomTarget(id, $0) }),
                                 minSegmentWidth: 60, identifier: "recorder.zoom.target")
            }
            .instantTooltip("The movie inside its frame, or the finished picture with all that stands on it")
        }
    }

    private func place(_ value: Double, _ set: @escaping (inout EditProject.Zoom, Double) -> Void) -> InspectorRow.Number {
        var number = InspectorRow.Number(value, in: 0...1, step: 0.01, words: NumberWords.percent) { value in
            model.updateZoom(zoom.id) {
                set(&$0, value)
                $0.mode = .manual
            }
        }
        number.shownTimes = 100
        return number
    }
}

private struct ZoomTimes: View {
    let model: EditorModel
    let zoom: EditProject.Zoom

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomTimes")
        let id = zoom.id, times = PlayedTimes(model.project, startUs: zoom.startUs, endUs: zoom.endUs)
        ToolSection("In and out", value: model.plays(fromUs: zoom.startUs, toUs: zoom.endUs)) {
            ToolNumbers([
                InspectorRow("recorder.zoom.from", "From", .number(.init(times.from, in: 0...max(0.01, times.whole - 0.1), step: 0.05, words: NumberWords.seconds) { value in
                    let moved = times.moved(toUs: PlayedTimes.us(value))
                    model.moveZoom(id, startUs: moved.startUs, endUs: moved.endUs)
                }), help: "The second of the movie where it starts"),
                InspectorRow("recorder.zoom.lasts", "Lasts", .number(.init(times.lasts, in: 0.1...max(0.2, times.whole - times.from), step: 0.05, words: NumberWords.seconds) { value in
                    model.moveZoom(id, startUs: zoom.startUs, endUs: times.end(afterUs: PlayedTimes.us(value)))
                }), help: "How long it is, with its ways in and out"),
            ], columns: 2)
            ToolSlider("Grows", Double(zoom.easeInMs), in: 0...5000, step: 10, id: "recorder.zoom.in", spoken: "How long it comes closer", words: NumberWords.ms) { value in model.updateZoom(id) { $0.easeInMs = Int(value) } }
            ToolSlider("Goes back", Double(zoom.easeOutMs), in: 0...5000, step: 10, id: "recorder.zoom.out", spoken: "How long it goes back", words: NumberWords.ms) { value in model.updateZoom(id) { $0.easeOutMs = Int(value) } }
            ZoomBlur(model: model)
        }
    }
}

private struct ZoomBlur: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomBlur")
        ToolSlider("Motion blur", (model.project.motion ?? .init()).blur, in: 0...1, step: 0.01, id: "recorder.zoom.motionBlur", spoken: "Motion blur of all zooms", help: "All zooms smear by this much while they move, as a camera would", shownTimes: 100,
                   words: NumberWords.percent) { value in model.setLooks { $0.motion = EditProject.Motion(blur: value) } }
    }
}

private struct ZoomKeys: View {
    let model: EditorModel
    let zoom: EditProject.Zoom
    let alike: Int

    var body: some View {
        let _ = RenderProbe.hit("recorder.zoomKeys")
        HStack(spacing: 8) {
            Button("Same for all zooms") { model.useZoomForAll(zoom.id) }.buttonStyle(EditorKeyStyle(.main, height: 36, fills: true)).disabled(alike < 2)
                .instantTooltip("Every other zoom goes as close and moves as this one. Each keeps its aim and its time").accessibilityIdentifier("recorder.zoom.useForAll")
            Button { model.duplicateSelection() } label: { Image(systemName: "plus.square.on.square") }.buttonStyle(EditorKeyStyle(height: 36))
                .instantTooltip("A copy right after it (⌘D). Aim it at another place and the picture glides there").accessibilityLabel("Duplicate the zoom").accessibilityIdentifier("recorder.zoom.duplicate")
            Button(role: .destructive) { model.deleteSelection() } label: { Image(systemName: "trash") }.buttonStyle(EditorKeyStyle(height: 36))
                .instantTooltip("Delete the zoom (⌫)").accessibilityLabel("Delete the zoom").accessibilityIdentifier("recorder.zoom.delete")
        }
        .padding(.bottom, 4)
    }
}
