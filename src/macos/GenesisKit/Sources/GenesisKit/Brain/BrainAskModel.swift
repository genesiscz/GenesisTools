import Foundation
import GenesisKitBase

/// The state of the Ask page. The host keeps one, so a question and its passages survive a change of the page.
@MainActor
public final class BrainAskModel: ObservableObject {
    @Published public var question = "" {
        didSet { dropTheRequestOfAnOlderQuestion() }
    }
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
    /// The words of the newest request.
    private var sent = ""
    /// The last question failed while a model wrote its answer.
    public private(set) var answerFailed = false
    /// The switch the tool did not change, for its "Try again".
    private var failedChange: (id: String, on: Bool?, models: Bool?)?
    private var makingFailed = false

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
        sent = words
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
            answerFailed = false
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
        sent = words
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
            answerFailed = true
            failure = error.localizedDescription
        }
        writing = false
    }

    /// "Try again": the search, or the answer, whichever failed.
    public func retry() async {
        if answerFailed { await writeAnswer() } else { await ask() }
    }

    private func dropTheRequestOfAnOlderQuestion() {
        guard asking || writing, trimmed != sent else { return }
        generation += 1
        asking = false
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
            failedChange = nil
            sourcesFailure = nil
        } catch {
            failedChange = nil
            sourcesFailure = error.localizedDescription
        }
    }

    public func retrySources() async {
        if let change = failedChange {
            await set(change.id, on: change.on, models: change.models)
        } else {
            await loadSources()
        }
    }

    public func retryNotes() async {
        if makingFailed { await makeNotes() } else { await loadNotes() }
    }

    public func loadNotes() async {
        makingFailed = false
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
            failedChange = nil
            sourcesFailure = nil
            if id == "notes" { await loadNotes() }
        } catch {
            failedChange = (id, on, models)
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
            makingFailed = true
            notesFailure = error.localizedDescription
            return
        }
        await loadSidebar()
    }
}
