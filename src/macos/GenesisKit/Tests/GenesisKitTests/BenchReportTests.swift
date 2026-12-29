import XCTest
@testable import GenesisKit

/// The arithmetic of a bench report: percentiles, the frame limits and a skipped group.
@MainActor
final class BenchReportTests: XCTestCase {
    func testStatsOfStepsNamesPercentilesAndFramesOver() {
        let stats = BenchStats.of([1, 2, 3, 4, 17, 34, 101, 5, 6, 7])
        XCTAssertEqual(stats.p50, 6)
        XCTAssertEqual(stats.p95, 101)
        XCTAssertEqual(stats.max, 101)
        XCTAssertEqual(stats.sum, 180)
        XCTAssertEqual([stats.over16, stats.over33, stats.over100], [3, 2, 1])
    }

    func testNoStepsIsZeroAndNeverACrash() {
        XCTAssertEqual(BenchStats.of([]), BenchStats(p50: 0, p95: 0, max: 0, sum: 0, over16: 0, over33: 0, over100: 0))
    }

    func testAScenarioWithNothingToDoIsSkippedWithItsReason() async {
        let scenario = BenchScenario(name: "drag")
        await scenario.step("stage", delay: 0) {}
        scenario.skip("no block that moves", group: "timeline")
        let entries = scenario.entries()
        XCTAssertEqual(entries.map(\.name), ["drag.stage", "drag.timeline"])
        XCTAssertEqual(entries[0].steps, 1)
        XCTAssertNil(entries[0].skipped)
        XCTAssertEqual(entries[1].skipped, "no block that moves")
        XCTAssertNil(entries[1].busyMs)
    }
}
