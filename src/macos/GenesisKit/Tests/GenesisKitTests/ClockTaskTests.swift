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
