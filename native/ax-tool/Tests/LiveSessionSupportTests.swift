import AppKit
import SnapshotSupport
import XCTest
@testable import ax_tool

final class LiveSessionSupportTests: XCTestCase {
    func testARetainedValueReadGetsOnlyTheTimeThatIsLeft() {
        var clock = 100.0
        var timeouts: [Float] = []
        pollWhileUnchanged(milliseconds: 40, now: { clock }, interrupted: { false }, unchanged: { timeout in
            timeouts.append(timeout)
            clock += 0.01
            return timeouts.count < 2
        }, signalled: { milliseconds in
            clock += Double(milliseconds) / 1000
            return false
        })
        XCTAssertEqual(timeouts.count, 2)
        XCTAssertEqual(timeouts[0], 0.04, accuracy: 0.0005)
        XCTAssertEqual(timeouts[1], 0.014, accuracy: 0.0005)
    }

    func testAnExpiredLifetimeWaitsForTheRunningRequest() {
        var exits = 0
        let shutdown = LiveShutdown(exit: { exits += 1 })
        XCTAssertTrue(shutdown.begin())
        shutdown.expire()
        XCTAssertEqual(exits, 0, "a mouse-down may be waiting for its mouse-up")
        XCTAssertFalse(shutdown.stopRequested)
        shutdown.end()
        XCTAssertEqual(exits, 1)
        XCTAssertFalse(shutdown.begin())
    }

    func testACancelledCallerStopsTheRunningRequestAndAnIdleProcessEndsAtOnce() {
        var exits = 0
        let running = LiveShutdown(exit: { exits += 1 })
        XCTAssertTrue(running.begin())
        running.cancel()
        XCTAssertTrue(running.stopRequested)
        XCTAssertEqual(exits, 0)
        running.end()
        XCTAssertEqual(exits, 1)

        let idle = LiveShutdown(exit: { exits += 1 })
        idle.cancel()
        XCTAssertEqual(exits, 2)
    }

    func testALiveOcrReadOfACaptureWithNoGrayscaleCopyReadsTheWholeRegion() throws {
        let context = try XCTUnwrap(CGContext(data: nil, width: 64, height: 32, bitsPerComponent: 8, bytesPerRow: 64 * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 64, height: 32))
        let image = try XCTUnwrap(context.makeImage())
        let cache = LiveOcrCache()
        let options = VisualPerceptionOptions(ocr: true, liveCache: cache, crop: nil, width: nil, reusePath: nil)

        let result = try visualPerception(image: image, png: Data([0]), gray: nil, pid: 1, launch: 1, windowID: 1,
            bounds: CGRect(x: 0, y: 0, width: 64, height: 32), capturedAt: 0, options: options, privateFrames: [])

        XCTAssertEqual(result.1["method"] as? String, "vision-ocr")
        XCTAssertNil(result.1["ocrReuse"])
    }

    func testATapNamesWhatItDoesAndWhatItExpects() throws {
        let press = try XCTUnwrap(TapRequest(["3", "--role", "AXButton", "--label", "Save", "--identifier", ""]))
        XCTAssertEqual(press.index, 3)
        XCTAssertEqual(press.effect, .perform("AXPress"))
        XCTAssertEqual(TapRequest(["0", "--role", "AXSlider", "--ax-action", "AXIncrement"])?.effect, .perform("AXIncrement"))
        XCTAssertEqual(TapRequest(["0", "--role", "AXTextField", "--value", ""])?.effect, .write(""))
        XCTAssertEqual(TapRequest(["0", "--role", "AXTextField", "--value", "--label"])?.effect, .write("--label"))
    }

    func testATapWithDoubtfulArgumentsIsNoTap() {
        for argv in [[], ["x", "--role", "AXButton"], ["-1", "--role", "AXButton"], ["1"], ["1", "--label", "Save"],
                     ["1", "--role"], ["1", "--role", "AXButton", "--role", "AXLink"], ["1", "--role", "AXButton", "--force", "1"],
                     ["1", "--role", "AXButton", "--value", "a", "--ax-action", "AXPress"]] {
            XCTAssertNil(TapRequest(argv), "\(argv)")
        }
    }

    func testATapIdentityUsesTheLabelTheCallerWasShown() throws {
        func label(_ row: [String: Any]) -> String { TapIdentity(row: row).label }
        XCTAssertEqual(label(["role": "AXButton", "AXTitle": "Save", "AXDescription": "Save it"]), "Save")
        XCTAssertEqual(label(["role": "AXButton", "AXTitle": "", "AXDescription": "Save it"]), "Save it")
        XCTAssertEqual(label(["role": "AXButton", "AXIdentifier": "save"]), "save")
        XCTAssertEqual(label(["role": "AXStaticText", "AXValue": "3 rows"]), "3 rows")
        XCTAssertEqual(label(["role": "AXTextField", "AXValue": "secret"]), "AXTextField")

        let observed = TapIdentity(row: ["role": "AXButton", "AXTitle": "Save", "AXIdentifier": "save"])
        XCTAssertTrue(try XCTUnwrap(TapRequest(["1", "--role", "AXButton", "--label", "Save"])).names(observed))
        XCTAssertFalse(try XCTUnwrap(TapRequest(["1", "--role", "AXButton", "--label", "Delete"])).names(observed))
        XCTAssertFalse(try XCTUnwrap(TapRequest(["1", "--role", "AXLink", "--label", "Save"])).names(observed))
        XCTAssertFalse(try XCTUnwrap(TapRequest(["1", "--role", "AXButton", "--identifier", "other"])).names(observed))
    }

    func testASecureSubroleHidesTheTypedText() {
        ActionCursor.describe(role: "AXTextField", subrole: "AXSecureTextField", name: "Password", pid: getpid())
        XCTAssertTrue(ActionCursor.targetSecure)
        ActionCursor.describe(role: "AXTextField", name: "Name", pid: getpid())
        XCTAssertFalse(ActionCursor.targetSecure)
    }

    /// Without `afterDispatch` this ends the process, which is the failure the caller then reads.
    func testARequiredFeedbackThatFailsAfterTheActIsReportedAndEndsNothing() {
        let before = ProcessInfo.processInfo.environment["GENESIS_CONTROL_CURSOR_WAIT"]
        setenv("GENESIS_CONTROL_CURSOR_WAIT", "required", 1)
        defer {
            if let before { setenv("GENESIS_CONTROL_CURSOR_WAIT", before, 1) } else { unsetenv("GENESIS_CONTROL_CURSOR_WAIT") }
        }
        // No point is given, so nothing is drawn on the screen.
        let failure = ActionCursor.emit("press", point: nil, afterDispatch: true)
        XCTAssertEqual(failure?.hasSuffix("the input was already sent"), true)
    }
}
