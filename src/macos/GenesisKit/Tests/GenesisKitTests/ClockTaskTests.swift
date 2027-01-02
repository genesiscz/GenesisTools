import AppKit
import Observation
import SwiftUI
import XCTest
@testable import GenesisKitEditing

final class ClockTaskTests: XCTestCase {
    @Observable
    final class Clock { var second = 0.0 }

    final class Counts { var bodies = 0, seen: [Double] = [] }

    private struct Page: View {
        let clock: Clock
        let counts: Counts

        var body: some View {
            let _ = counts.bodies += 1
            Text(verbatim: "A page").frame(width: 100, height: 40).clockTask({ clock.second }) { counts.seen.append(clock.second) }
        }
    }

    private struct Seconds: View {
        let clock: Clock
        let counts: Counts

        var body: some View {
            ClockReader({ Int(clock.second) }) { second in
                let _ = counts.bodies += 1
                Text(verbatim: "\(second)").frame(width: 100, height: 40)
            }
        }
    }

    @MainActor
    func testAStoppedWatchLetsItsClosuresGo() {
        final class Owner {}
        let watch = ClockWatch<Int>()
        weak var held: Owner?
        do {
            let owner = Owner()
            held = owner
            watch.took = { _ in _ = owner }
            watch.follow { _ = owner; return 1 }
        }
        XCTAssertNotNil(held)
        watch.stop()
        XCTAssertNil(held)
    }

    /// Thirty steps inside one second draw nothing, and the next second is drawn.
    @MainActor
    func testAReaderDrawsOnlyWhenItsValueDiffers() async throws {
        let clock = Clock(), counts = Counts()
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 100, height: 40), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = NSHostingView(rootView: Seconds(clock: clock, counts: counts))
        window.orderBack(nil)
        defer { window.close() }
        try await Task.sleep(for: .milliseconds(200))
        // The first body reads the clock itself, so the first step after it draws once more.
        clock.second = 0.001
        try await Task.sleep(for: .milliseconds(100))
        let drawn = counts.bodies
        for step in 1...30 {
            clock.second = Double(step) / 100
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertEqual(counts.bodies, drawn)
        clock.second = 1
        for _ in 0..<200 where counts.bodies == drawn { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertGreaterThan(counts.bodies, drawn)
    }

    /// The page acts on every step of the clock and is drawn once.
    @MainActor
    func testAPageFollowsTheClockWithoutBeingDrawnAgain() async throws {
        let clock = Clock(), counts = Counts()
        let window = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 100, height: 40), styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = NSHostingView(rootView: Page(clock: clock, counts: counts))
        window.orderBack(nil)
        defer { window.close() }
        func until(_ count: Int) async throws {
            for _ in 0..<200 where counts.seen.count < count { try await Task.sleep(for: .milliseconds(10)) }
        }
        try await until(1)
        let drawn = counts.bodies
        for step in 1...5 {
            clock.second = Double(step)
            try await until(step + 1)
        }
        XCTAssertEqual(counts.seen, [0, 1, 2, 3, 4, 5])
        XCTAssertEqual(counts.bodies, drawn, "the page reads no clock")
    }
}
