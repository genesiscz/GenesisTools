import CoreGraphics
import Foundation

/// "GTAXSYN1". Every event an ax-tool process posts carries it in `eventSourceUserData`, so every ax-tool process
/// can tell the agents' input from the user's, whichever process posted it.
public let syntheticEventMark: Int64 = 0x4754_4158_5359_4E31

extension CGEvent {
    /// Call it on every event before it is posted. An unmarked event is the user's.
    @discardableResult
    public func markSynthetic() -> CGEvent {
        setIntegerValueField(.eventSourceUserData, value: syntheticEventMark)
        return self
    }

    public var isSynthetic: Bool { getIntegerValueField(.eventSourceUserData) == syntheticEventMark }
}

/// Whose input stops the agent: `GENESIS_CONTROL_TAKEOVER=target|any|off`. A value that is none of them keeps
/// `target`: a guard that a typo disables is not a guard. Esc twice stops the agent in every scope.
public enum TakeoverScope: String {
    /// Input that reaches the app the agent drives. Work in another app never pauses background work.
    case target
    case any
    case off

    public init(environment: [String: String]) {
        let raw = environment["GENESIS_CONTROL_TAKEOVER"]?.trimmingCharacters(in: .whitespaces).lowercased() ?? ""
        self = TakeoverScope(rawValue: raw) ?? .target
    }
}

public struct UserInputEvent {
    public enum Kind: Equatable {
        case key(code: Int64, isRepeat: Bool)
        case modifier(pressed: Bool)
        case buttonDown
        case buttonUp
        case scroll
        case move
    }

    public let kind: Kind
    public let time: TimeInterval
    public let location: CGPoint
    /// The process the window server sends the event to, 0 when it did not say.
    public let targetPID: pid_t
    /// The window under the pointer, 0 when it did not say.
    public let windowID: Int
    public let synthetic: Bool

    public init(kind: Kind, time: TimeInterval, location: CGPoint = .zero, targetPID: pid_t = 0, windowID: Int = 0,
                synthetic: Bool = false) {
        self.kind = kind
        self.time = time
        self.location = location
        self.targetPID = targetPID
        self.windowID = windowID
        self.synthetic = synthetic
    }

    /// `time` is the caller's clock (system uptime), so an event and an operation compare on one clock.
    public init?(type: CGEventType, event: CGEvent, time: TimeInterval) {
        let kind: Kind
        switch type {
        case .keyDown:
            kind = .key(code: event.getIntegerValueField(.keyboardEventKeycode),
                        isRepeat: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
        case .flagsChanged:
            let held: CGEventFlags = [.maskCommand, .maskShift, .maskAlternate, .maskControl, .maskSecondaryFn]
            kind = .modifier(pressed: !event.flags.intersection(held).isEmpty)
        case .leftMouseDown, .rightMouseDown, .otherMouseDown: kind = .buttonDown
        case .leftMouseUp, .rightMouseUp, .otherMouseUp: kind = .buttonUp
        case .scrollWheel: kind = .scroll
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged: kind = .move
        default: return nil
        }
        self.init(kind: kind, time: time, location: event.location,
                  targetPID: pid_t(truncatingIfNeeded: event.getIntegerValueField(.eventTargetUnixProcessID)),
                  windowID: Int(event.getIntegerValueField(.mouseEventWindowUnderMousePointer)),
                  synthetic: event.isSynthetic)
    }

    /// The events a tap must deliver for the kinds above.
    public static let mask: CGEventMask = [
        CGEventType.keyDown, .flagsChanged, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp,
        .otherMouseDown, .otherMouseUp, .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
        .scrollWheel,
    ].reduce(0) { $0 | (1 << $1.rawValue) }
}

/// What the agent drives at the moment an event arrives.
public struct TakeoverScene {
    public var targetPID: pid_t
    /// nil until the session observed its window.
    public var targetWindowID: Int?
    public var frontmostPID: pid_t?
    /// True once the running command posted to the global stream: the pointer or the keyboard is shared now,
    /// so any user input meets it.
    public var foregroundPosted: Bool

    public init(targetPID: pid_t, targetWindowID: Int?, frontmostPID: pid_t?, foregroundPosted: Bool) {
        self.targetPID = targetPID
        self.targetWindowID = targetWindowID
        self.frontmostPID = frontmostPID
        self.foregroundPosted = foregroundPosted
    }

    public func counts(_ event: UserInputEvent, scope: TakeoverScope) -> Bool {
        switch scope {
        case .off: return false
        case .any: return true
        case .target: break
        }
        if foregroundPosted || frontmostPID == targetPID { return true }
        // A panel can hold the keyboard while another app stays in front, and the first click on another window
        // of the app arrives before the app comes to the front.
        return event.targetPID == targetPID || (targetWindowID != nil && event.windowID == targetWindowID)
    }
}

public enum TakeoverReason: Equatable {
    /// The pointer sits in the menu-bar corner.
    case corner
    /// A click, a key, a scroll or clear pointer movement.
    case input
    /// Esc twice. The session sends no more input.
    case stop
}

/// Which input is the user's, and since when. One value per session, fed by the event tap.
public struct UserInputClock {
    public enum Verdict: Equatable { case ignored, input, stop }

    public static let escapeKeyCode: Int64 = 53
    public static let escapeInterval: TimeInterval = 0.5
    /// Freefall's rule: three movements in a quarter of a second. The travel keeps a bumped desk out.
    public static let movementCount = 3
    public static let movementInterval: TimeInterval = 0.25
    public static let movementTravel: CGFloat = 3

    /// The last input that counted.
    public private(set) var lastInput: TimeInterval
    /// Esc twice was seen. Never cleared: the session refuses input until it is closed.
    public private(set) var stopped = false
    /// A button whose press counted is still down.
    public private(set) var buttonHeld = false
    private var settledAt: TimeInterval
    private var lastEscape: TimeInterval?
    private var movements: [(time: TimeInterval, location: CGPoint)] = []

    /// `idle` is how long the window server saw no input at all, so a session that starts on a quiet Mac does
    /// not wait to learn that it is quiet.
    public init(now: TimeInterval, idle: TimeInterval) {
        lastInput = now - max(0, idle)
        settledAt = now
    }

    /// `counts` is asked only for input that could matter: it reads which app is in front.
    public mutating func observe(_ event: UserInputEvent, counts: () -> Bool) -> Verdict {
        guard !event.synthetic else { return .ignored }
        if escapedTwice(event) {
            stopped = true
            lastInput = event.time
            return .stop
        }

        switch event.kind {
        case .modifier(pressed: false):
            return .ignored
        case .buttonUp:
            // The release of a press that counted belongs to it, wherever the pointer went meanwhile.
            let held = buttonHeld
            buttonHeld = false
            guard held || counts() else { return .ignored }
        case .move:
            guard isClearMovement(event), counts() else { return .ignored }
        case .buttonDown:
            guard counts() else { return .ignored }
            buttonHeld = true
        case .key, .modifier, .scroll:
            guard counts() else { return .ignored }
        }
        lastInput = event.time
        return .input
    }

    /// The caller saw the state the input left behind (an observation started, or the target was quiet).
    /// Input after `time` still stops the next action.
    public mutating func settle(at time: TimeInterval) {
        settledAt = max(settledAt, time)
    }

    /// Why an action must not start now.
    public var pending: TakeoverReason? {
        if stopped { return .stop }
        return buttonHeld || lastInput > settledAt ? .input : nil
    }

    /// The release of a held button never arrived; the window server says that no button is down.
    public mutating func buttonsAreUp() {
        buttonHeld = false
    }

    private mutating func escapedTwice(_ event: UserInputEvent) -> Bool {
        guard case .key(let code, false) = event.kind else { return false }
        guard code == Self.escapeKeyCode else {
            lastEscape = nil
            return false
        }
        if let first = lastEscape, event.time - first <= Self.escapeInterval {
            lastEscape = nil
            return true
        }
        lastEscape = event.time
        return false
    }

    private mutating func isClearMovement(_ event: UserInputEvent) -> Bool {
        movements.removeAll { event.time - $0.time > Self.movementInterval }
        movements.append((event.time, event.location))
        guard movements.count >= Self.movementCount, let first = movements.first else { return false }
        return hypot(event.location.x - first.location.x, event.location.y - first.location.y) >= Self.movementTravel
    }
}

/// How long a `quiet` wait sleeps before it looks again, or nil when it is over. A held button is never quiet.
public func quietWait(quiet: TimeInterval, idle: TimeInterval, held: Bool, remaining: TimeInterval) -> TimeInterval? {
    if !held, idle >= quiet { return nil }
    guard remaining > 0 else { return nil }
    return min(remaining, held ? max(quiet, 0.05) : max(quiet - idle, 0.001))
}
