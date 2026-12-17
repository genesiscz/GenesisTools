import AppKit
import GenesisKit

/// A hub started with `--no-activate` (a rebuild's relaunch, an agent's background start) must not become the active
/// app while it launches. One such face took the keystrokes of a person typing in another app: about 0.9 s after a
/// direct start it was the active app, and the typed words landed in its project filter (w_cyfcebdm, 2026-12-07). No
/// code of the hub asked for it, so the gate does not depend on finding the cause: the face starts `.prohibited`, which
/// macOS never activates, and turns `.regular` once the hub has settled, after `holdSeconds` at the latest, or at once
/// when something asks for the hub on purpose (a forwarded request that activates it, a Dock click). Turning
/// `.regular` does not activate it. A scripted run (`--snapshot`, `--bench`) stays `.prohibited` for its whole life.
@MainActor
final class HubLaunchGate {
    /// The longest a background launch stays `.prohibited` when the hub never reports that it settled.
    static let holdSeconds: TimeInterval = 6

    private let apply: (NSApplication.ActivationPolicy) -> Void
    /// True while a background launch may not become active.
    private(set) var holding: Bool

    /// The policy a launch starts with: a scripted run and a background launch cannot be activated.
    static func launchPolicy(scripted: Bool, activates: Bool) -> NSApplication.ActivationPolicy {
        scripted || !activates ? .prohibited : .regular
    }

    init(scripted: Bool, activates: Bool,
         apply: @escaping (NSApplication.ActivationPolicy) -> Void = { _ = NSApplication.shared.setActivationPolicy($0) }) {
        self.apply = apply
        holding = !scripted && !activates
        apply(Self.launchPolicy(scripted: scripted, activates: activates))
    }

    /// The launch is over, or the hub is wanted: from now on it is a normal app with its Dock tile. Runs once.
    func release(_ reason: String) {
        guard holding else { return }
        holding = false
        apply(.regular)
        HubPerf.log("hub.launch: the background launch may become active now (\(reason))")
    }

    /// Something asked for the hub on purpose: the gate opens first, so the activation is allowed.
    func bringForward(_ reason: String, activate: () -> Void) {
        release(reason)
        activate()
    }

    /// The hub's settle signal with the release in front of it, and the deadline armed now. Returns `settled` as it is
    /// when the gate does not hold.
    func releaseOnSettle(_ settled: (() -> Void)?, holdSeconds: TimeInterval = HubLaunchGate.holdSeconds) -> (() -> Void)? {
        guard holding else { return settled }
        DispatchQueue.main.asyncAfter(deadline: .now() + holdSeconds) {
            MainActor.assumeIsolated { self.release("no settle within \(Int(holdSeconds)) s") }
        }
        return {
            MainActor.assumeIsolated { self.release("the hub settled") }
            settled?()
        }
    }
}
