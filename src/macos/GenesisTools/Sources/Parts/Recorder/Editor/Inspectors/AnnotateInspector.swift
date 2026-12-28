import SwiftUI

/// Lines of text over the picture: a list, and for the selected one its words, place, size, style and length.
struct TextInspector: View {
    @Bindable var model: EditorModel

    var body: some View {
        let list = model.project.texts ?? []
        VStack(alignment: .leading, spacing: 10) {
            Text("Annotate").font(RecorderSkin.title)
            Text("A title or a step's name over the picture for a time. It stays in place through a zoom and fades in and out. An arrow, box or circle points at something and moves with a zoom.")
                .font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
            WideButton(title: "Add Text at Playhead", systemImage: "textformat") { model.addText() }
                .instantTooltip("A 3 s text at the top middle, from the playhead")
                .accessibilityIdentifier("recorder.text.add")
            ShapeMakers(model: model)
            TitleMarkersButton(model: model)
            ClickCircleButtons(model: model)
            // Texts and shapes in one list in time order.
            let shapes = model.project.shapes ?? []
            let numbers = ShapeValues.numbers(of: shapes)
            let rows = (shapes.map { (start: $0.startUs, id: $0.id, shape: Optional($0), note: EditProject.TextNote?.none) }
                + list.map { (start: $0.startUs, id: $0.id, shape: EditProject.Shape?.none, note: Optional($0)) })
                .sorted { ($0.start, $0.id) < ($1.start, $1.id) }
            ForEach(rows, id: \.id) { row in
                if let shape = row.shape {
                    ShapeRow(model: model, shape: shape, number: numbers[shape.id])
                } else if let note = row.note {
                    textRow(note)
                }
            }
        }
    }

    @ViewBuilder
    private func textRow(_ note: EditProject.TextNote) -> some View {
        Group {
            let selected = model.selectedText == note.id
            HStack(spacing: 4) {
                Button {
                    model.selectedText = selected ? nil : note.id
                    if !selected, let at = TimelineMap.outputTime(ofSource: note.startUs, in: model.project) { model.seek(at) }
                } label: {
                    HStack(spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: note.text).font(.system(size: 12.5, weight: .medium)).lineLimit(1).truncationMode(.tail)
                            Text(verbatim: editRange(model.project, fromUs: note.startUs, toUs: note.endUs).edit)
                                .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                        }
                        Spacer(minLength: 4)
                        Image(systemName: selected ? "chevron.down" : "chevron.right").font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(RecorderPalette.dim)
                    }
                    .padding(.horizontal, 8).padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.genHoverRow())
                .accessibilityLabel("Text \(note.text), \(editRange(model.project, fromUs: note.startUs, toUs: note.endUs).edit)")
                IconButton(systemName: "trash", tooltip: "Delete this text", size: 12) { model.deleteText(note.id) }
            }
            if selected {
                TextValues(model: model, note: note)
                    .padding(10)
                    .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(Color.white.opacity(0.05)))
            }
        }
    }
}

struct ShapeMakers: View {
    let model: EditorModel

    var body: some View {
        HStack(spacing: 8) {
            WideButton(title: "Arrow", systemImage: "arrow.up.right") { model.addShape(.arrow) }
                .instantTooltip("A 3 s arrow from the playhead (A); drag its two dots on the preview to point it")
                .accessibilityIdentifier("recorder.shape.arrow")
            WideButton(title: "Box", systemImage: "rectangle") { model.addShape(.box) }
                .instantTooltip("A 3 s box from the playhead (B); drag its corners on the preview")
                .accessibilityIdentifier("recorder.shape.box")
            WideButton(title: "Circle", systemImage: "circle") { model.addShape(.circle) }
                .instantTooltip("A 3 s circle from the playhead (C); drag its corners on the preview")
                .accessibilityIdentifier("recorder.shape.circle")
        }
    }
}

/// Only for a recording with markers.
struct TitleMarkersButton: View {
    let model: EditorModel

    var body: some View {
        if !model.markers.isEmpty {
            WideButton(title: "Title Every Marker", systemImage: "list.number") { model.titleMarkers() }
                .instantTooltip("A step title that plays 2.5 s of the finished movie at each of the \(Plural.count(model.markers.count, "marker")) set while recording (\"1. \(model.markers[0].label)\"); ⌘Z takes them back")
                .accessibilityIdentifier("recorder.text.titleMarkers")
        }
    }
}

/// Only for a recording with clicks.
struct ClickCircleButtons: View {
    let model: EditorModel

    var body: some View {
        if let clicks = model.cursor?.clicks.count, clicks > 0 {
            WideButton(title: model.isMarkingClicks ? "Marking the Clicks…" : "Circle Every Click",
                       systemImage: "cursorarrow.click.2") { model.markClicks() }
                .disabled(model.isMarkingClicks)
                .instantTooltip("A 1.2 s circle at each of the \(Plural.count(clicks, "recorded click")) (a double click gets one); a click that has one already is left alone, and ⌘Z takes them all back")
                .accessibilityIdentifier("recorder.shape.markClicks")
            let circles = model.clickCircles.count
            if circles > 0 {
                GhostButton("Remove \(Plural.count(circles, "Click Circle"))", symbol: "trash",
                            tooltip: "Takes out the circles at the clicks in one step; your other shapes stay (⌘Z puts them back)",
                            identifier: "recorder.shape.removeClickCircles") { model.removeClickCircles() }
            }
        }
    }
}

/// The words, the place, the style and the length of one text.
struct TextValues: View {
    @Bindable var model: EditorModel
    @Environment(\.editorSkin) private var skin
    let note: EditProject.TextNote
    private static let places: [(name: String, x: Double, y: Double)] = [
        ("Top left", 0.2, 0.12), ("Top", 0.5, 0.12), ("Top right", 0.8, 0.12),
        ("Left", 0.2, 0.5), ("Middle", 0.5, 0.5), ("Right", 0.8, 0.5),
        ("Bottom left", 0.2, 0.88), ("Bottom", 0.5, 0.88), ("Bottom right", 0.8, 0.88),
    ]

    var body: some View {
        let id = note.id
        VStack(alignment: .leading, spacing: 8) {
            DraftTextField(title: "Text", stored: note.text, words: EditLimits.text, axis: .vertical,
                           refuse: { model.show($0, error: true) }) { words in
                if !words.trimmingCharacters(in: .whitespaces).isEmpty { model.updateText(id) { $0.text = words } }
            }
            .lineLimit(1...3)
            .textFieldStyle(.roundedBorder)
            .accessibilityIdentifier("recorder.text.words")
            SectionLabel(text: "Place")
            LazyVGrid(columns: Array(repeating: GridItem(.fixed(30), spacing: 6), count: 3), spacing: 6) {
                ForEach(Self.places, id: \.name) { place in
                    let here = abs(note.x - place.x) < 0.01 && abs(note.y - place.y) < 0.01
                    Button { model.updateText(id) { $0.x = place.x; $0.y = place.y } } label: {
                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                            .fill(here ? skin.colors.accent : skin.colors.well)
                            .frame(width: 30, height: 20)
                    }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip(place.name)
                    .accessibilityLabel("Place \(place.name)")
                }
            }
            GenSegmentedTabs("Style", items: [.init(EditProject.TextStyle.plate, "On a plate"), .init(.plain, "Plain")],
                             selection: Binding(get: { note.style }, set: { value in model.updateText(id) { $0.style = value } }),
                             minSegmentWidth: 90, identifier: "recorder.text.style", fillsWidth: true)
            InspectorSlider("Size", shows: sizeLabel(note.size, model, .canvasShort, atLeast: 8), value: note.size, in: 0.02...EditProject.textSizeMax(note.behind), step: 1.0 / 1000,
                            id: "recorder.text.size", spoken: "Text size") { value in model.updateText(id) { $0.size = value } }
            if model.project.matte != nil || note.behind != nil {
                SwitchRow("Behind the person", isOn: Binding(get: { note.behind == .person }, set: { on in
                    model.updateText(id) {
                        $0.behind = on ? .person : nil
                        $0.size = min($0.size, EditProject.textSizeMax($0.behind))
                    }
                }))
                .accessibilityIdentifier("recorder.text.behind")
            }
            // R4 6 animated texts
            TextAnimateControls(model: model, note: note)
            // The slider sets the length in the recording, as the ops take it; the row says how long it plays.
            SectionLabel(text: "Lasts", value: editLength(model.project, fromUs: note.startUs, toUs: note.endUs))
            let longest: Double = max(0.3, Double(model.project.source.durationUs - note.startUs) / 1_000_000)
            EditorSlider(value: Binding(get: { Double(note.endUs - note.startUs) / 1_000_000 }, set: { value in
                model.updateText(id) { $0.endUs = $0.startUs + Int64((value * 10).rounded() * 100_000) }
            }), in: 0.2...longest)
            .accessibilityLabel("Text length")
            WideButton(title: "Delete", systemImage: "trash", role: .destructive) { model.deleteText(id) }
        }
    }
}

/// One arrow, box or circle in the Text tab: select it (the playhead goes to it), its colour, line and length, delete.
struct ShapeRow: View {
    @Bindable var model: EditorModel
    let shape: EditProject.Shape
    /// Its number among the shapes of its kind, when there is more than one ("Box 2").
    var number: Int?

    var body: some View {
        let selected = model.selectedShape == shape.id
        let name = ShapeValues.name(shape, number: number)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                Button {
                    model.selectedShape = selected ? nil : shape.id
                    if !selected, let at = TimelineMap.outputTime(ofSource: shape.startUs, in: model.project) { model.seek(at) }
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: shape.kind == .arrow ? "arrow.up.right" : (shape.kind == .box ? "rectangle" : "circle"))
                            .foregroundStyle(swiftColor(shape.color))
                            .frame(width: 20)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: name).font(.system(size: 12.5, weight: .medium))
                            Text(verbatim: editRange(model.project, fromUs: shape.startUs, toUs: shape.endUs).edit)
                                .font(.system(size: 11.5).monospacedDigit()).foregroundStyle(RecorderPalette.dim)
                        }
                        Spacer(minLength: 4)
                    }
                    .padding(.horizontal, 8).padding(.vertical, 6)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.genHoverRow())
                .accessibilityLabel("\(name), \(editRange(model.project, fromUs: shape.startUs, toUs: shape.endUs).edit)")
                IconButton(systemName: "trash", tooltip: "Delete this \(shape.kind.rawValue)", size: 12) { model.deleteShape(shape.id) }
            }
            if selected { ShapeValues(model: model, shape: shape, name: name) }
        }
        .liveRow(selected: selected)
    }
}

/// The colour, the line and the time of one arrow, box or circle.
struct ShapeValues: View {
    @Bindable var model: EditorModel
    let shape: EditProject.Shape
    let name: String
    private static let colors = [("#FF3B30", "Red"), ("#FFCC00", "Yellow"), ("#34C759", "Green"), ("#0A84FF", "Blue"), ("#FFFFFF", "White")]

    /// "Box 2": a kind with more than one gets numbers in time order.
    static func name(_ shape: EditProject.Shape, number: Int?) -> String { shape.kind.rawValue.capitalized + (number.map { " \($0)" } ?? "") }

    static func numbers(of shapes: [EditProject.Shape]) -> [String: Int] {
        Dictionary(uniqueKeysWithValues: EditProject.ShapeKind.allCases.flatMap { kind in
            let same = shapes.filter { $0.kind == kind }.sorted { ($0.startUs, $0.id) < ($1.startUs, $1.id) }
            return same.count > 1 ? same.enumerated().map { ($1.id, $0 + 1) } : []
        })
    }

    var body: some View {
        HStack(spacing: 8) {
            ForEach(Self.colors, id: \.0) { hex, name in
                Button { model.updateShape(shape.id) { $0.color = hex } } label: {
                    Circle().fill(swiftColor(hex)).frame(width: 18, height: 18)
                        .overlay(Circle().strokeBorder(RecorderPalette.ink(shape.color == hex ? 0.95 : 0.2), lineWidth: shape.color == hex ? 2 : 1))
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip(name)
                .accessibilityLabel("Color \(name)")
                .accessibilityAddTraits(shape.color == hex ? .isSelected : [])
            }
        }
        InspectorSlider("Line", shows: sizeLabel(shape.width, model, .pictureShort), value: shape.width, in: 0.002...0.03, step: 1.0 / 2000,
                        spoken: "\(name) line width") { value in model.updateShape(shape.id) { $0.width = value } }
        SectionLabel(text: "Appears", value: nil)
        // The kit's segmented control, as every other choice in the inspector: the native one drew grey in a
        // window that is not key and looked unlike its neighbours.
        GenSegmentedTabs("How the \(name.lowercased()) appears",
                         items: [.init(EditProject.ShapeAppear.draw, "Draws On"), .init(EditProject.ShapeAppear.fade, "Fades In"),
                                 .init(EditProject.ShapeAppear.none, "At Once")],
                         selection: Binding(get: { shape.appear ?? .draw }, set: { value in
                             model.updateShape(shape.id) { $0.appear = value == .draw ? nil : value }
                         }),
                         identifier: "recorder.shape.appears", fillsWidth: true)
        // The row named the start but showed the whole range, and its button was cut to "Start at Playh…".
        SectionLabel(text: "Shows", value: model.plays(fromUs: shape.startUs, toUs: shape.endUs))
        GhostButton("Start at Playhead", symbol: "arrow.right.to.line", tooltip: "Move the start here and keep the length",
                    identifier: "recorder.shape.startHere") { model.moveShapeStart(shape.id) }
        let longest = max(0.6, min(15, Double(model.project.source.durationUs - shape.startUs) / 1_000_000))
        InspectorSlider("Lasts", shows: editLength(model.project, fromUs: shape.startUs, toUs: shape.endUs), value: min(longest, Double(shape.endUs - shape.startUs) / 1_000_000), in: 0.5...longest,
                        spoken: "\(name) length in seconds") { value in
            model.updateShape(shape.id) { $0.endUs = $0.startUs + Int64((value * 10).rounded() * 100_000) }
        }
    }
}
