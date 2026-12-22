import ApplicationServices
import Foundation
import SnapshotSupport

/// Set by a live session; nil in every one-shot command, which keeps the corner check only.
var liveUserInput: UserInputMonitor?

/// The app in front, from the process manager. Measured on a loaded Mac: 3 µs, while the Accessibility answer
/// took 3.5 ms (24 ms at worst) and NSWorkspace needs a main run loop, which this tool does not run.
private let frontProcess: () -> pid_t? = {
    typealias GetFront = @convention(c) (UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    typealias GetPID = @convention(c) (UnsafePointer<ProcessSerialNumber>, UnsafeMutablePointer<pid_t>) -> OSStatus
    // Never closed: the pointers are used for the life of the process.
    guard let library = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY),
          let front = dlsym(library, "GetFrontProcess"), let pid = dlsym(library, "GetProcessPID") else {
        return { nil }
    }
    let getFront = unsafeBitCast(front, to: GetFront.self)
    let getPID = unsafeBitCast(pid, to: GetPID.self)
    return {
        var serial = ProcessSerialNumber()
        var result: pid_t = 0
        guard getFront(&serial) == noErr, getPID(&serial, &result) == noErr, result > 0 else { return nil }
        return result
    }
}()

private func anyButtonDown() -> Bool {
    [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(.hidSystemState, button: $0) }
}

private func uptime() -> TimeInterval { ProcessInfo.processInfo.systemUptime }

/// The user's own input during a live session, from a listen-only tap on its own thread.
///
/// The tap sits where the window server has already decided which process and window an event goes to, so
/// "did this reach the target" needs no lookup. It also sees what ax-tool posts to a process; the mark tells
/// those events apart. Permission is only checked, never requested: without it the session runs as before.
final class UserInputMonitor: @unchecked Sendable {
    private let condition = NSCondition()
    private let scope: TakeoverScope
    private var clock: UserInputClock
    private var scene: TakeoverScene
    private var gate: SyntheticInputGate?
    private var tap: CFMachPort?
    /// False when macOS gave no tap: `quiet` then reads the idle counter, which our own events reset too.
    let available: Bool

    init(pid: pid_t, scope: TakeoverScope) {
        self.scope = scope
        clock = UserInputClock(now: uptime(), idle: inputIdleSeconds())
        scene = TakeoverScene(targetPID: pid, targetWindowID: nil, frontmostPID: nil, foregroundPosted: false)
        let relay = TapRelay()
        tap = AXIsProcessTrusted() || CGPreflightListenEventAccess()
            ? CGEvent.tapCreate(tap: .cgAnnotatedSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                eventsOfInterest: UserInputEvent.mask, callback: { _, type, event, context in
                                    if let context {
                                        Unmanaged<TapRelay>.fromOpaque(context).takeUnretainedValue()
                                            .monitor?.receive(type: type, event: event)
                                    }
                                    return Unmanaged.passUnretained(event)
                                }, userInfo: Unmanaged.passRetained(relay).toOpaque())
            : nil
        available = tap != nil
        relay.monitor = self
        guard let tap else { return }
        let thread = Thread {
            CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            CFRunLoopRun()
        }
        // The Mac can be loaded, and the user's hand must not wait for it.
        thread.qualityOfService = .userInteractive
        thread.name = "user-input-tap"
        thread.start()
    }

    /// The callback needs a stable pointer before `self` exists.
    private final class TapRelay: @unchecked Sendable {
        weak var monitor: UserInputMonitor?
    }

    private func receive(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }
        guard let input = UserInputEvent(type: type, event: event, time: uptime()) else { return }
        condition.lock()
        let verdict = clock.observe(input) {
            scene.frontmostPID = frontProcess() ?? input.targetPID
            return scene.counts(input, scope: scope)
        }
        // A quiet wait sleeps to the end of the quiet time; only these two end it earlier.
        if verdict == .stop || input.kind == .buttonUp { condition.broadcast() }
        let running = verdict == .ignored ? nil : gate
        condition.unlock()
        running?.interrupt(verdict == .stop ? .stop : .input)
    }

    func watch(windowID: CGWindowID) {
        condition.withLock { scene.targetWindowID = Int(windowID) }
    }

    /// An action starts. The user's input closes `gate` from now on, and at once when the user touched the
    /// target since the last observation or quiet time.
    func begin(gate: SyntheticInputGate) -> TakeoverReason? {
        let pending = condition.withLock { () -> TakeoverReason? in
            forgetReleasedButton()
            scene.foregroundPosted = false
            self.gate = gate
            return clock.pending
        }
        if let pending { gate.interrupt(pending) }
        return pending
    }

    func end() {
        condition.withLock {
            gate = nil
            scene.foregroundPosted = false
        }
    }

    /// Call it before the first event that uses the shared pointer or keyboard.
    func willPostForeground() {
        condition.withLock { scene.foregroundPosted = true }
    }

    /// The caller has an observation that started at `time`: it shows what the user's input until then did.
    func observed(from time: TimeInterval) {
        condition.withLock { clock.settle(at: time) }
    }

    func waitUntilQuiet(_ quiet: TimeInterval, within limit: TimeInterval) -> (quiet: Bool, idle: TimeInterval, stopped: Bool) {
        condition.lock()
        defer { condition.unlock() }
        let end = uptime() + limit
        while true {
            forgetReleasedButton()
            let now = uptime()
            let idle = available ? now - clock.lastInput : inputIdleSeconds()
            if clock.stopped { return (false, idle, true) }
            guard let wait = quietWait(quiet: quiet, idle: idle, held: clock.buttonHeld, remaining: end - now) else {
                let isQuiet = !clock.buttonHeld && idle >= quiet
                if isQuiet { clock.settle(at: now) }
                return (isQuiet, idle, false)
            }
            _ = condition.wait(until: Date().addingTimeInterval(wait))
        }
    }

    private func forgetReleasedButton() {
        if clock.buttonHeld, !anyButtonDown() { clock.buttonsAreUp() }
    }
}
