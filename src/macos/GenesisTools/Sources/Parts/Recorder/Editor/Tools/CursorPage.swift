import SwiftUI

/// The cursor that the editor draws, and its clicks.
struct CursorPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.cursorPage")
        ToolPage(.cursor, says: Self.says(model)) { EmptyView() } chosen: {
            ToolSection("Clicks") { ClicksSection(model: model) }
            ToolSection("The cursor") { CursorSection(model: model) }
        }
    }

    static func says(_ model: EditorModel) -> String? {
        guard let track = model.cursor else { return nil }
        return Plural.count(track.clicks.count, "click") + (model.project.clicks?.highlight == true ? " with rings" : "")
    }


    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.cursor, key: RecorderTools.key(.cursor), isShown: { _ in model.cursor != nil }, says: { _ in says(model) }) { AnyView(CursorPage(model: model, context: $0)) }
    }
}
