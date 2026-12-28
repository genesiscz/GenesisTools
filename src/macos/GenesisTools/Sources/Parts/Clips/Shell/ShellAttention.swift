import AppKit
import Observation
import SwiftUI

/// Whether somebody looks at the window: it is on a screen, not covered, and the app is in front. Nothing moves otherwise, and
/// a clip that plays stops when the window goes out of sight.
@MainActor
@Observable
final class ShellAttention {
    private(set) var isLookedAt = false
    /// On a screen and not covered, also while another app is in front.
    private(set) var isSeen = false
    @ObservationIgnored var onHidden: () -> Void = {}
    /// The app comes to the front again. What changed in a terminal meanwhile is on the disk and told by nobody.
    @ObservationIgnored var onFront: () -> Void = {}
    @ObservationIgnored private var isInFront = true
    @ObservationIgnored private weak var window: NSWindow?
    @ObservationIgnored private var watches: [any NSObjectProtocol] = []

    func follow(_ window: NSWindow) {
        self.window = window
        let names: [(Notification.Name, AnyObject?)] = [(NSWindow.didChangeOcclusionStateNotification, window), (NSWindow.didMiniaturizeNotification, window), (NSWindow.didDeminiaturizeNotification, window),
                                                        (NSApplication.didBecomeActiveNotification, nil), (NSApplication.didResignActiveNotification, nil), (Notification.Name.NSProcessInfoPowerStateDidChange, nil)]
        watches = names.map { name, object in
            NotificationCenter.default.addObserver(forName: name, object: object, queue: .main) { [weak self] _ in MainActor.assumeIsolated { self?.look() } }
        }
        look()
    }

    /// How long nobody has moved the pointer or pressed it, in seconds.
    @ObservationIgnored var pointerIdle: () -> Double = {
        [CGEventType.mouseMoved, .leftMouseDown, .scrollWheel].map { CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: $0) }.min() ?? 60
    }

    /// Waits until the pointer has rested for a second. A row that comes in while a click is on its way takes the click (function
    /// check 4: it hit "Write them down"). Somebody who never rests gets the news after six seconds all the same.
    func pointerRests() async {
        for _ in 0..<30 where isLookedAt && pointerIdle() < 1 { try? await Task.sleep(for: .milliseconds(200)) }
    }

    /// For a measurement off the screen: everything runs as if a person looked.
    func pretend() { (isSeen, isLookedAt) = (true, true) }

    private func look() {
        guard let window else { return }
        let seen = window.occlusionState.contains(.visible) && !window.isMiniaturized
        if isSeen, !seen { onHidden() }
        if isSeen != seen { isSeen = seen }
        let front = seen && NSApp.isActive
        if front, !isInFront { onFront() }
        isInFront = front
        let now = front && !ProcessInfo.processInfo.isLowPowerModeEnabled
        if isLookedAt != now { isLookedAt = now }
    }
}

private struct LookedAtKey: EnvironmentKey {
    static let defaultValue = false
}

extension EnvironmentValues {
    /// False in a picture, in a test and while nobody looks: then nothing moves by itself.
    var clipsIsLookedAt: Bool {
        get { self[LookedAtKey.self] }
        set { self[LookedAtKey.self] = newValue }
    }
}
