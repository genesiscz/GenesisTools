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

    func testTheImageOfAnAbandonedTurnIsNotRead() {
        let inbox = VisionInbox<Int>()
        inbox.cancel(2)
        var reads = 0

        XCTAssertNil(inbox.unlessCancelled(2) { reads += 1 })
        XCTAssertEqual(reads, 0)
        XCTAssertNotNil(inbox.unlessCancelled(3) { reads += 1 })
        XCTAssertNotNil(inbox.unlessCancelled(nil) { reads += 1 })
        XCTAssertEqual(reads, 2)
    }

    func testARetryNeverTakesTheSessionsOfTheFirstAttempt() throws {
        let inbox = VisionInbox<Int>()
        let asked = Asked()
        var made = 0

        let answer = try inbox.ask(1, sessions: { retry in
            made += 1
            return "\(made) \(retry)"
        }, operation: { session in
            if asked.add(session) == 1 { throw CancellationError() }
            return "ok"
        })

        XCTAssertEqual(answer, "ok")
        XCTAssertEqual(asked.sessions, ["1 false", "2 true"])
    }

    private final class Asked: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: [String] = []
        var sessions: [String] { lock.withLock { stored } }
        func add(_ session: String) -> Int { lock.withLock { stored.append(session); return stored.count } }
    }

    private final class Started: @unchecked Sendable {
        private let lock = NSLock()
        private var stored = false
        var value: Bool { lock.withLock { stored } }
        func set() { lock.withLock { stored = true } }
    }
}
