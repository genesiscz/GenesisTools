import SwiftUI

/// Words that were on the screen while it recorded.
struct FindPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.findPage")
        ToolPage(.find) { ScreenFindBox(model: model) } chosen: {
            if model.screenTextKnown != false { ToolSection { ScreenFindResults(model: model) } }
        }
    }


    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.find, key: RecorderTools.key(.find), isShown: { _ in model.screenTextKnown == true }, says: { _ in "A word that was on the screen" }) {
            AnyView(FindPage(model: model, context: $0))
        }
    }
}
