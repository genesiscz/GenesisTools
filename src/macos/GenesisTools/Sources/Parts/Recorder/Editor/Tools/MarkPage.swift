import SwiftUI

/// Arrows, boxes and circles that point at something.
struct MarkPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.markPage")
        let shapes = model.project.shapes ?? [], numbers = ShapeValues.numbers(of: shapes), shape = context.chosen("shape").flatMap { id in shapes.first { $0.id == id } }
        ToolPage(.mark, says: shape.map { ShapeValues.name($0, number: numbers[$0.id]) }) {
            VStack(alignment: .leading, spacing: 9) {
                ShapeMakers(model: model)
                ClickCircleButtons(model: model)
            }
        } chosen: {
            if let shape {
                MarkLook(model: model, shape: shape, name: ShapeValues.name(shape, number: numbers[shape.id]))
                MarkTimes(model: model, shape: shape)
                ToolSection {
                    HStack(spacing: 8) {
                        Button { model.duplicateSelection() } label: { Label("Again after it", systemImage: "plus.square.on.square") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("A copy right after it (⌘D)")
                            .accessibilityIdentifier("recorder.shape.duplicate")
                        Button(role: .destructive) { model.deleteShape(shape.id) } label: { Label("Take it out", systemImage: "trash") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).instantTooltip("The mark goes away (⌫)")
                            .accessibilityIdentifier("recorder.shape.delete")
                    }
                    .padding(.bottom, 4)
                    ElementCopyLook(model: model, ref: ItemRef(kind: "shape", id: shape.id), word: "mark")
                }
            } else if shapes.isEmpty {
                ToolSection { InspectorNote("An arrow, a box or a circle stands on the picture for a time and moves with a zoom.") }
            }
        }
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.mark, owns: ["shape"], key: RecorderTools.key(.mark), says: { _ in
            let shapes = model.project.shapes ?? []
            let kinds = EditProject.ShapeKind.allCases.compactMap { kind in shapes.contains { $0.kind == kind } ? Plural.count(shapes.count { $0.kind == kind }, kind.rawValue) : nil }
            return kinds.isEmpty ? "No arrows, no boxes" : kinds.joined(separator: ", ")
        }, list: { context in
            let shapes = (model.project.shapes ?? []).sorted { ($0.startUs, $0.id) < ($1.startUs, $1.id) }, numbers = ShapeValues.numbers(of: shapes)
            return AnyView(ToolItems(.mark, title: EditorModel.all(shapes.count, "mark"), items: shapes.map { shape in
                model.item(.shape(shape.id), ShapeValues.name(shape, number: numbers[shape.id]), fromUs: shape.startUs, toUs: shape.endUs) { model.deleteShape(shape.id) }
            }, context: context))
        }) { AnyView(MarkPage(model: model, context: $0)) }
    }
}

/// The colour, the line, and how it comes.
private struct MarkLook: View {
    let model: EditorModel
    let shape: EditProject.Shape
    let name: String

    var body: some View {
        let _ = RenderProbe.hit("recorder.markLook")
        let id = shape.id
        ToolSection {
            ToolLine("Colour") {
                InspectorColors(value: shape.color, colors: ShapeValues.colors.map { .init($0.0, $0.1) }) { hex in model.updateShape(id) { $0.color = hex } }
            }
            InspectorSlider("Line", words: NumberWords.share, value: shape.width, in: 0.002...0.03, step: 1.0 / 2000, aside: sizePixels(shape.width, model, .pictureShort),
                            id: "recorder.shape.line", spoken: "\(name) line width") { value in model.updateShape(id) { $0.width = value } }
            ToolLine("Appears") {
                GenSegmentedTabs("How the \(name.lowercased()) appears", items: ShapeValues.ways, selection: Binding(get: { shape.appear ?? .draw }, set: { way in
                    model.updateShape(id) { $0.appear = way == .draw ? nil : way }
                }), minSegmentWidth: 50, identifier: "recorder.shape.appears")
            }
        }
    }
}

private struct MarkTimes: View {
    let model: EditorModel
    let shape: EditProject.Shape

    var body: some View {
        let _ = RenderProbe.hit("recorder.markTimes")
        let times = PlayedTimes(model.project, startUs: shape.startUs, endUs: shape.endUs)
        ToolSection("When", value: model.plays(fromUs: shape.startUs, toUs: shape.endUs)) {
            ToolNumbers([
                InspectorRow("recorder.shape.from", "From", .number(.init(times.from, in: 0...max(0.01, times.whole - 0.1), step: 0.05, words: NumberWords.seconds) { value in
                    model.updateShape(shape.id) { ($0.startUs, $0.endUs) = times.moved(toUs: PlayedTimes.us(value)) }
                }), help: "The second of the movie where it starts"),
                InspectorRow("recorder.shape.lasts", "Lasts", .number(.init(times.lasts, in: 0.1...max(0.2, times.whole - times.from), step: 0.05, words: NumberWords.seconds) { value in
                    model.updateShape(shape.id) { $0.endUs = times.end(afterUs: PlayedTimes.us(value)) }
                }), help: "How long it is seen"),
            ], columns: 2)
            PageKey("Start at the playhead", symbol: "arrow.right.to.line", tooltip: "Move the start here and keep the length", fullWidth: true,
                    identifier: "recorder.shape.startHere") { model.moveShapeStart(shape.id) }
        }
    }
}
