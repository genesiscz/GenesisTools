import SwiftUI

/// The file that comes out. Its key stands in the head of the window.
struct ExportPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.exportPage")
        ToolPage(.export, says: Self.says(model)) { ExportPresets(model: model) } chosen: {
            if !model.issues.isEmpty || model.checkFailure != nil { ToolSection { ExportIssues(model: model) } }
            ToolSection { ExportFormatValues(model: model) }
            ToolSection { ExportPartValues(model: model) }
            ToolSection { ExportRun(model: model) }
        }
        .modifier(ExportCheck(model: model))
    }

    static func says(_ model: EditorModel) -> String {
        let size = model.plannedExport.canvas
        return "\((model.project.export.format ?? .mp4).title), \(Int(size.width)) × \(Int(size.height))"
    }


    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.export, key: RecorderTools.key(.export), says: { _ in says(model) }) { AnyView(ExportPage(model: model, context: $0)) }
    }
}
