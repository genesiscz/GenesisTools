import GenesisKitEditing
import SwiftUI

/// Texts over the picture, and the notes among them: the styles of the library, and every value of the chosen one.
struct TextPage: View {
    @Bindable var model: EditorModel
    @State private var shelf: RecorderStyleShelf

    init(_ model: EditorModel, _ use: LookUse) {
        self.model = model
        _shelf = State(initialValue: RecorderStyleShelf(model, use))
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.textPage")
        LookPage(shelf) {
            EmptyView()
        } more: {
            if shelf.use == .text, !model.markers.isEmpty { ToolSection { TitleMarkersButton(model: model) } }
        }
        .task { await shelf.load() }
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.text, owns: ["text"], key: RecorderTools.key(.text), says: { _ in says(texts(model, areNotes: false), "text") }, list: { list(model, $0, .text) }) { _ in AnyView(TextPage(model, .text)) }
    }

    @MainActor fileprivate static func texts(_ model: EditorModel, areNotes: Bool) -> [EditProject.TextNote] {
        (model.project.texts ?? []).filter { model.isNote($0.id) == areNotes }.sorted { ($0.startUs, $0.id) < ($1.startUs, $1.id) }
    }

    fileprivate static func says(_ texts: [EditProject.TextNote], _ noun: String) -> String {
        texts.count > 1 ? Plural.count(texts.count, noun) : texts.first.map { $0.text.replacingOccurrences(of: "\n", with: ", ") } ?? "No \(noun) yet"
    }

    @MainActor fileprivate static func list(_ model: EditorModel, _ context: ToolContext, _ tool: EditorToolID) -> AnyView {
        let texts = texts(model, areNotes: tool == .notes)
        return AnyView(ToolItems(tool, title: "All \(Plural.count(texts.count, tool == .notes ? "note" : "text"))", items: texts.map { note in
            model.item(.text(note.id), note.text.replacingOccurrences(of: "\n", with: ", "), fromUs: note.startUs, toUs: note.endUs) { model.deleteText(note.id) }
        }, context: context))
    }
}

/// Who is in the picture, and a smaller line under it.
@MainActor
enum NotesPage {
    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.notes, owns: ["note"], key: RecorderTools.key(.notes), says: { _ in TextPage.says(TextPage.texts(model, areNotes: true), "note") },
                   list: { TextPage.list(model, $0, .notes) }) { _ in AnyView(TextPage(model, .note)) }
    }
}
