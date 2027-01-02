// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/EngineTurn.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

/// The numbers of one chat while a question is answered. Every turn of the question takes its numbers here, so a number
/// means one thing in all of them.
final class ChatNumbers: @unchecked Sendable {
    private let lock = NSLock()
    private var book: SourceBook

    init(_ book: SourceBook) { self.book = book }

    var highest: Int { lock.withLock { book.highest } }

    func give(_ refs: [SourceRef]) -> [Int] { lock.withLock { refs.map { book.number(of: $0) } } }

    func ahead(_ refs: [SourceRef]) -> [NumberAhead] {
        lock.withLock {
            var ahead = book
            return refs.map { ref in
                let isGiven = ahead.numbers[ref] != nil
                return NumberAhead(number: ahead.number(of: ref), isGiven: isGiven)
            }
        }
    }

    func source(numbered number: Int) -> SourceRef? { lock.withLock { book.source(numbered: number) } }
}

/// The turn as the engine holds it. A plug-in knows it as `ChatTurn`.
final class EngineTurn: ChatTurn, @unchecked Sendable {
    /// What is different between the turn of the answers by code and the one of a model.
    struct Kind {
        var receiver = Receiver.thisMac
        var searches = true
        var writes = false
        var isSmall = false
        var isPrivate = false
        var budget = ChatBudget.of(contextTokens: 8_192)
        /// The engine marks the answer for these by itself, after a card.
        var askable = Askable()
    }

    let id = UUID()
    let asking: ChatEngine.Asking
    let board: Board
    private let kind: Kind
    private let book: ChatNumbers
    private let clock: @Sendable () -> Date
    let calendar: Calendar
    private let open: @Sendable () async throws -> Released<EarlierChat>

    private let lock = NSLock()
    private var held: [Int: SourceItem] = [:]
    private var counted: [SourceItem] = []
    private var calls = 0, spent = 0
    private var opening: Task<Released<EarlierChat>, any Error>?

    init(_ asking: ChatEngine.Asking, _ kind: Kind, board: Board, book: ChatNumbers, now: @escaping @Sendable () -> Date,
         calendar: Calendar, open: @escaping @Sendable () async throws -> Released<EarlierChat>) {
        self.asking = asking
        self.kind = kind
        self.board = board
        self.book = book
        self.open = open
        clock = now
        self.calendar = calendar
    }

    var chat: ChatID { asking.chat }
    var question: String { asking.question }
    var hasSkill: Bool { asking.skill != nil }
    var receiver: Receiver { kind.receiver }
    var searches: Bool { kind.searches }
    var writes: Bool { kind.writes }
    var isSmall: Bool { kind.isSmall }
    var isPrivate: Bool { kind.isPrivate }
    var budget: ChatBudget { kind.budget }
    var now: Date { clock() }

    /// The sources of this turn by number, each with the text that was read of it last.
    var items: [Int: SourceItem] { lock.withLock { held } }

    /// Sums and spans that code counted. The check of the sentences knows them, and they are no sources.
    var totals: [SourceItem] { lock.withLock { counted } }

    func add(totals: [SourceItem]) { lock.withLock { counted += totals } }
    func set(totals: [SourceItem]) { lock.withLock { counted = totals } }

    /// The numbers of what stands behind a note or an earlier answer. They are no sources that the answer shows.
    func numbers(behind refs: [SourceRef]) -> [Int] { book.give(refs) }

    /// Counts a call of the model. Nil: it may run. Else the words for the model.
    func refusesCall() throws -> String? {
        try lock.withLock {
            calls += 1
            if calls > budget.calls * 2 + 4 { throw ChatLookupLimit() }
            if calls > budget.calls { return "No more lookups in this turn. Answer with what you have." }
            return spent >= budget.characters ? "No more room in this turn. Answer with what you have." : nil
        }
    }

    func spend(_ characters: Int) { lock.withLock { spent += characters } }

    /// Opened once: each part of a turn hears the same.
    func earlier() async throws -> Released<EarlierChat> {
        let task = lock.withLock {
            if let opening { return opening }
            let task = Task { [open] in try await open() }
            opening = task
            return task
        }
        return try await task.value
    }

    @discardableResult
    func numbers(of items: [SourceItem]) -> [Int] {
        let numbers = book.give(items.map(\.ref))
        lock.withLock { for (number, item) in zip(numbers, items) { held[number] = item } }
        if items.contains(where: { $0.staysHere && !kind.askable.allows($0) }) { board.stayHere() }
        return numbers
    }

    /// What a reader left without a number: without one an erase of it would not take the answer. A source of the
    /// earlier chat that the answer stores anyway is left as it is.
    func numberRest(_ items: [SourceItem], storedAnyway: Set<SourceRef>) {
        let known = storedAnyway.union(self.items.values.map(\.ref))
        let rest = items.filter { !known.contains($0.ref) }
        if !rest.isEmpty { numbers(of: rest) }
    }

    /// What the person left out leaves the turn too, though it was numbered before the card.
    func forget(_ refs: Set<SourceRef>) {
        guard !refs.isEmpty else { return }
        lock.withLock { held = held.filter { !refs.contains($0.value.ref) } }
    }

    var askable: Askable { kind.askable }

    func numbers(ahead refs: [SourceRef]) -> [NumberAhead] { book.ahead(refs) }

    func source(numbered number: Int) -> SourceRef? { book.source(numbered: number) }

    func show(_ step: ChatStep) { board.show(step) }

    func leftOut(_ place: String) { board.leftOut(place) }
}
