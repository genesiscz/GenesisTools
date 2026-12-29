import XCTest
@testable import GenesisKit

/// The arithmetic of a bench report: percentiles, the frame limits and a skipped group.
@MainActor
final class BenchReportTests: XCTestCase {
    func testARunWithoutItsReportDoesNotSucceed() {
        let nowhere = URL(fileURLWithPath: "/dev/null/report.json")
        XCTAssertFalse(BenchRun.write(BenchReport(partial: false, date: "", info: [:], scenarios: []), to: nowhere))
        XCTAssertEqual(BenchRun.exitCode(isWritten: false, outOfTime: false), 74)
        XCTAssertEqual(BenchRun.exitCode(isWritten: true, outOfTime: true), 3)
    }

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

    func testALongPassNamesItsStepItsWaitAndWhatItDrew() async throws {
        let wasOn = RenderProbe.enabled
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = wasOn }
        let scenario = BenchScenario(name: "open")
        await scenario.step(delay: 0) {}
        await scenario.step(delay: 0) {
            RenderProbe.hit("bench.test.body")
            // A wait computes nothing: it is a pause for a person, and no work of ours.
            Thread.sleep(forTimeInterval: 0.05)
        }
        let entry = try XCTUnwrap(scenario.entries().first), worst = try XCTUnwrap(entry.worst?.first)
        XCTAssertEqual(worst.step, 1)
        XCTAssertGreaterThanOrEqual(worst.pass.ms, 50)
        XCTAssertLessThan(worst.pass.cpuMs, 25)
        XCTAssertEqual(worst.pass.bodies["bench.test.body"], 1)
        XCTAssertGreaterThanOrEqual(try XCTUnwrap(entry.passMs).max, 50)
        XCTAssertLessThan(try XCTUnwrap(entry.passCpuMs).max, 25)
    }
}
