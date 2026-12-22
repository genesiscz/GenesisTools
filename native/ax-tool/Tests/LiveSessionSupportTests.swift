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
}
