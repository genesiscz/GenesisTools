import AppKit
import SwiftUI
import XCTest
@testable import GenesisKit

/// A dense list's row is live (a real `Button`) only under the pointer. A pointer that was already on the row when the
/// list opened, scrolled or refreshed sends no hover event, so the row stays at rest: its click must still act.
final class LiveRowTests: XCTestCase {
    @MainActor
    func testARestingRowTakesAClickWithNoHoverBeforeIt() {
        XCTAssertEqual(clicks(live: true), 1, "the harness's click reaches a live row's button (the positive control)")
        XCTAssertEqual(clicks(live: false), 1, "a click on a row that never saw a hover event did nothing")
    }

    /// Martin, 2026-12-19: an open decision card cut its question at four lines and nothing showed the rest. A folded
    /// title inside a row offers Show all; its click opens the whole text and leaves the row alone.
    @MainActor
    func testShowAllInsideARowOpensTheWholeTitleAndDoesNotToggleTheRow() {
        let question = Array(repeating: "Today: the application names the developer and nobody outside can read the code.",
                             count: 6).joined(separator: " ")
        var toggles = 0
        let row = VStack(alignment: .leading) {
            WidgetFoldedText(text: Text(question), lines: 2).font(.system(size: 12.5))
        }
        .frame(width: 260, alignment: .leading)
        .rowButton { toggles += 1 }
        .liveRow(selected: true)
        let host = NSHostingView(rootView: row)
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 260, height: 600), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.alphaValue = 0
        window.level = NSWindow.Level(rawValue: -1000)
        window.contentView = NSView(frame: NSRect(x: 0, y: 0, width: 260, height: 600))
        window.contentView?.addSubview(host)
        window.orderFrontRegardless()
        defer { window.orderOut(nil) }
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        let folded = host.fittingSize.height
        XCTAssertLessThan(folded, 70, "two lines and the Show all button")

        func click(_ point: CGPoint) {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                window.sendEvent(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                                                    timestamp: ProcessInfo.processInfo.systemUptime,
                                                    windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                                    clickCount: 1, pressure: 1)!)
            }
            RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        }

        // The button is the bottom line of the host; window points count from the bottom.
        click(CGPoint(x: 20, y: 8))
        XCTAssertEqual(toggles, 0, "Show all toggled the row it sits in")
        let opened = host.fittingSize.height
        XCTAssertGreaterThan(opened, folded + 40, "Show all did not open the whole question (\(folded) -> \(opened))")

        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        click(CGPoint(x: 200, y: host.frame.height - 6))
        XCTAssertEqual(toggles, 1, "a click on the text still toggles the row (the positive control)")
    }

    /// One synthetic click on a row hosted in a window that is never ordered front; `live` keeps the row live.
    @MainActor
    private func clicks(live: Bool) -> Int {
        var clicks = 0
        let row = Text("Decision 3: Bump next anyway?")
            .frame(width: 240, height: 40)
            .rowButton { clicks += 1 }
            .liveRow(selected: live)
        let host = NSHostingView(rootView: row)
        host.frame = NSRect(x: 0, y: 0, width: 240, height: 40)
        // Shown, as SwiftUI needs for a click, but invisible and under every window (GrowingTextEditorTests does the
        // same); it is never made key, so it takes no focus from the user.
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.alphaValue = 0
        window.level = NSWindow.Level(rawValue: -1000)
        window.contentView = host
        window.orderFrontRegardless()
        defer { window.orderOut(nil) }
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))

        func event(_ type: NSEvent.EventType) -> NSEvent {
            NSEvent.mouseEvent(with: type, location: CGPoint(x: 120, y: 20), modifierFlags: [],
                               timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                               context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
        }

        window.sendEvent(event(.leftMouseDown))
        window.sendEvent(event(.leftMouseUp))
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        return clicks
    }
}
