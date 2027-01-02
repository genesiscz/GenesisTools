import SwiftUI

/// Words that were on the screen while it recorded.
struct FindPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    var body: some View {
        let _ = RenderProbe.hit("recorder.findPage")
        ToolPage(.find) { ScreenFindBox(model: model) } chosen: {
            if model.screenTextKnown != false, !model.hasScreenAnswer { ToolSection { ScreenFindResults(model: model) } }
        }
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.find, key: RecorderTools.key(.find), isShown: { _ in model.screenTextKnown == true }, says: { _ in "A word that was on the screen" },
                   list: { _ in AnyView(FoundMoments(model: model)) }) {
            AnyView(FindPage(model: model, context: $0))
        }
    }
}

/// What the search found, or how far it is.
private struct FoundMoments: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.foundMoments")
        if model.screenTextKnown != false, model.hasScreenAnswer { ToolSection { ScreenFindResults(model: model) } }
    }
}
