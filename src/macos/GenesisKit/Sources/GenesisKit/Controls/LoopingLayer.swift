import AppKit
import SwiftUI

/// How an endless "working" mark moves. WindowServer draws a mark's window again for every new position, and a smooth
/// turn has one at every display refresh: three small rings in the collapsed widget had their display redrawn 65 to 75
/// times a second all day, while the app itself showed 0% CPU (2026-12-31).
public enum WorkingMotion: String, CaseIterable, Sendable {
    /// `steps`: `stepsPerSecond` positions a second, every mark in the same display frame. `smooth`: every refresh.
    case steps, smooth, still

    public static let stepsPerSecond = 8.0
}

private struct WorkingMotionKey: EnvironmentKey {
    static let defaultValue = WorkingMotion.steps
}

extension EnvironmentValues {
    public var workingMotion: WorkingMotion {
        get { self[WorkingMotionKey.self] }
        set { self[WorkingMotionKey.self] = newValue }
    }
}

enum LayerSteps {
    /// The number of positions in one cycle of about `period` seconds.
    static func count(period: Double) -> Int { max(2, Int((period * WorkingMotion.stepsPerSecond).rounded())) }

    /// Holds each value for one step, endlessly. It begins at a whole cycle of the machine clock, so marks that start
    /// at different moments, in different windows or processes, still step in the same display frame.
    static func animation(keyPath: String, values: [Double], now: CFTimeInterval = CACurrentMediaTime()) -> CAKeyframeAnimation {
        let animation = CAKeyframeAnimation(keyPath: keyPath)
        let cycle = Double(values.count) / WorkingMotion.stepsPerSecond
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
