import Foundation
import GenesisKitBase

/// The state of the Ask page. The host keeps one, so a question and its passages survive a change of the page.
@MainActor
public final class BrainAskModel: ObservableObject {
    @Published public var question = ""
    @Published public private(set) var answers: BrainAnswers?
    @Published public private(set) var written: BrainWritten?
    @Published public private(set) var asking = false
    @Published public private(set) var writing = false
    /// Why the last question or answer gave nothing.
    @Published public private(set) var failure: String?
    @Published public private(set) var sources: [BrainSourceRow]?
    @Published public private(set) var sourcesFailure: String?
    @Published public private(set) var pendingSources: Set<String> = []
    @Published public private(set) var notes: BrainNotes?
    @Published public private(set) var notesFailure: String?
    @Published public private(set) var makingNotes = false

    private let source: BrainSource
    /// Only the newest question publishes.
    private var generation = 0

    public init(source: BrainSource? = nil) {
        self.source = source ?? LiveBrainSource()
    }

    private var trimmed: String { question.trimmingCharacters(in: .whitespacesAndNewlines) }
    public var canAsk: Bool { !trimmed.isEmpty && !asking && !writing }

    public func ask() async {
        guard canAsk else { return }
        let words = trimmed
        generation += 1
        let mine = generation
        asking = true
        failure = nil
        written = nil
        do {
            let found = try await source.ask(words)
            guard mine == generation else { return }
            answers = found
        } catch {
            guard mine == generation else { return }
            answers = nil
            failure = error.localizedDescription
        }
        asking = false
    }

    /// A model writes a short answer from the passages that a model may read. Only on a click.
    public func writeAnswer() async {
        guard canAsk else { return }
        let words = trimmed
        generation += 1
        let mine = generation
        writing = true
        failure = nil
        written = nil
        do {
            let both = try await source.answer(words)
            guard mine == generation else { return }
            answers = both.found
            written = both.written
        } catch {
            guard mine == generation else { return }
            // The passages of the same question stay; the ones of an older question go.
            if answers?.question != words { answers = nil }
            failure = error.localizedDescription
        }
        writing = false
    }

    /// The field's Esc: the question and what it found go.
    public func clear() {
        generation += 1
        question = ""
        answers = nil
        written = nil
        failure = nil
        asking = false
        writing = false
    }

    public func loadSidebar() async {
        await loadSources()
        await loadNotes()
    }

    public func loadSources() async {
        do {
            sources = try await source.sources()
            sourcesFailure = nil
        } catch {
            sourcesFailure = error.localizedDescription
        }
    }

    public func loadNotes() async {
        do {
            notes = try await source.notes()
            notesFailure = nil
        } catch {
            notes = nil
            notesFailure = error.localizedDescription
        }
    }

    public func set(_ id: String, on: Bool? = nil, models: Bool? = nil) async {
        guard !pendingSources.contains(id) else { return }
        pendingSources.insert(id)
        defer { pendingSources.remove(id) }
        do {
            let row = try await source.use(id, on: on, models: models)
            sources = sources?.map { $0.id == row.id ? row : $0 }
            sourcesFailure = nil
            if id == "notes" { await loadNotes() }
        } catch {
            sourcesFailure = error.localizedDescription
        }
    }

    public func makeNotes() async {
        guard !makingNotes else { return }
        makingNotes = true
        defer { makingNotes = false }
        do {
            try await source.start()
        } catch {
            notesFailure = error.localizedDescription
            return
        }
        await loadSidebar()
    }
}
