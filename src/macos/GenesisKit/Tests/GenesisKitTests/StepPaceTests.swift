import XCTest
@testable import GenesisKitBase

final class StepPaceTests: XCTestCase {
    @MainActor
    override func setUp() async throws { StepPace.isOn = true }

    @MainActor
    override func tearDown() async throws { StepPace.isOn = false }

    @MainActor
    func testAMovementIsToldByTheGapsBetweenItsSteps() throws {
        for (index, at) in [0.0, 0.01, 0.02, 0.06].enumerated() {
            StepPace.step("test.drag", now: 1000 + at)
            XCTAssertNil(StepPace.end("test.other"), "step \(index) belongs to its own movement")
        }
        XCTAssertEqual(StepPace.end("test.drag"), "test.drag: 4 steps in 0.1 s, step gap p50 10 p95 40 max 40 ms, 1 over 33 ms")
        XCTAssertNil(StepPace.end("test.drag"), "a movement ends once")
    }

    /// A gesture that the system takes away never says that it ended, and the pause after it is no slow step.
    @MainActor
    func testTheNextMovementStartsAnew() {
        StepPace.step("test.scrub", now: 1000)
        StepPace.step("test.scrub", now: 1000.01)
        StepPace.step("test.scrub", now: 1005)
        StepPace.step("test.scrub", now: 1005.02)
        XCTAssertEqual(StepPace.end("test.scrub"), "test.scrub: 2 steps in 0.0 s, step gap p50 20 p95 20 max 20 ms, 0 over 33 ms")
    }
}
