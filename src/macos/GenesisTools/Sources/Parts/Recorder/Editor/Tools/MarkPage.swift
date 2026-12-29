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
                ToolSection { 
                    ShapeValues(model: model, shape: shape, name: ShapeValues.name(shape, number: numbers[shape.id]))
                    ElementCopyLook(model: model, ref: ItemRef(kind: "shape", id: shape.id), word: "mark")
                    WideButton(title: "Delete", systemImage: "trash", role: .destructive) { model.deleteShape(shape.id) }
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
            return AnyView(ToolItems(.mark, title: "All \(Plural.count(shapes.count, "mark"))", items: shapes.map { shape in
                model.item(.shape(shape.id), ShapeValues.name(shape, number: numbers[shape.id]), fromUs: shape.startUs, toUs: shape.endUs) { model.deleteShape(shape.id) }
            }, context: context))
        }) { AnyView(MarkPage(model: model, context: $0)) }
    }
}
