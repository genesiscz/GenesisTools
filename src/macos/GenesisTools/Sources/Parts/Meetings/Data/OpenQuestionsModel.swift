import Foundation
import GenesisToolsHost
import Observation

/// The open speaker questions of all meetings, or of one project: the sidebar's number and the list read this model. The
/// service orders them (`questions.queue`), and nothing here counts or sorts again. An event only marks an answer as old;
/// it is read again when something on screen shows it.
@Observable
@MainActor
final class OpenQuestionsModel {
    /// A project, or nil for all meetings.
    typealias Scope = String?

    /// The most questions one read brings. A list that is longer says so at its end.
    static let pageSize = 500

    @ObservationIgnored private weak var window: MeetingsWindowModel?
    private var reads: [Scope: Loadable<OpenQuestions>] = [:]
    /// The row the keyboard is on in each list, or the one that was opened last.
    private(set) var selected: [Scope: String] = [:]
    /// Rises when a key opened the list (⌘4), so the list takes the arrows.
    private(set) var focusRequest = 0
    @ObservationIgnored private(set) var focusTaken = 0
    /// The first row on screen in each list. The list holds this row while rows above it come and go, and opens again there.
    private(set) var topRow: [Scope: String] = [:]
    /// A first row that moved further than this in the order does not take the reader with it.
    static let holdsWithin = 10
    /// Where the selected row stood when it left the list (it got its answer): the arrows go on from there.
    @ObservationIgnored private var leftAt: [Scope: Int] = [:]
    /// The answers that a change made old.
    @ObservationIgnored private var stale: Set<Scope> = []
    @ObservationIgnored private var reading: [Scope: Task<Void, Never>] = [:]
    @ObservationIgnored private var refresh: Task<Void, Never>?
    /// How long a change waits for the next one: short while the list is on screen, longer for the number alone, because
    /// a read goes through every meeting.
    @ObservationIgnored var listDelay: Duration = .milliseconds(500)
    @ObservationIgnored var countDelay: Duration = .seconds(5)

    init(window: MeetingsWindowModel) {
        self.window = window
    }

    func state(_ scope: Scope) -> Loadable<OpenQuestions> { reads[scope] ?? .idle }

    /// How many questions wait; nil before the first answer.
    func count(_ scope: Scope) -> Int? { state(scope).value?.total.questions }

    // MARK: Reading

    /// What the window shows now: the list that is open, and the numbers beside the entries.
    private var wanted: [Scope] {
        guard let window else { return [] }
        let numbers = MeetingsPreferences.Panes.openQuestions.value(window.defaults)
        switch window.place {
        case .questions(let project): return project != nil && numbers ? [project, nil] : [project]
        case .project(let project), .projectVoices(let project): return numbers ? [nil, project] : []
        case .needs, .all, .contacts: return numbers ? [nil] : []
        }
    }

    /// Reads what is on screen and has no current answer.
    func ensure() {
        guard let window, window.windowVisible else { return }
        for scope in wanted where reading[scope] == nil {
            switch state(scope) {
            case .idle: read(scope)
            case .loading, .loaded, .failed: if stale.contains(scope) { read(scope) }
            }
        }
    }

    /// Everything on screen again: the window opened, Reload, or the events were lost for a while.
    func load() {
        stale.formUnion(reads.keys)
        ensure()
    }

    /// Try again.
    func retry(_ scope: Scope) {
        guard reading[scope] == nil else { return }
        reads[scope] = .loading(previous: state(scope).value)
        read(scope)
    }

    private func read(_ scope: Scope) {
        stale.remove(scope)
        if case .idle = state(scope) { reads[scope] = .loading(previous: nil) }
        let service = window?.service
        reading[scope] = Task { [weak self] in
            let next: Loadable<OpenQuestions>
            do {
                next = .loaded(try await Self.ask(scope, service: service))
            } catch {
                next = .failed(Self.failure(error), previous: self?.state(scope).value)
            }
            guard let self else { return }
            reading[scope] = nil
            show(next, in: scope)
            // A change that came during the read is not in its answer.
            if stale.contains(scope) { scheduleRefresh() }
        }
    }

    /// The window speaks to the service alone, so without one there is no list.
    private static func ask(_ scope: Scope, service: MeetingsService?) async throws -> OpenQuestions {
        guard let service else { throw MeetingsService.Unavailable(reason: "no Meetings service in this build") }
        guard await service.answers(MeetingsAPI.QuestionsQueue.name) else {
            throw MeetingsCLI.Failure(sentence: "the Meetings service that runs is older than this window. Quit Meetings, wait ten minutes and open it again.",
                                      detail: "The service does not answer \(MeetingsAPI.QuestionsQueue.name).")
        }
        do {
            return try await service.call(MeetingsAPI.QuestionsQueue.self, .init(project: scope, limit: pageSize))
        } catch let failure as MeetingsCLI.Failure where failure.code == "no-project-meetings" {
            return .none
        }
    }

    private static func failure(_ error: Error) -> MeetingsCLI.Failure {
        guard let lost = error as? MeetingsService.Unavailable else { return asFailure(error) }
        return .init(sentence: "the Meetings service does not run.", detail: lost.reason)
    }

    /// An answer lands. An equal one redraws nothing.
    func show(_ next: Loadable<OpenQuestions>, in scope: Scope) {
        guard state(scope) != next else { return }
        let before = state(scope).value?.questions.map(\.key) ?? []
        let now = next.value?.questions.map(\.key) ?? []
        if let top = topRow[scope] { topRow[scope] = Self.top(top, before: before, now: now) }
        reads[scope] = next
        guard let key = selected[scope], !now.contains(key) else { return }
        leftAt[scope] = before.firstIndex(of: key) ?? 0
        selected[scope] = nil
    }

    /// The first row on screen after a new answer. At the start the list stays at its start, so a wider question that
    /// comes in is seen. Further down the same row stays, or the row that took its place when it left or moved far.
    static func top(_ key: String, before: [String], now: [String]) -> String? {
        guard let old = before.firstIndex(of: key), old > 0 else { return now.first }
        if let new = now.firstIndex(of: key), abs(new - old) <= holdsWithin { return key }
        return now.isEmpty ? nil : now[min(old, now.count - 1)]
    }

    // MARK: Changes

    func receive(_ signal: MeetingsServiceSignal) {
        switch signal {
        case .resumed: load()
        case .event(let event): if Self.changesQuestions(event) { changed() }
        case .lost: break
        }
    }

    /// An answer or any other decision, an undo, or a run of the engine that wrote a meeting.
    static func changesQuestions(_ event: MeetingsEvent) -> Bool {
        switch event {
        case .meetingChanged(let changed): changed.parts.contains("show")
        case .decisionApplied, .decisionReverted: true
        case .commentSent, .commentChanged, .peopleChanged, .voiceJob, .engineJob, .wordTimingsChanged: false
        }
    }

    /// A meeting changed. One reading answers every change that comes before it starts.
    func changed() {
        stale.formUnion(reads.keys)
        scheduleRefresh()
    }

    private func scheduleRefresh() {
        guard refresh == nil, let window else { return }
        let listShows = if case .questions = window.place { true } else { false }
        refresh = Task { [weak self, delay = listShows ? listDelay : countDelay] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            refresh = nil
            ensure()
        }
    }

    // MARK: The list

    func select(_ key: String?, in scope: Scope) {
        if selected[scope] != key { selected[scope] = key }
        leftAt[scope] = nil
    }

    /// Up and Down: the key of the next row, or nil at the end of the list.
    func step(_ offset: Int, in scope: Scope) -> String? {
        let keys = state(scope).value?.questions.map(\.key) ?? []
        let target: Int
        if let at = selected[scope].flatMap(keys.firstIndex(of:)) {
            target = at + offset
        } else if let left = leftAt[scope] {
            // The row that moved up into the place of the answered one is the next one down.
            target = min(offset > 0 ? left : left - 1, keys.count - 1)
        } else {
            target = offset > 0 ? 0 : keys.count - 1
        }
        guard keys.indices.contains(target) else { return nil }
        select(keys[target], in: scope)
        return keys[target]
    }

    /// The reader scrolled.
    func scrolled(to key: String?, in scope: Scope) {
        if let key, topRow[scope] != key { topRow[scope] = key }
    }

    func askForFocus() { focusRequest += 1 }

    /// True once per request.
    func takesFocus() -> Bool {
        defer { focusTaken = focusRequest }
        return focusTaken != focusRequest
    }
}

extension MeetingsWindowModel {
    /// Shows the open questions. From a key the list takes the arrows.
    func showQuestions(project: String? = nil, takesKeyboard: Bool = false) {
        if takesKeyboard { questions.askForFocus() }
        go(.questions(project))
    }

    /// Opens the meeting that asks, at its question, beside the list. From a key the question takes the keyboard, so its
    /// number keys answer.
    func openQuestion(_ question: OpenQuestion, in scope: OpenQuestionsModel.Scope, takesKeyboard: Bool = false) {
        questions.select(question.key, in: scope)
        revealRow(question.question, in: question.meeting)
        if takesKeyboard { detail?.rowTakesKeyboard = true }
    }
}
