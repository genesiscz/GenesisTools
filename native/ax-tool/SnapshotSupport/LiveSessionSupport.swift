import Foundation

/// Poll a retained value until it differs, a signal arrives or the budget ends. Each read gets the time
/// that is left as its timeout, so an application that stopped answering cannot hold the caller past it.
public func pollWhileUnchanged(milliseconds: Int,
                               now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
                               interrupted: () -> Bool,
                               unchanged: (_ timeoutSeconds: Float) -> Bool,
                               signalled: (_ milliseconds: Int) -> Bool) {
    let end = now() + Double(milliseconds) / 1000
    var delay = 16
    while !interrupted() {
        let left = end - now()
        if left <= 0 || !unchanged(Float(left)) { return }
        let remaining = Int((end - now()) * 1000)
        if remaining <= 0 || signalled(min(delay, remaining)) { return }
        delay = min(64, delay * 2)
    }
}

/// When a resident input process may end. It never ends between a request's first event and its reply,
/// so a mouse-down or key-down that was posted always gets its release.
public final class LiveShutdown: @unchecked Sendable {
    private let lock = NSLock()
    private let exitProcess: () -> Void
    private var busy = false
    private var due = false
    private var cancelled = false

    public init(exit: @escaping () -> Void) {
        exitProcess = exit
    }

    /// True once the caller gave up: the running request must post no further input.
    public var stopRequested: Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelled
    }

    /// False when the process is about to end, so the request must not start.
    public func begin() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if due { return false }
        busy = true
        return true
    }

    public func end() {
        lock.lock()
        busy = false
        let finish = due
        lock.unlock()
        if finish { exitProcess() }
    }

    /// The process reached its lifetime: end now when idle, else after the running request.
    public func expire() {
        lock.lock()
        due = true
        let idle = !busy
        lock.unlock()
        if idle { exitProcess() }
    }

    /// The caller is gone: as `expire`, and the running request stops at its next input check.
    public func cancel() {
        lock.lock()
        cancelled = true
        lock.unlock()
        expire()
    }
}
