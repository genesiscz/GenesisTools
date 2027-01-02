import GenesisKit
import GenesisKitEditing
import SwiftUI

/// What a person does with a transition of his own: save it, save over it, rename it, forget it. The words are the ones of
/// the styles of a text (LookGalleryKeys in the kit).
struct TransitionStyleKeys: View {
    let model: EditorModel
    let library: TransitionLibrary
    let scope: JoinScope
    let transition: EditProject.Transition?
    let shape: EditProject.TransitionShape?
    @State private var asks: Ask?
    @State private var name = ""

    private enum Ask: Equatable { case save, rename(TransitionLibrary.Row) }

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionStyleKeys")
        MenuButton(items: items) { Image(systemName: "ellipsis").font(.system(size: 13, weight: .bold)).foregroundStyle(RecorderPalette.text).frame(width: 24, height: 27) }
            .instantTooltip("Save, rename and forget transitions")
            .accessibilityLabel("More for transitions")
            .accessibilityIdentifier("recorder.transitions.more")
            .popover(isPresented: Binding(get: { asks != nil }, set: { if !$0 { asks = nil } }), arrowEdge: .bottom) { question.popoverFace() }
    }

    private var question: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(asks == .save ? "Save this transition as your style" : "Rename the style").font(.system(size: 13, weight: .semibold))
            HStack(spacing: 8) {
                TextField("Name", text: $name, prompt: Text("Name of the style")).textFieldStyle(.roundedBorder).labelsHidden().frame(width: 190).onSubmit(answer).typesAtOnce()
                Button(asks == .save ? "Save" : "Rename", action: answer).keyboardShortcut(.defaultAction).disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                    .genHoverEffect(cornerRadius: 6)
            }
        }
        .padding(14)
    }

    private func answer() {
        let title = name.trimmingCharacters(in: .whitespaces)
        guard !title.isEmpty, let asked = asks else { return }
        (asks, name) = (nil, "")
        switch asked {
        case .save: save(as: title, over: nil)
        case .rename(let row): Task { tell(await library.rename(row, as: title) != nil, "Renamed to \(title)") }
        }
    }

    private func save(as title: String, over: TransitionLibrary.Row?) { Task { await keep(as: title, over: over) } }

    /// The join is of the saved transition from now on, unless it got other numbers while the library saved it.
    func keep(as title: String, over: TransitionLibrary.Row?) async {
        guard let transition, let shape else { return }
        let before = plays
        let row = await library.save(shape, ms: transition.ms, as: title, over: over)
        if let row, plays == before { model.setTransition(row.choice(in: model.project), ms: transition.ms, for: scope) }
        tell(row != nil, "Saved \(title)")
    }

    /// What the joins of this scope play now.
    private var plays: [Played] {
        let joins = model.joins.filter { join in
            if case let .one(id) = scope { return join.id == id }
            return !join.isSplit
        }
        return joins.map { Played(join: $0.id, transition: $0.transition, shape: model.shape(of: $0)) }
    }

    private struct Played: Equatable {
        let join: String
        let transition: EditProject.Transition
        let shape: EditProject.TransitionShape?
    }

    private func tell(_ isDone: Bool, _ words: String) {
        if isDone { model.show(words, error: false) } else { model.show("The style is unchanged: \(library.problem ?? "the library did not answer")", error: true) }
    }

    private func items() -> [MenuButtonItem] {
        var items: [MenuButtonItem] = []
        let row = transition.flatMap { library.row(of: $0, shape) }
        let canSave = (shape?.ms ?? 0) > 0
        if canSave { items.append(.action("Save as My Style…") { (name, asks) = ("", .save) }) }
        if let row, row.isOwn {
            if canSave { items.append(.action("Save over \(row.title)", enabled: !row.has(shape) || transition?.ms != row.transition.ms) { save(as: row.title, over: row) }) }
            items += [.divider, .action("Rename \(row.title)…") { (name, asks) = (row.title, .rename(row)) },
                      .action("Forget \(row.title)") { Task { tell(await library.forget(row), "Forgot \(row.title). This edit keeps its copy.") } }]
        }
        if items.isEmpty { items.append(.action("Choose a transition first", enabled: false) {}) }
        return items
    }
}
