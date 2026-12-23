import XCTest
@testable import SnapshotSupport

final class LostReplyTests: XCTestCase {
    private final class Counter: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        func next() -> Int {
            lock.withLock {
                count += 1
                return count
            }
        }
        var asked: Int { lock.withLock { count } }
    }

    func testALostRequestIsAskedAgain() {
        let counter = Counter()
        let value: String? = askAgain(limits: [0.05, 2]) {
            guard counter.next() > 1 else {
                Thread.sleep(forTimeInterval: 0.5)
                return "late"
            }
            return "second"
        }
        XCTAssertEqual(value, "second")
        XCTAssertEqual(counter.asked, 2)
    }

    func testAnAnswerThatSaysNoIsNotAskedAgain() {
        let counter = Counter()
        let value: String? = askAgain(limits: [2, 2]) {
            _ = counter.next()
            return nil
        }
        XCTAssertNil(value)
        XCTAssertEqual(counter.asked, 1)
    }

    func testRequestsThatNeverCameBackStopNewOnesUntilTheyDo() {
        let counter = Counter()
        let unanswered = UnansweredRequests(limit: 2)
        let hung = DispatchSemaphore(value: 0)
        let ended = DispatchSemaphore(value: 0)
        let stall: () -> String? = {
            _ = counter.next()
            _ = hung.wait(timeout: .now() + 30)
            ended.signal()
            return "late"
        }
        XCTAssertNil(askAgain(limits: [0.02, 0.02, 0.02], unanswered: unanswered, stall))
        XCTAssertNil(askAgain(limits: [0.02], unanswered: unanswered, stall))
        XCTAssertEqual(counter.asked, 2)
        hung.signal()
        hung.signal()
        XCTAssertEqual(ended.wait(timeout: .now() + 2), .success)
        XCTAssertEqual(ended.wait(timeout: .now() + 2), .success)
        // A request gives its place back just after it returns.
        let deadline = Date().addingTimeInterval(2)
        var value: String?
        while value == nil, Date() < deadline {
            value = askAgain(limits: [1], unanswered: unanswered) { "answered" }
        }
        XCTAssertEqual(value, "answered")
    }

    func testAServiceThatNeverAnswersEndsAfterTheLimits() {
        let start = Date()
        let value: String? = askAgain(limits: [0.05, 0.05]) {
            Thread.sleep(forTimeInterval: 1)
            return "late"
        }
        XCTAssertNil(value)
        XCTAssertLessThan(Date().timeIntervalSince(start), 0.8)
    }
}
