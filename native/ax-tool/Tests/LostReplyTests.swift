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
