import Foundation

private final class Reply<Value>: @unchecked Sendable {
    private let done = DispatchSemaphore(value: 0)
    private var value: Value?

    func settle(_ value: Value?) {
        self.value = value
        done.signal()
    }

    /// nil when no reply came in time.
    func wait(_ seconds: TimeInterval) -> Value?? {
        done.wait(timeout: .now() + seconds) == .success ? .some(value) : nil
    }
}

/// The requests that have not come back. A hung one keeps its thread, so a long session bounds their number.
public final class UnansweredRequests: @unchecked Sendable {
    /// Far above the few that are lost in one burst, because a lost one never gives its place back.
    public static let shared = UnansweredRequests(limit: 24)

    private let lock = NSLock()
    private let limit: Int
    private var count = 0

    public init(limit: Int) { self.limit = limit }

    func start() -> Bool {
        lock.withLock {
            guard count < limit else { return false }
            count += 1
            return true
        }
    }

    func finish() {
        lock.withLock { count -= 1 }
    }
}

/// Asks a system service that can lose a request, and asks again when no reply came within each of the `limits`.
/// Only for a question that changes nothing: the lost call may still run, and its late reply is dropped.
/// Gives nil without asking while `unanswered` is full.
public func askAgain<Value>(limits: [TimeInterval], unanswered: UnansweredRequests = .shared,
                            _ ask: @escaping () -> Value?) -> Value? {
    for limit in limits {
        guard unanswered.start() else { break }
        let reply = Reply<Value>()
        Thread.detachNewThread {
            let value = ask()
            unanswered.finish()
            reply.settle(value)
        }
        if let value = reply.wait(limit) { return value }
    }
    return nil
}
