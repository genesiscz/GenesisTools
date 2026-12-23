import CoreGraphics
import Foundation

/// Side, in points, of the square at the main display's top-left corner that stops synthetic input.
/// The menu-bar corner is the one place a user can hit blind: fling the pointer up and left and it
/// pins there. Same size as typesafe-computer-use's ABORT_CORNER_PX.
public let takeoverCornerSide: CGFloat = 4

/// True when the check is enabled and the pointer sits in the takeover square of the MAIN display,
/// the one CoreGraphics puts at the global origin. Only that display counts: with a second display
/// to the left, the pointer crosses x = 0 freely and the union's top-left corner is not a place a
/// flick lands.
public func userTookOver(pointer: CGPoint, displays: [CGRect], enabled: Bool) -> Bool {
    guard enabled, pointer.x.isFinite, pointer.y.isFinite,
          let main = displays.first(where: { $0.origin == .zero }) else {
        return false
    }

    return CGRect(x: main.minX, y: main.minY, width: takeoverCornerSide, height: takeoverCornerSide).contains(pointer)
}

/// `GENESIS_CONTROL_ABORT_CORNER=0` turns the corner check off. Anything else, including no value,
/// leaves it on: a guard that a typo disables is not a guard.
public func takeoverCornerEnabled(_ environment: [String: String]) -> Bool {
    guard let raw = environment["GENESIS_CONTROL_ABORT_CORNER"]?.trimmingCharacters(in: .whitespaces).lowercased() else {
        return true
    }

    return !["0", "false", "off", "no"].contains(raw)
}

/// The user took the machine back. Never retried: the caller stops and waits for the user.
public struct UserTakeoverError: Error, LocalizedError {
    /// True once this process had posted any synthetic event, so the command may have partly landed.
    public let dispatched: Bool
    public let reason: TakeoverReason

    public init(dispatched: Bool, reason: TakeoverReason = .corner) {
        self.dispatched = dispatched
        self.reason = reason
    }

    public var category: SnapshotRefusal { .userTakeover }

    /// The refusal a live session replies with: `user_stop` ends its input for good, `user_takeover` does not.
    public var refusal: String { reason == .stop ? "user_stop" : category.rawValue }

    public var errorDescription: String? {
        let sent = dispatched ? "input stopped part way and every held key or button was released. " : "no input was sent. "
        switch reason {
        case .corner:
            return "the pointer is in the top-left corner of the main display, so the user took over; " + sent
                + "Wait for the user to move the pointer away before driving again "
                + "(GENESIS_CONTROL_ABORT_CORNER=0 turns this check off)"
        case .input:
            return "the user used the mouse or the keyboard, so the user took over; " + sent
                + "Wait until the user is done, then observe again "
                + "(GENESIS_CONTROL_TAKEOVER=off turns this check off)"
        case .stop:
            return "the user pressed Esc twice, so this session sends no more input; " + sent
                + "Close the session. Only the user starts the work again"
        }
    }
}

/// The one door every synthetic event of this process goes through.
///
/// Every post is preceded by the takeover check, a down is remembered until its up is posted, and
/// an up is NEVER checked: when the check fires, whatever is still held is released first, so a
/// stopped command cannot leave a button or a key down behind it.
///
/// `interrupt` closes the gate from another thread (the event tap's): held input is released there and
/// then, and nothing but a release goes out afterwards. The lock makes a check and its post one step.
public final class SyntheticInputGate: @unchecked Sendable {
    public struct Held: Equatable {
        fileprivate let id: Int
    }

    private let tookOver: () -> Bool
    private let sleeper: (TimeInterval) -> Void
    /// Runs after every event this gate sends, so the foreground guard can tell the agent's input
    /// from the user's.
    private let onPost: () -> Void
    private let lock = NSRecursiveLock()
    private var held: [(id: Int, release: () -> Void)] = []
    private var nextID = 0
    private var interruption: TakeoverReason?
    private var count = 0
    private var dropped = false
    /// Events posted through this gate, releases included.
    public var posted: Int { lock.withLock { count } }
    public var isInterrupted: Bool { lock.withLock { interruption != nil } }

    public init(tookOver: @escaping () -> Bool,
                sleeper: @escaping (TimeInterval) -> Void = { Thread.sleep(forTimeInterval: $0) },
                onPost: @escaping () -> Void = {}) {
        self.tookOver = tookOver
        self.sleeper = sleeper
        self.onPost = onPost
    }

    /// The user took over: release what is held now, and let no later check pass. Any thread may call it.
    public func interrupt(_ reason: TakeoverReason) {
        lock.withLock {
            if interruption != .stop { interruption = reason }
            releaseAll()
        }
    }

    /// Stop here when the user took over, after releasing anything still held (latest first).
    public func check() throws {
        try lock.withLock {
            guard let reason = interruption ?? (tookOver() ? .corner : nil) else {
                return
            }

            releaseAll()
            throw UserTakeoverError(dispatched: count > 0, reason: reason)
        }
    }

    /// One event that holds nothing down: a move, a wheel step, a warp.
    public func post(_ send: () -> Void) throws {
        try lock.withLock {
            try check()
            emit(send)
        }
    }

    /// A down event. Its release runs through `release(_:)`, or through `check()` if the user takes
    /// over first.
    @discardableResult
    public func press(_ send: () -> Void, release: @escaping () -> Void) throws -> Held {
        try lock.withLock {
            try check()
            return hold(send, release: release)
        }
    }

    /// Post the up for a held down. Unchecked on purpose: an up must always go out.
    /// `sending` replaces the up that `press` was given, for a drag that ends somewhere else than it began.
    public func release(_ input: Held, sending: (() -> Void)? = nil) {
        lock.withLock {
            guard let index = held.firstIndex(where: { $0.id == input.id }) else {
                return
            }

            let entry = held.remove(at: index)
            emit(sending ?? entry.release)
        }
    }

    /// As `press`, for a down whose check ran in the caller's verify step. nil, and nothing sent, when the
    /// user took over after that check.
    public func pressVerified(_ send: () -> Void, release: @escaping () -> Void) -> Held? {
        lock.withLock {
            guard interruption == nil else {
                dropped = true
                return nil
            }
            return hold(send, release: release)
        }
    }

    /// An event whose check already ran in the caller's own verify step, such as a drag's moves. Counted, not
    /// checked again; dropped when the user took over after that check.
    public func deliver(_ send: () -> Void) {
        lock.withLock {
            guard interruption == nil else {
                dropped = true
                return
            }
            emit(send)
        }
    }

    /// Stop here when an interrupt dropped an event that `deliver` or `pressVerified` was given: a gesture that did
    /// not arrive whole must not be reported as done.
    public func checkDelivered() throws {
        if lock.withLock({ dropped }) { try check() }
    }

    private func emit(_ send: () -> Void) {
        send()
        count += 1
        onPost()
    }

    private func hold(_ send: () -> Void, release: @escaping () -> Void) -> Held {
        emit(send)
        let id = nextID
        nextID += 1
        held.append((id, release))
        return Held(id: id)
    }

    private func releaseAll() {
        while let entry = held.popLast() {
            emit(entry.release)
        }
    }

    /// Sleep in slices of at most 0.1 s and check between them, so a long hold or dwell still stops
    /// within a tenth of a second of the user reaching the corner.
    public func sleepWatching(_ seconds: TimeInterval) throws {
        var remaining = seconds
        while remaining > 0 {
            try check()
            let slice = min(0.1, remaining)
            sleeper(slice)
            remaining -= slice
        }
        try check()
    }
}
