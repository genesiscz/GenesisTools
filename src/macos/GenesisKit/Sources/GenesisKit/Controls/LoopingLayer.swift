import AppKit
import SwiftUI

/// How an endless "working" mark moves. WindowServer draws a mark's window again for every new position, and a plain
/// layer animation has one at every display refresh: three small rings in the collapsed widget had their display redrawn
/// 65 to 75 times a second all day, while the app itself showed 0% CPU (2026-12-31).
public enum WorkingMotion: String, CaseIterable, Sendable {
    /// `smooth`: `smoothPerSecond` positions a second while somebody uses the Mac, `stepsPerSecond` while nobody does.
    /// `steps`: always `stepsPerSecond`. Every mark moves in the same display frame.
    case smooth, steps, still

    /// The end of a 9 pt ring moves 0.6 pt per position, so more cannot be seen. 8 a second moved it 2 pt, which looked
    /// like a lag (2027-01-01).
    public static let smoothPerSecond = 30.0
    public static let stepsPerSecond = 8.0

    @MainActor var positionsPerSecond: Double {
        self == .smooth && MotionPace.shared.isSomebodyHere ? Self.smoothPerSecond : Self.stepsPerSecond
    }
}

private struct WorkingMotionKey: EnvironmentKey {
    static let defaultValue = WorkingMotion.smooth
}

extension EnvironmentValues {
    public var workingMotion: WorkingMotion {
        get { self[WorkingMotionKey.self] }
        set { self[WorkingMotionKey.self] = newValue }
    }
}

enum LayerSteps {
    /// The number of positions in one cycle of about `period` seconds.
    static func count(period: Double, perSecond: Double) -> Int { max(2, Int((period * perSecond).rounded())) }

    /// Holds each value for one step, endlessly. It begins at a whole cycle of the machine clock, so marks that start
    /// at different moments, in different windows or processes, still step in the same display frame.
    static func animation(keyPath: String, values: [Double], perSecond: Double,
                          now: CFTimeInterval = CACurrentMediaTime()) -> CAKeyframeAnimation {
        let animation = CAKeyframeAnimation(keyPath: keyPath)
        let cycle = Double(values.count) / perSecond
        animation.calculationMode = .discrete
        animation.values = values
        animation.keyTimes = (0...values.count).map { NSNumber(value: Double($0) / Double(values.count)) }
        animation.duration = cycle
        animation.repeatCount = .infinity
        animation.isRemovedOnCompletion = false
        animation.beginTime = (now / cycle).rounded(.down) * cycle
        return animation
    }
}

/// Whether somebody uses the Mac, for the marks that move smoothly only then. One timer waits for the moment when nobody
/// has touched the Mac for `awayAfter`, and only while such a mark runs; after that the next input event ends the pause.
/// A process without Accessibility trust gets no key event of another app, so there a second check every
/// `awayCheckEvery` seconds reads the idle time while a mark runs during the pause. It does not draw.
@MainActor
final class MotionPace {
    /// Tests replace it.
    static var shared = MotionPace()
    static let awayAfter: TimeInterval = 300
    static let awayCheckEvery: TimeInterval = 10

    private(set) var isSomebodyHere = true
    private let idleSeconds: @MainActor () -> TimeInterval
    private let keysReachUs: @MainActor () -> Bool
    private let marks = NSHashTable<LoopingLayerView>.weakObjects()
    private var timer: Timer?
    private var monitors: [Any] = []

    init(idleSeconds: @escaping @MainActor () -> TimeInterval = { ActivityRecorder.idleSeconds() },
         keysReachUs: @escaping @MainActor () -> Bool = { AXIsProcessTrusted() }) {
        self.idleSeconds = idleSeconds
        self.keysReachUs = keysReachUs
    }

    /// The check that waits during the pause, if any. Tests fire it.
    var awayCheck: Timer? { !isSomebodyHere && timer?.isValid == true ? timer : nil }

    func follow(_ mark: LoopingLayerView) {
        marks.add(mark)
        if timer == nil { look() }
    }

    func forget(_ mark: LoopingLayerView) {
        marks.remove(mark)
        if !isSomebodyHere, marks.anyObject == nil {
            timer?.invalidate()
            timer = nil
        }
    }

    /// Somebody there: look again when the pause could be long enough. Nobody: slow down and wait for an event.
    func look() {
        timer?.invalidate()
        timer = nil
        guard marks.anyObject != nil || !isSomebodyHere else { return }
        let idle = idleSeconds()
        guard idle < Self.awayAfter else {
            become(here: false)
            if marks.anyObject != nil, !keysReachUs() { lookAgain(in: Self.awayCheckEvery, tolerance: 5) }
            return
        }
        lookAgain(in: max(1, Self.awayAfter - idle), tolerance: 30)
        become(here: true)
    }

    private func lookAgain(in seconds: TimeInterval, tolerance: TimeInterval) {
        timer?.invalidate()
        let next = Timer(timeInterval: seconds, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.look() }
        }
        next.tolerance = tolerance
        RunLoop.main.add(next, forMode: .common)
        timer = next
    }

    private func become(here: Bool) {
        guard here != isSomebodyHere else { return }
        isSomebodyHere = here
        monitors.forEach(NSEvent.removeMonitor)
        monitors = []
        if !here {
            let input: NSEvent.EventTypeMask = [.mouseMoved, .leftMouseDown, .scrollWheel, .keyDown]
            let global = NSEvent.addGlobalMonitorForEvents(matching: input) { [weak self] _ in
                MainActor.assumeIsolated { self?.look() }
            }
            let local = NSEvent.addLocalMonitorForEvents(matching: input) { [weak self] event in
                MainActor.assumeIsolated { self?.look() }
                return event
            }
            monitors = [global, local].compactMap { $0 }
        }
        marks.allObjects.forEach { $0.restartLoop() }
    }
}

/// A view whose layer runs an endless animation only while its window can be seen and the displays are awake.
public class LoopingLayerView: NSView {
    /// Tests replace it: a test window is never ordered in.
    static var sees: (NSWindow) -> Bool = { $0.occlusionState.contains(.visible) }
    private var displaysAsleep = false
    private var wasSeen = false
    var seen: Bool { window.map(Self.sees) == true && !displaysAsleep }

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        let workspace = NSWorkspace.shared.notificationCenter
        workspace.addObserver(self, selector: #selector(slept), name: NSWorkspace.screensDidSleepNotification, object: nil)
        workspace.addObserver(self, selector: #selector(woke), name: NSWorkspace.screensDidWakeNotification, object: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) is not used")
    }

    /// Removes the animation, and adds it again when it is wanted and `seen`.
    func restartLoop() {}

    override public func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        let center = NotificationCenter.default, name = NSWindow.didChangeOcclusionStateNotification
        center.removeObserver(self, name: name, object: nil)
        if let window { center.addObserver(self, selector: #selector(sightChanged), name: name, object: window) }
        // A layer drops its animations when its view leaves the window; one that comes back moves again.
        wasSeen = seen
        restartLoop()
    }

    @objc private func slept() {
        displaysAsleep = true
        sightChanged()
    }

    @objc private func woke() {
        displaysAsleep = false
        sightChanged()
    }

    @objc private func sightChanged() {
        guard seen != wasSeen else { return }
        wasSeen = seen
        restartLoop()
    }
}
