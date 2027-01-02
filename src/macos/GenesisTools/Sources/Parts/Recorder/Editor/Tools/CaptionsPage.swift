import GenesisKitEditing
import SwiftUI

/// The words on the picture: captions, pressed shortcuts, and the bar with the chapters.
struct CaptionsPage: View {
    @Bindable var model: EditorModel
    @State private var shelf: RecorderStyleShelf

    init(_ model: EditorModel) {
        self.model = model
        _shelf = State(initialValue: RecorderStyleShelf(model, .caption))
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionsPage")
        if model.hasTranscript {
            LookPage(shelf) { CaptionsSwitch(model: model, title: "").fixedSize() } more: { besides }.task { await shelf.load() }
        } else {
            ToolPage(.captions, says: Self.says(model)) { TranscribeRow(model: model) } chosen: { besides }
        }
    }

    @ViewBuilder private var besides: some View {
        ToolSection { ShortcutsSection(model: model) }
        ToolSection { ProgressBarSection(model: model) }
    }

    static func says(_ model: EditorModel) -> String {
        guard model.hasTranscript else { return "No transcript yet" }
        return model.project.captions?.show != true ? "Off" : model.project.captionsLook.flatMap { model.project.looks?[$0]?.title } ?? "Whole lines"
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.captions, key: RecorderTools.key(.captions), says: { _ in
            [says(model), model.project.keys?.show == true ? "shortcuts" : nil, model.project.progress?.show == true ? "a bar" : nil].compactMap { $0 }.joined(separator: ", ")
        }, list: { _ in AnyView(CaptionList(model: model)) }) { _ in AnyView(CaptionsPage(model)) }
    }
}

/// The lines that the captions show: one can be corrected or hidden right where its look is chosen.
private struct CaptionList: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.captionList")
        if model.hasTranscript, model.project.captions?.show == true {
            ToolSection("The lines") { CaptionLineRows(model: model) } trailing: { Text(verbatim: CaptionLineRows.count(model)) }
        }
    }
}
