import Foundation

/// The requests of the resident vision process. A newer picture can make a running turn useless, so a cancel is
/// handled at once and everything else waits in line.
public final class VisionInbox<Request>: @unchecked Sendable {
    private let condition = NSCondition()
    private var waiting: [Request] = []
    private var closed = false
    private var running: (turn: Int?, give: () -> Void)?
    /// The newest turn that a cancel named, nil before the first cancel.
    private var abandoned: Int?

    public init() {}

    public func push(_ request: Request) {
        condition.lock()
        waiting.append(request)
        condition.signal()
        condition.unlock()
    }

    /// No more requests come. The ones that wait are still answered.
    public func close() {
        condition.lock()
        closed = true
        condition.broadcast()
        condition.unlock()
    }

    public func cancel(_ turn: Int) {
        condition.lock()
        abandoned = max(abandoned ?? turn, turn)
        if let running, isAbandoned(running.turn) { running.give() }
        condition.unlock()
    }

    /// nil after the last request of a closed inbox.
    public func next() -> Request? {
        condition.lock()
        defer { condition.unlock() }
        while waiting.isEmpty {
            if closed { return nil }
            _ = condition.wait(until: Date().addingTimeInterval(60))
        }
        return waiting.removeFirst()
    }

    /// Runs `read` only for a turn that nobody gave up: the caller of a cancelled turn may have changed its picture.
    public func unlessCancelled<Value>(_ turn: Int?, _ read: () -> Value) -> Value? {
        condition.lock()
        let given = isAbandoned(turn)
        condition.unlock()
        return given ? nil : read()
    }

    /// Asks, and asks once more after a failure. Each attempt takes its own sessions from `sessions`, because a turn
    /// that ran out of time may still be using the ones before. nil when the turn was given up.
    public func ask<Sessions: Sendable>(_ turn: Int?, sessions: (_ retry: Bool) -> Sessions,
                                        operation: @escaping @Sendable (Sessions) async throws -> String) throws -> String? {
        func attempt(_ retry: Bool) throws -> String? {
            let used = sessions(retry)
            return try run(turn) { try await operation(used) }
        }
        do { return try attempt(false) } catch { return try attempt(true) }
    }

    /// A request without a turn cannot be cancelled. Only with the condition locked.
    private func isAbandoned(_ turn: Int?) -> Bool {
        guard let turn, let abandoned else { return false }
        return turn <= abandoned
    }

    /// nil when the turn was given up. The abandoned inference ends in the background.
    public func run(_ turn: Int?, operation: @escaping @Sendable () async throws -> String) throws -> String? {
        let done = DispatchSemaphore(value: 0)
        let box = Outcome()
        condition.lock()
        // Checked and registered under one lock, so that a cancel cannot fall between.
        guard !isAbandoned(turn) else {
            condition.unlock()
            return nil
        }
        let task = Task {
            do { box.settle(.success(try await operation())) } catch { box.settle(.failure(error)) }
            done.signal()
        }
        running = (turn, { task.cancel(); box.settle(nil); done.signal() })
        condition.unlock()
        defer {
            condition.lock()
            running = nil
            condition.unlock()
        }
        guard done.wait(timeout: .now() + 30) == .success else {
            task.cancel()
            throw CancellationError()
        }
        return try box.value?.get()
    }

    private final class Outcome: @unchecked Sendable {
        private let lock = NSLock()
        private var settled = false
        private var stored: Result<String, Error>?
        var value: Result<String, Error>? { lock.withLock { stored } }
        func settle(_ result: Result<String, Error>?) {
            lock.withLock {
                guard !settled else { return }
                settled = true
                stored = result
            }
        }
    }
}
