import AppKit
import XCTest
@testable import GenesisToolsHub

/// A `--no-activate` hub cannot become the active app until its launch is done (w_cyfcebdm). The sequence runs with a
/// recorded policy; only the last test sets the test process's own policy, to `.prohibited`, which never activates it.
@MainActor
final class HubLaunchGateTests: XCTestCase {
    func testABackgroundLaunchStaysProhibitedUntilTheHubSettlesThenTurnsRegularOnce() {
        var applied: [NSApplication.ActivationPolicy] = []
        let gate = HubLaunchGate(scripted: false, activates: false) { applied.append($0) }
        XCTAssertEqual(applied, [.prohibited])
        XCTAssertTrue(gate.holding)
        var settledRuns = 0
        let settle = gate.releaseOnSettle({ settledRuns += 1 }, holdSeconds: 60)
        XCTAssertEqual(applied, [.prohibited], "nothing changes before the hub settles")
        settle?()
        XCTAssertEqual(applied, [.prohibited, .regular])
        XCTAssertEqual(settledRuns, 1, "the hub's own settle work still runs")
        gate.release("a Dock click")
        settle?()
        XCTAssertEqual(applied, [.prohibited, .regular], "the gate opens once")
    }

    func testARequestThatBringsTheHubForwardOpensTheGateBeforeItActivates() {
        var steps: [String] = []
        let gate = HubLaunchGate(scripted: false, activates: false) { steps.append("policy \($0 == .regular ? "regular" : "prohibited")") }
        gate.bringForward("a request asked for the hub") { steps.append("activate") }
        XCTAssertEqual(steps, ["policy prohibited", "policy regular", "activate"])
        gate.bringForward("again") { steps.append("activate") }
        XCTAssertEqual(steps, ["policy prohibited", "policy regular", "activate", "activate"])
    }

    func testTheDeadlineOpensTheGateWhenTheHubNeverSettles() async throws {
        var applied: [NSApplication.ActivationPolicy] = []
        let gate = HubLaunchGate(scripted: false, activates: false) { applied.append($0) }
        _ = gate.releaseOnSettle(nil, holdSeconds: 0.05)
        let deadline = Date().addingTimeInterval(3)
        while gate.holding && Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(applied, [.prohibited, .regular])
    }

    func testAnActivatingLaunchIsRegularAndAScriptedRunNeverLeavesProhibited() {
        var applied: [NSApplication.ActivationPolicy] = []
        let normal = HubLaunchGate(scripted: false, activates: true) { applied.append($0) }
        XCTAssertEqual(applied, [.regular])
        XCTAssertFalse(normal.holding)
        XCTAssertNil(normal.releaseOnSettle(nil), "an activating launch adds nothing to the settle signal")
        for activates in [true, false] {
            applied = []
            let scripted = HubLaunchGate(scripted: true, activates: activates) { applied.append($0) }
            scripted.releaseOnSettle(nil)?()
            scripted.release("a request asked for the hub")
            XCTAssertEqual(applied, [.prohibited], "a snapshot or bench run must never become active")
        }
    }

    /// The real policy, in this test process: while the gate holds, the launch's own `makeKeyAndOrderFront` still
    /// orders the window in, and the app is not active. The window is invisible and far off every screen.
    func testWhileTheGateHoldsTheWindowIsOrderedInAndTheAppIsNotActive() {
        let app = NSApplication.shared
        let before = app.activationPolicy()
        defer { _ = app.setActivationPolicy(before) }
        let gate = HubLaunchGate(scripted: false, activates: false)
        XCTAssertTrue(gate.holding)
        XCTAssertEqual(app.activationPolicy(), .prohibited)
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 240, height: 160), styleMask: [.titled],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        defer { window.orderOut(nil); window.close() }
        window.makeKeyAndOrderFront(nil)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertTrue(window.isVisible, "a held launch still shows its window")
        XCTAssertFalse(app.isActive, "a held launch is not the active app")
        XCTAssertEqual(app.activationPolicy(), .prohibited)
    }
}
