import XCTest
@testable import GenesisKit

final class UsageRunsTests: XCTestCase {
    private func sum(_ calls: Int, tokens: Int, list: Double = 0, paid: Double = 0, ms: Int = 0, timed: Int = 0) -> String {
        """
        "calls":\(calls),"failed":0,"unpriced":0,"ms":\(ms),"timed":\(timed),"listUsd":\(list),"paidUsd":\(paid),
        "tokens":{"input":\(tokens),"output":0,"cacheRead":0,"cacheWrite":0}
        """
    }

    private func data(cells: [String]) throws -> AiUsageData {
        let json = """
        {"window":{"from":"a","to":"b","tz":"Europe/Prague","label":"Last 7 days","grain":"day",
         "buckets":["2026-03-01","2026-03-02"]},"pauses":[],"held":[],
         "sources":[{"id":"mail","kind":"integration","title":"Mail"},{"id":"claude","kind":"agent","title":"Claude"}],
         "accounts":[{"id":"a1","name":"work","provider":"anthropic-sub","costs":"plan"},
                     {"id":"a2","name":"work","provider":"openai-sub","costs":"plan"}],
         "cells":[\(cells.joined(separator: ","))],"runs":[],"matching":0,"next":null,"notes":[]}
        """
        return try JSONDecoder().decode(AiUsageData.self, from: Data(json.utf8))
    }

    private func cell(_ t: String, _ source: String, _ account: String, model: String, tokens: Int, timed: Int = 0,
                      all: Int = 1) -> String {
        "{\"t\":\"\(t)\",\"source\":\"\(source)\",\"account\":\"\(account)\",\"model\":\"\(model)\","
            + "\"runs\":{\"all\":\(all),\"account\":\(all),\"model\":1,\"both\":1},"
            + sum(1, tokens: tokens, list: 1, ms: timed > 0 ? 5000 : 0, timed: timed) + "}"
    }

    func testTheGeneratedAnswerOfTheServiceReadsAsOurTypes() throws {
        let json = """
        {"status":"ran","via":"test","skipped":[],"value":{"v":1,"verb":"aiUsage","ok":true,"diagnostics":[],"next":[],
         "data":{"window":{"from":"a","to":"b","tz":"Europe/Prague","label":"Last 24 hours","grain":"hour","buckets":[]},
          "pauses":[],"held":[{"integration":"mail","label":"Mail","until":"2026-03-02T17:14:00.000Z"}],"sources":[],
          "accounts":[],"cells":[],"matching":1,"next":null,"notes":["A note."],
          "runs":[{"id":"r1","at":"a","endedAt":"b","source":"mail","about":"It read mail.",
           "startedBy":"You, in the hub","reads":"12 mails","accounts":[],"models":[],
           "outcome":"done","why":null,"itemCount":1,"session":null,"calls":1,"failed":0,"unpriced":0,"ms":0,"timed":0,
           "listUsd":0,"paidUsd":0,"tokens":{"input":1,"output":2,"cacheRead":3,"cacheWrite":4},
           "items":[{"id":"w_1","title":"Book the room","project":"work","state":"spotted","unaccepted":true}]}]}}}
        """
        let generated = try JSONDecoder().decode(WorkAiUsageResult.self, from: Data(json.utf8))
        let data = try AiRunsService.data(from: generated)
        XCTAssertEqual(data.runs.first?.sum.tokens.total, 10)
        XCTAssertEqual(data.runs.first?.startedBy, "You, in the hub")
        XCTAssertEqual(data.runs.first?.reads, "12 mails")
        XCTAssertEqual(data.runs.first?.items.first?.unaccepted, true)
        XCTAssertEqual(data.held.first?.integration, "mail")
        XCTAssertNil(data.next)
    }

    func testTheHeadingOfAWindowReadsAsWords() {
        XCTAssertEqual(UsageRange.allCases.map { UsageRange.heading(windowLabel: "since \($0.rawValue)") },
                       ["Last 6 hours", "Last 24 hours", "Last 7 days", "Last 30 days"])
        XCTAssertEqual(UsageRange.heading(windowLabel: "since 2026-12-01 until 2026-12-05"), "since 2026-12-01 until 2026-12-05")
    }

    func testFiltersSumTheCellsAndARankedListKeepsItsOwnDimension() throws {
        let data = try data(cells: [
            cell("2026-03-01", "mail", "a1", model: "m1", tokens: 100),
            cell("2026-03-02", "claude", "a2", model: "m2", tokens: 300, timed: 1),
        ])
        let summary = AiUsageSummary(data: data, filter: AiUsageFilter(account: "a2"), measure: .tokens, split: .account)
        XCTAssertEqual(summary.totals.sum.tokens.total, 300)
        XCTAssertEqual(summary.totals.runs, 1)
        XCTAssertEqual(summary.accounts.map(\.id), ["a2", "a1"], "the account list stays whole")
        XCTAssertEqual(summary.accounts.first?.name, "work (openai-sub)")
        XCTAssertEqual(summary.sources.map(\.id), ["claude"])
        XCTAssertEqual(summary.chart.series, ["work (openai-sub)"])
        let agents = AiUsageSummary(data: data, filter: AiUsageFilter(kind: "integration"), measure: .tokens, split: .source)
        XCTAssertEqual(agents.totals.sum.tokens.total, 100)
        XCTAssertEqual(AiUsageText.time(agents.totals.sum), "-", "no call said its time")
        XCTAssertEqual(AiUsageText.time(summary.totals.sum), "5s")
    }

    func testARunWithTwoModelsCountsOnceInTheWholeAndUnderEachPickedModel() throws {
        let data = try data(cells: [
            cell("2026-03-01", "mail", "a1", model: "m1", tokens: 100),
            cell("2026-03-01", "mail", "a1", model: "m2", tokens: 50, all: 0),
        ])
        func runs(_ filter: AiUsageFilter) -> AiUsageSummary {
            AiUsageSummary(data: data, filter: filter, measure: .runs, split: .model)
        }
        XCTAssertEqual(runs(AiUsageFilter()).totals.runs, 1)
        XCTAssertEqual(runs(AiUsageFilter(model: "m1")).totals.runs, 1)
        XCTAssertEqual(runs(AiUsageFilter(model: "m2")).totals.runs, 1)
        XCTAssertEqual(runs(AiUsageFilter()).models.map(\.totals.runs), [1, 1], "each row shows what a pick of it shows")
        XCTAssertEqual(runs(AiUsageFilter()).accounts.map(\.totals.runs), [1])
    }

    func testAChartOfRunsCountsUnderEachModelAndSaysThatThePartsOverlap() throws {
        let data = try data(cells: [
            cell("2026-03-01", "mail", "a1", model: "m1", tokens: 100),
            cell("2026-03-01", "mail", "a1", model: "m2", tokens: 50, all: 0),
        ])
        let chart = AiUsageSummary(data: data, filter: AiUsageFilter(), measure: .runs, split: .model).chart
        XCTAssertEqual(chart.parts.map(\.value), [1, 1])
        XCTAssertTrue(chart.overlaps)
        XCTAssertFalse(AiUsageSummary(data: data, filter: AiUsageFilter(), measure: .tokens, split: .model).chart.overlaps)
    }

    func testAModelNamedOtherStaysApartFromTheRest() throws {
        let cells = (1...8).map { cell("2026-03-01", "mail", "a1", model: $0 == 8 ? "Other" : "m\($0)", tokens: $0 * 10) }
        let chart = AiUsageSummary(data: try data(cells: cells), filter: AiUsageFilter(), measure: .tokens, split: .model).chart
        XCTAssertEqual(chart.series.count, 8)
        XCTAssertEqual(Set(chart.series).count, 8)
        XCTAssertEqual(chart.parts.first { $0.series == "Other" }?.value, 80)
        XCTAssertEqual(chart.parts.first { $0.series == AiUsageChart.other }?.value, 10)
    }

    func testTheChartKeepsSevenNamesAndStacksTheRestAsOther() throws {
        let cells = (1...10).map { cell("2026-03-01", "mail", "a1", model: "m\($0)", tokens: $0 * 10) }
        let summary = AiUsageSummary(data: try data(cells: cells), filter: AiUsageFilter(), measure: .tokens, split: .model)
        XCTAssertEqual(summary.chart.series, ["m10", "m9", "m8", "m7", "m6", "m5", "m4", AiUsageChart.other])
        XCTAssertEqual(summary.chart.parts.first { $0.series == AiUsageChart.other }?.value, 60)
        XCTAssertEqual(Set(summary.chart.colorSlots.values).count, 7)
        XCTAssertNil(summary.chart.colorSlots[AiUsageChart.other])
        XCTAssertEqual(AiUsageChart.colorSlots(["m4"])["m4"], AiUsageChart.colorSlots(["m4", "zz"])["m4"])
    }

    func testThePriceWordsKeepPaidAndListApart() {
        XCTAssertEqual(AiUsageText.price(AiSum(calls: 2, listUsd: 0.5, paidUsd: 0.2), costs: "money"),
                       "\(UsageFormat.usd(0.2)) paid + \(UsageFormat.usd(0.5)) at list price")
        XCTAssertEqual(AiUsageText.price(AiSum(calls: 2, unpriced: 2), costs: "plan"), "no price known")
    }
}
