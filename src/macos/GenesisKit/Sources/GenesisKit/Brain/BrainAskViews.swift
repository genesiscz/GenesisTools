import GenesisKitBase
import SwiftUI

/// The field, the written answer and the passages.
public struct BrainAskView: View {
    @ObservedObject var model: BrainAskModel
    @FocusState private var fieldFocused: Bool

    public init(model: BrainAskModel) { self.model = model }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            field.padding(16)
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    results
                }
                .padding(.horizontal, 16).padding(.bottom, 16)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity, alignment: .leading)
                .scrollOverflowContent()
            }
            .scrollOverflowHints()
        }
        .onAppear { fieldFocused = true }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("brain.ask")
    }

    private var field: some View {
        HStack(spacing: 8) {
            TextField("A question, or the words to look for", text: $model.question)
                .textFieldStyle(.roundedBorder)
                .focused($fieldFocused)
                .onSubmit { Task { await model.ask() } }
                .onExitCommand { model.clear() }
                .accessibilityLabel("Question")
                .accessibilityIdentifier("brain.ask.field")
            KitButton("Ask", symbol: "magnifyingglass", kind: .primary,
                      tooltip: "Find the passages (Return). No model reads anything.",
                      identifier: "brain.ask.button") { Task { await model.ask() } }
                .disabled(!model.canAsk)
            KitButton("Write an answer", symbol: "sparkles", kind: .ghost,
                      tooltip: "A subscription model writes a short answer from the passages that a model may read (Command Return). It costs budget.",
                      identifier: "brain.answer.button") { Task { await model.writeAnswer() } }
                .keyboardShortcut(.return, modifiers: .command)
                .disabled(!model.canAsk)
        }
    }

    @ViewBuilder private var results: some View {
        if let failure = model.failure {
            FailureInline(.unexpected(failure, outcome: "Could not answer the question",
                                      action: model.answerFailed ? "Write an answer" : "Ask", area: "brain"),
                          form: .compact, identifier: "brain.ask.failure") { Task { await model.retry() } }
        }
        if model.writing { working("A model is writing the answer") }
        if let written = model.written { answer(written) }
        if model.asking { working("Reading your notes, work items, sessions and the rest") }
        if let answers = model.answers, !model.asking {
            if answers.passages.isEmpty {
                EmptyState(symbol: "magnifyingglass", text: "Nothing holds these words",
                           detail: "Try other words, or turn on more sources.")
                    .frame(maxWidth: .infinity)
            } else {
                if answers.weak {
                    Text("Nothing holds all of the words. These are the closest passages.")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                }
                ForEach(answers.passages) { passage in BrainPassageRow(passage: passage, sources: answers.sources) }
            }
            searched(answers.sources)
        } else if !model.asking && !model.writing && model.failure == nil {
            Text("It answers with the passages that hold your words, each with the place it comes from.")
                .font(.system(size: 12)).foregroundStyle(.secondary)
        }
    }

    private func working(_ words: String) -> some View {
        HStack(spacing: 6) {
            ProgressView().controlSize(.small)
            Text(verbatim: words).font(.system(size: 12)).foregroundStyle(.secondary)
        }
        .accessibilityIdentifier("brain.ask.working")
    }

    private func answer(_ written: BrainWritten) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Answer").kicker()
            Text(verbatim: written.text ?? written.note ?? "The model had no answer that the passages carry.")
                .font(.system(size: 13)).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("brain.answer.text")
            if written.text != nil && !written.enough {
                Text("The passages do not answer the question in full.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .accessibilityIdentifier("brain.answer.partial")
            }
            if let closed = written.closed {
                Text(verbatim: closed).font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("brain.answer.closed")
            }
            if let by = written.by {
                Text(verbatim: "Written by \(by). The numbers name the passages below.")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 8).fill(.white.opacity(0.05)))
    }

    private func searched(_ sources: [BrainSearched]) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            ForEach(sources) { source in
                Text(verbatim: "\(source.label): \(source.note.isEmpty ? Plural.count(source.found, "passage") : source.note)")
                    .font(.system(size: 11)).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("brain.ask.searched")
    }
}

/// One passage: its number, where it is from, the words, and the way to the place.
private struct BrainPassageRow: View {
    let passage: BrainPassage
    let sources: [BrainSearched]
    @Environment(\.openURL) private var openURL

    private var place: String {
        let label = sources.first { $0.id == passage.source }?.label ?? passage.source
        let when = passage.at.flatMap { UsageTime.date($0) }?.formatted(date: .abbreviated, time: .shortened)
        return [label, passage.by, passage.project, when].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(verbatim: "[\(passage.n)]").font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(.secondary)
                if let url = passage.url.flatMap(URL.init(string:)) {
                    Button { open(url) } label: {
                        Text(verbatim: passage.title).font(.system(size: 13, weight: .medium))
                            .multilineTextAlignment(.leading)
                    }
                    .buttonStyle(.genHoverPlain())
                    .instantTooltip("Open where it comes from")
                    .accessibilityIdentifier("brain.passage.\(passage.n).open")
                } else {
                    Text(verbatim: passage.title).font(.system(size: 13, weight: .medium)).textSelection(.enabled)
                }
                Spacer(minLength: 0)
                if let command = passage.command {
                    IconButton(systemName: "terminal", tooltip: "Copy the command that shows it") {
                        Clipboard.copy(command, what: "command")
                    }
                }
            }
            if !passage.text.isEmpty {
                Text(verbatim: passage.text).font(.system(size: 12)).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text(verbatim: passage.outside ? "\(place) · written by others" : place)
                .font(.system(size: 11)).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("brain.passage.\(passage.n)")
    }

    private func open(_ url: URL) {
        if url.isFileURL { PathOpener.cursor(url.path) } else { openURL(url) }
    }
}

/// The owner's notes and the sources with their switches; the host shows it beside the page.
public struct BrainSidebarView: View {
    @ObservedObject var model: BrainAskModel
    let filter: String

    public init(model: BrainAskModel, filter: String = "") { self.model = model; self.filter = filter }

    private func shown(_ name: String) -> Bool {
        filter.isEmpty || name.localizedCaseInsensitiveContains(filter)
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                notes
                sources
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .scrollOverflowContent()
        }
        .scrollOverflowHints()
        .task { await model.loadSidebar() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("brain.sidebar")
    }

    @ViewBuilder private var notes: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Your notes").kicker()
            if let failure = model.notesFailure {
                FailureInline(.unexpected(failure, outcome: "Could not read your notes", action: "Read the notes",
                                          area: "brain"),
                              form: .compact, identifier: "brain.notes.failure") { Task { await model.retryNotes() } }
            } else if let read = model.notes, read.off == true {
                Toggle("Your notes are off.",
                       isOn: Binding(get: { false }, set: { on in Task { await model.set("notes", on: on) } }))
                    .toggleStyle(.switch).controlSize(.mini)
                    .disabled(model.pendingSources.contains("notes"))
                    .accessibilityIdentifier("brain.notes.off")
            } else if let read = model.notes {
                ForEach(read.notes.filter { shown($0.name) }) { note in
                    Button { PathOpener.cursor(note.path) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "note.text").foregroundStyle(.secondary)
                            Text(verbatim: note.name).lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .frame(minHeight: 24)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.genHoverRow())
                    .instantTooltip("Open in the editor")
                    .accessibilityIdentifier("brain.note.\(note.name)")
                }
                if !read.empty.isEmpty {
                    WorkHint("Still empty: \(read.empty.joined(separator: ", ")).")
                }
                if !read.left.isEmpty {
                    WorkHint("Did not fit: \(read.left.joined(separator: ", ")).")
                }
                if read.folder == nil {
                    WorkHint("Four notes say what you want, what is yours, whom you work with and how you write.")
                    KitButton(model.makingNotes ? "Making the notes" : "Make the notes", symbol: "plus", size: .small,
                              tooltip: "Make a Brain folder with four notes in your vault",
                              identifier: "brain.notes.make") { Task { await model.makeNotes() } }
                        .disabled(model.makingNotes)
                }
            } else {
                ProgressView().controlSize(.small)
            }
        }
    }

    @ViewBuilder private var sources: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Sources").kicker()
            if let failure = model.sourcesFailure {
                FailureInline(.unexpected(failure, outcome: "Could not read or change the sources",
                                          action: "Change a source", area: "brain"),
                              form: .compact, identifier: "brain.sources.failure") { Task { await model.retrySources() } }
            }
            if let rows = model.sources {
                ForEach(rows.filter { shown($0.label) }) { row in sourceRow(row) }
            } else if model.sourcesFailure == nil {
                ProgressView().controlSize(.small)
            }
        }
    }

    func switchOn(_ row: BrainSourceRow) -> Binding<Bool> {
        Binding(get: { row.on }, set: { on in Task { await model.set(row.id, on: on) } })
    }

    func switchModels(_ row: BrainSourceRow) -> Binding<Bool> {
        Binding(get: { row.models }, set: { models in Task { await model.set(row.id, models: models) } })
    }

    private func sourceRow(_ row: BrainSourceRow) -> some View {
        let pending = model.pendingSources.contains(row.id)
        return VStack(alignment: .leading, spacing: 3) {
            Toggle(row.label, isOn: switchOn(row))
                .toggleStyle(.switch).controlSize(.mini).disabled(pending)
                .accessibilityIdentifier("brain.source.\(row.id).on")
            if row.on {
                Toggle("A model may read it", isOn: switchModels(row))
                    .toggleStyle(.checkbox).controlSize(.small).font(.system(size: 11)).disabled(pending)
                    .accessibilityIdentifier("brain.source.\(row.id).models")
            }
            WorkHint("It reads \(row.reads).")
        }
    }
}
