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

/// Asks a system service that can lose a request, and asks again when no reply came within each of the `limits`.
/// Only for a question that changes nothing: the lost call may still run, and its late reply is dropped.
public func askAgain<Value>(limits: [TimeInterval], _ ask: @escaping () -> Value?) -> Value? {
    for limit in limits {
        let reply = Reply<Value>()
        Thread.detachNewThread { reply.settle(ask()) }
        if let value = reply.wait(limit) { return value }
    }
    return nil
}
