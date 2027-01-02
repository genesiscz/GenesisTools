import SwiftUI

struct LayerInspector: View {
    let model: EditorModel
    @State private var defaultsOpen = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerInspector")
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Layers").font(.headline)
                Spacer()
                Button { defaultsOpen = true } label: { Image(systemName: "slider.horizontal.3").frame(width: 26, height: 26) }
                .buttonStyle(.genHoverPlain())
                .accessibilityLabel("Layer drop settings")
                .instantTooltip("Set the place and size of new layers")
                .popover(isPresented: $defaultsOpen) { LayerDropSettings() }
            }
            if let row = model.inspectedLayer {
                Picker("Layer", selection: Binding(get: { row.id }, set: { model.selectLayer($0) })) {
                    ForEach(model.layerRows) { item in Label(item.name, systemImage: item.icon).tag(item.id) }
                }
                .accessibilityIdentifier("recorder.layers.selection")
                LayerValues(model: model, row: row)
            }
            WideButton(title: EditorModel.addLayerTitle, systemImage: "plus") { model.chooseLayerFile() }
        }
        .accessibilityIdentifier("recorder.layers.inspector")
    }
}

/// The place, the size and the time of one layer.
struct LayerValues: View {
    let model: EditorModel
    let row: EditorLayerRow

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerValues")
        if let media = row.media {
            MediaLayerInspector(model: model, layer: media).id(media.id)
        } else if let camera = model.project.camera {
            CameraBubbleSection(model: model, layerControls: true)
            let size = model.layerCanvasSize
            let rect = camera.rect(canvas: size)
            place("Horizontal position", rect.midX / size.width) { x in model.changeCamera(.init(x: x, y: rect.midY / size.height)) }
            place("Vertical position", rect.midY / size.height) { y in model.changeCamera(.init(x: rect.midX / size.width, y: y)) }
            LabeledContent("Span", value: "Whole recording")
            LabeledContent("Opacity", value: "100%")
        }
    }

    private func place(_ title: String, _ value: Double, _ move: @escaping (Double) -> Void) -> some View {
        InspectorSlider(title, words: NumberWords.share, value: value, in: 0...1, step: 0.005, move: move)
    }
}

struct LayerDropSettings: View {
    @State private var defaults = EditorModel.DropDefaults()

    var body: some View {
        let _ = RenderProbe.hit("recorder.layerDropSettings")
        VStack(alignment: .leading, spacing: 12) {
            Picker("Place dropped files at", selection: $defaults.atPointer) {
                Text("Centre").tag(false)
                Text("Pointer").tag(true)
            }
            InspectorSlider("Initial width", words: NumberWords.percent, value: defaults.width, in: 0.05...1, step: 0.01) { defaults.width = $0 }
        }.padding().frame(width: 250)
            .onChange(of: defaults.width) { _, _ in defaults.save() }
            .onChange(of: defaults.atPointer) { _, _ in defaults.save() }
    }
}

private struct MediaLayerInspector: View {
    let model: EditorModel
    let layer: EditProject.MediaLayer

    var body: some View {
        let _ = RenderProbe.hit("recorder.mediaLayerInspector")
        SwitchRow("Visible", isOn: Binding(get: { !layer.hidden }, set: { set(.init(id: layer.id, hidden: !$0)) }))
        let now = model.shown(layer)
        share("Horizontal position", now.x) { $0.x = $1 }
        share("Vertical position", now.y) { $0.y = $1 }
        share("Width", now.width, 0.05...1) { $0.width = $1 }
        share("Opacity", now.opacity) { $0.opacity = $1 }
        Picker("Shape", selection: Binding(get: { layer.shape }, set: { set(.init(id: layer.id, shape: .some($0))) })) {
            Text("Original").tag(nil as EditProject.CameraShape?)
            ForEach(EditProject.CameraShape.allCases, id: \.self) { shape in
                Text(shape.rawValue.capitalized).tag(Optional(shape))
            }
        }
        if layer.source != .movie {
            Picker("Stands", selection: Binding(get: { layer.behind }, set: { depth in
                set(.init(id: layer.id, behind: depth.flatMap { EditOp.LayerDepth(rawValue: $0.rawValue) } ?? EditOp.LayerDepth.none))
            })) {
                Text("Over the texts").tag(nil as EditProject.MediaLayer.Depth?)
                Text("Under the texts").tag(Optional(EditProject.MediaLayer.Depth.texts))
                if model.project.matte != nil || layer.behind == .person {
                    Text("Behind the person").tag(Optional(EditProject.MediaLayer.Depth.person))
                }
            }
            .accessibilityIdentifier("recorder.layers.depth")
        }
        SectionLabel(text: "Span in the recording")
        let duration = Int(model.project.source.durationUs)
        let bound = duration < Int.max ? duration + 1 : Int.max
        seconds("Start", value: Int(layer.startUs), upper: bound, fractionDigits: 6) { value in
            guard value < layer.endUs else { return false }
            set(.init(id: layer.id, startUs: Int64(value)))
            return true
        }
        seconds("End", value: Int(layer.endUs), upper: bound, fractionDigits: 6) { value in
            guard value > layer.startUs, value <= duration else { return false }
            set(.init(id: layer.id, endUs: Int64(value)))
            return true
        }
        if layer.kind == .video, layer.source != .movie {
            seconds("Start in video", value: layer.videoStartMs, upper: Int.max, fractionDigits: 3) { value in
                guard value < Int.max else { return false }
                set(.init(id: layer.id, videoStartMs: value))
                return true
            }
            SwitchRow("Play video sound", isOn: Binding(get: { layer.videoSound },
                                                        set: { set(.init(id: layer.id, videoSound: $0)) }))
            SwitchRow("Loop video", isOn: Binding(get: { layer.loop }, set: { set(.init(id: layer.id, loop: $0)) }))
        }
    }

    private func set(_ op: EditOp.Layer) { model.edit([.layer(op)]) }

    /// The steps of a hand are one step of Undo, and with keys a new value is a key at the playhead.
    private func share(_ title: String, _ value: Double, _ range: ClosedRange<Double> = 0...1, _ change: @escaping (inout EditProject.MediaLayer, Double) -> Void) -> some View {
        InspectorSlider(title, words: NumberWords.share, value: value, in: range, step: 0.005) { value in model.changeLayer(layer.id) { change(&$0, value) } }
    }

    private func seconds(_ label: String, value: Int, upper: Int, fractionDigits: Int,
                         apply: @escaping (Int) -> Bool) -> some View {
        let step = fractionDigits == 6 ? 100_000 : 100
        return LabeledContent(label) {
            // Allow values just outside the edit's bounds so a bad span can report its validation error.
            KitNumberField("\(label) in seconds", value: Binding(get: { value }, set: { next in
                if next != value, next < 0 || !apply(next) {
                    model.show("Enter a time within the layer’s range.", error: true)
                }
            }), in: -step...upper, step: step, suffix: .text("s"),
                           style: .bare, fractionDigits: fractionDigits)
        }
    }
}

extension EditorModel {
    var layerCanvasSize: CGSize {
        EditRenderer.outputSizes(source: CGSize(width: project.source.width, height: project.source.height),
                                 maxHeight: 0, aspect: project.frame?.aspect).canvas
    }
}
