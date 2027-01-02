// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatBoard.swift at 2027-01-02T03:50:47+01:00 at commit hash 62940618a5a714d52de3606382f97b2ad3c52e70
import Foundation
import GenesisKitAIBorder

/// The turns that run, one for each chat. A new one stops the one before and waits until it has stored its answer.
final class Turns: @unchecked Sendable {
    private let lock = NSLock()
    private var running: [ChatID: Task<Void, Never>] = [:]

    @discardableResult
    func start(_ chat: ChatID, _ work: @escaping @Sendable () async -> Void) -> Task<Void, Never> {
        lock.withLock {
            let before = running[chat]
            before?.cancel()
            let task = Task {
                await before?.value
                await work()
            }
            running[chat] = task
            return task
        }
    }

    /// What a press on a card started, so that stopping the chat ends it too.
    private var pressed: [ChatID: [UUID: @Sendable () -> Void]] = [:]

    func press<Value: Sendable>(_ chat: ChatID, _ work: @escaping @Sendable () async -> Value) async -> Value {
        let id = UUID()
        let task = Task { await work() }
        lock.withLock { pressed[chat, default: [:]][id] = { task.cancel() } }
        defer { lock.withLock { pressed[chat]?[id] = nil } }
        return await withTaskCancellationHandler { await task.value } onCancel: { task.cancel() }
    }

    func stop(_ chat: ChatID) {
        let (turn, presses) = lock.withLock { (running[chat], pressed[chat].map { Array($0.values) } ?? []) }
        turn?.cancel()
        presses.forEach { $0() }
    }
}

/// The one way of a model into its tools. It is shut when its request is over or stopped, and by an erase.
final class ToolGate: @unchecked Sendable {
    private let lock = NSLock()
    private var isShut = false
    private var erased: (any Error)?

    /// What ended the answer while a tool was asked for. A model that goes on all the same is not heard any more.
    var failure: (any Error)? { lock.withLock { erased } }

    func pass() throws {
        try Task.checkCancellation()
        if lock.withLock({ isShut }) { throw CancellationError() }
    }

    func shut() { lock.withLock { isShut = true } }

    func shut(because error: any Error) {
        lock.withLock {
            isShut = true
            erased = erased ?? error
        }
    }
}

/// The reply of one turn. The engine, the lookups and the provider change it from their own tasks.
public final class Board: @unchecked Sendable {
    /// Text is given out at most this often, so that a view does not draw for every few letters.
    private static let pause = Duration.milliseconds(100)
    private static let late: TimeInterval = 0.03

    private let lock = NSLock()
    private var held: ChatReply
    private var stays = false
    private var otherwise = false
    private var sources: Set<SourceRef> = []
    private var bytes = 0
    /// The requests that were counted and not taken back.
    private var requests = 0
    private var shown: ContinuousClock.Instant?
    private var isFlushing = false
    private let yield: @Sendable (ChatReply) -> Void
    private let words: EngineWords

    init(_ reply: ChatReply, words: EngineWords = EngineWords(), yield: @escaping @Sendable (ChatReply) -> Void) {
        held = reply
        self.words = words
        self.yield = yield
    }

    public var reply: ChatReply { lock.withLock { held } }

    /// The turn read words that no other model may get, and no source of the answer tells it.
    var staysHere: Bool { lock.withLock { stays } }

    func stayHere() { lock.withLock { (stays, otherwise) = (true, true) } }

    /// It stays only because of things that a press can hand over.
    func stayAsking() { lock.withLock { stays = true } }

    /// Something else than that holds it here, so no card can show it as a whole.
    var staysOtherwise: Bool { lock.withLock { otherwise } }

    /// An application whose text stayed on this Mac, so this turn read without it.
    func leftOut(_ app: String) {
        change(throttled: true) { if !$0.leftOut.contains(app) { $0.leftOut = ($0.leftOut + [app]).sorted() } }
    }

    public func change(throttled: Bool = false, _ change: (inout ChatReply) -> Void) {
        lock.withLock {
            change(&held)
            let now = ContinuousClock.now
            if throttled, let shown, now - shown < Self.pause {
                // What was held back comes a moment later, also when the model then pauses.
                if !isFlushing {
                    isFlushing = true
                    Task { [self] in
                        try? await Task.sleep(for: Self.pause)
                        flush()
                    }
                }
                return
            }
            shown = now
            // Under the lock, so that an older value never follows a newer one.
            yield(held)
        }
    }

    // MARK: - Steps

    /// Starts a step and gives its number. `activity` is what the head of the answer says while it runs.
    public func begin(_ kind: ChatStep.Kind, _ title: String, _ arguments: [ChatStep.Argument] = [],
               activity: String? = nil, command: ChatStep.Command? = nil) -> ChatStep.ID {
        endThinking()
        var id = ""
        change { reply in
            id = nextID(reply)
            reply.work.steps.append(ChatStep(id: id, kind: kind, title: title, arguments: arguments, began: Date(),
                                             command: command))
            reply.activity = activity ?? title
        }
        return id
    }

    public func end(_ id: ChatStep.ID, title: String? = nil, arguments: [ChatStep.Argument]? = nil, found: [Int] = [],
             result: String = "", state: ChatStep.State = .done) {
        change { reply in
            guard let index = reply.work.steps.firstIndex(where: { $0.id == id }) else { return }
            if let title { reply.work.steps[index].title = title }
            if let arguments { reply.work.steps[index].arguments = arguments }
            reply.work.steps[index].found = found
            reply.work.steps[index].result = result
            reply.work.steps[index].state = state
            reply.work.steps[index].seconds = Date().timeIntervalSince(reply.work.steps[index].began)
            reply.activity = nil
        }
    }

    /// A step that a plug-in shows, or the next state of one that is there.
    func show(_ step: ChatStep) {
        if !reply.work.steps.contains(where: { $0.id == step.id }) { endThinking() }
        change { reply in
            var step = step
            // Nothing asked for, nothing found and nothing read: it only says something.
            if case .lookup = step.kind, step.state == .done, step.found.isEmpty, step.result.isEmpty, step.arguments.isEmpty {
                step.looked = false
            }
            reply.activity = step.state == .working ? step.activity ?? step.title : nil
            step.activity = nil
            guard let index = reply.work.steps.firstIndex(where: { $0.id == step.id }) else {
                reply.work.steps.append(step)
                return
            }
            if step.state != .working, step.seconds == nil { step.seconds = Date().timeIntervalSince(step.began) }
            reply.work.steps[index] = step
        }
    }

    private func nextID(_ reply: ChatReply) -> ChatStep.ID { String((reply.work.steps.compactMap { Int($0.id) }.max() ?? -1) + 1) }

    /// Where a thought belongs that comes while a lookup runs or has just ended. A provider calls a tool from its own
    /// task, so the lookup can overtake what the model thought before it. A thought about the result cannot come that
    /// early: the model has to read it first.
    private func overtaken(_ steps: [ChatStep]) -> Int? {
        var index = steps.endIndex
        while index > 0, case .lookup = steps[index - 1].kind {
            let step = steps[index - 1]
            guard step.state == .working
                || Date().timeIntervalSince(step.began.addingTimeInterval(step.seconds ?? 0)) < Self.late else { break }
            index -= 1
        }
        return index == steps.endIndex ? nil : index
    }

    /// What the model thinks grows in one step until it writes or looks something up.
    func think(_ more: String) {
        change(throttled: true) { reply in
            if let last = reply.work.steps.indices.last, reply.work.steps[last].kind == .thinking,
               reply.work.steps[last].state == .working {
                reply.work.steps[last].result += more
            } else if let place = overtaken(reply.work.steps) {
                if place > 0, reply.work.steps[place - 1].kind == .thinking {
                    reply.work.steps[place - 1].result += more
                } else {
                    reply.work.steps.insert(ChatStep(id: nextID(reply), kind: .thinking, title: words.thought,
                                                     result: more, state: .done, began: Date(), seconds: 0), at: place)
                }
            } else {
                reply.work.steps.append(ChatStep(id: nextID(reply), kind: .thinking,
                                                 title: words.thought, result: more, began: Date()))
                reply.activity = words.thinking
            }
        }
    }

    func endThinking() {
        guard let last = reply.work.steps.last, last.kind == .thinking, last.state == .working else { return }
        change { reply in
            guard let index = reply.work.steps.indices.last, reply.work.steps[index].kind == .thinking,
                  reply.work.steps[index].state == .working else { return }
            reply.work.steps[index].state = .done
            reply.work.steps[index].seconds = Date().timeIntervalSince(reply.work.steps[index].began)
            reply.activity = nil
        }
    }

    private func flush() {
        lock.withLock {
            isFlushing = false
            shown = ContinuousClock.now
            yield(held)
        }
    }

    /// Text of sources that left the app.
    func sent(_ sources: Set<SourceRef>, bytes: Int) {
        lock.withLock {
            self.sources.formUnion(sources)
            self.bytes += bytes
            requests += 1
            held.sent = ChatSent(sources: self.sources.count, bytes: self.bytes, to: held.sent?.to)
        }
    }

    /// The sources whose text left the app in this answer.
    var sentSources: Set<SourceRef> { lock.withLock { sources } }

    /// A request that was counted never left.
    func unsent(bytes: Int) {
        lock.withLock {
            self.bytes = max(0, self.bytes - bytes)
            requests = max(0, requests - 1)
            // A question that was typed counts no byte, so the bytes alone do not say that nothing went.
            if requests == 0 {
                self.sources = []
                held.sent = nil
            } else {
                held.sent?.bytes = self.bytes
            }
        }
    }

    /// Another model answers from now on, so what was sent keeps the name of who got it.
    func sentElsewhere(_ name: String) {
        lock.withLock { held.sent?.to = name }
    }
}
