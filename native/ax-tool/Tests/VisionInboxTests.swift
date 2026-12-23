import Foundation
import SnapshotSupport
import XCTest

final class VisionInboxTests: XCTestCase {
    func testARequestWithoutATurnAndTurnZeroRun() throws {
        let inbox = VisionInbox<Int>()

        XCTAssertEqual(try inbox.run(nil) { "a" }, "a")
        XCTAssertEqual(try inbox.run(0) { "b" }, "b")
        inbox.cancel(3)
        XCTAssertEqual(try inbox.run(nil) { "c" }, "c")
    }

    func testRequestsThatWaitAreAnsweredAfterTheEndOfInput() throws {
        let inbox = VisionInbox<Int>()
        inbox.push(1)
        inbox.close()

        XCTAssertEqual(inbox.next(), 1)
        XCTAssertEqual(try inbox.run(1) { try await Task.sleep(for: .milliseconds(20)); return "a" }, "a")
        XCTAssertNil(inbox.next())
    }

    func testAnAbandonedTurnNeverStarts() throws {
        let inbox = VisionInbox<Int>()
        inbox.cancel(2)
        let started = Started()

        XCTAssertNil(try inbox.run(2) { started.set(); return "late" })
        Thread.sleep(forTimeInterval: 0.05)
        XCTAssertFalse(started.value)
    }

    private final class Started: @unchecked Sendable {
        private let lock = NSLock()
        private var stored = false
        var value: Bool { lock.withLock { stored } }
        func set() { lock.withLock { stored = true } }
    }
}
