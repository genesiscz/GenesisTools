import GenesisKitTestSupport
import os
import SwiftUI
import Vision
import XCTest
@testable import GenesisKit
@testable import GenesisToolsHost
@testable import GenesisToolsHub

/// The Usage mode's request flags and places, the spend bars, and the forecast chip keyed by provider and account.
final class HubUsageTests: XCTestCase {
    func testUsageFlagsOpenTheModeAndNameABadSection() {
        let request = HubRequest(["--usage-section", "spend"])
        XCTAssertEqual(request.launchMode, .usage)
        XCTAssertTrue(request.snapshotLoads.contains("usage"))
        XCTAssertEqual(HubRequest(["--usage-account", "work", "--usage-account", "acc_side"]).usageAccounts, ["work", "acc_side"])
        XCTAssertEqual(HubRequest(["--usage-section", "nope"]).problems.count, 1)
    }

    func testAUsagePlaceReopensItsSection() {
        let place = HubPlace(mode: "usage", selection: "attribution", tab: nil)
        XCTAssertEqual(place.arguments, ["--mode", "usage", "--usage-section", "attribution"])
    }

    func testASavedSessionAnalysisReopensThatSession() {
        let selection = HubUsagePlace(section: .session, session: HubUsageSessionRef(id: "s-1", harness: "codex")).selection
        XCTAssertEqual(HubPlace(mode: "usage", selection: selection, tab: nil).arguments,
                       ["--mode", "usage", "--usage-session", "s-1", "--usage-harness", "codex"])
        XCTAssertEqual(HubUsagePlace(selection: selection)?.session, HubUsageSessionRef(id: "s-1", harness: "codex"))
        XCTAssertEqual(HubUsagePlace(selection: "session:s-2")?.session, HubUsageSessionRef(id: "s-2", harness: nil))
        XCTAssertEqual(HubUsagePlace(section: .limits, session: HubUsageSessionRef(id: "s-1", harness: nil)).selection, "limits")
        XCTAssertNil(HubUsagePlace(selection: "nope"))
        XCTAssertEqual(HubRequest(["--usage-session", "s-1", "--usage-harness", "codex"]).usageHarness, "codex")
    }

    // MARK: - The Tools section

    private struct AskedRuns: Equatable {
        let range: UsageRange
        let filter: AiUsageFilter
        let before: String?
    }

    private static let noDoors = UsageClient { _ in Data("{}".utf8) }

    @MainActor
    func testTheRunsSectionReadsItsDoorPagesAndFiltersAndALinkSelectsTheSource() async throws {
        let args = try XCTUnwrap(HubLink.arguments(fromLink: "genesis-tools://hub?usage-section=calls&usage-tool=clips"))
        let request = HubRequest(args)
        XCTAssertEqual(request.launchMode, .usage)
        XCTAssertTrue(request.problems.isEmpty, "\(request.problems)")
        XCTAssertEqual(HubRequest(["--usage-tool", "clips"]).launchMode, .usage, "a tool alone opens the mode")

        let asked = OSAllocatedUnfairLock(initialState: [AskedRuns]())
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: Self.noDoors,
                                  readRuns: { range, filter, before in
            asked.withLock { $0.append(AskedRuns(range: range, filter: filter, before: before)) }
            return before == nil ? try HubAiRunsFixture.decode(HubAiRunsFixture.data()) : try HubAiRunsFixture.secondPage()
        })
        model.activate()
        model.open(request)
        try await wait { asked.withLock { $0.contains { $0.filter.source != nil } } }
        try await wait { !model.loading.contains(.calls) }
        XCTAssertEqual(model.runs.filter.source, "clips")
        XCTAssertEqual(asked.withLock { $0.last }, AskedRuns(range: .day, filter: AiUsageFilter(source: "clips"), before: nil))
        XCTAssertEqual(model.runs.summary?.totals.sum.paidUsd ?? 0, 1.05, accuracy: 0.0001)

        model.setCallsFilter(AiUsageFilter())
        try await wait { !model.loading.contains(.calls) }
        XCTAssertEqual(model.runs.shownRuns, 4)
        XCTAssertEqual(model.runs.data?.runs.first?.items.map { $0.unaccepted == true }, [false, false, true, false, false])
        model.showMoreRuns()
        try await wait { model.runs.shownRuns == 5 }
        XCTAssertNil(model.runs.next)
        XCTAssertEqual(asked.withLock { $0.last }, AskedRuns(range: .day, filter: AiUsageFilter(), before: "page2"))
        XCTAssertEqual(model.runs.days.flatMap(\.rows).map(\.id), ["r1", "r2", "r3", "r4", "r5"])

        // Reading the first page again keeps the older page.
        model.reload()
        try await wait { !model.loading.contains(.calls) }
        XCTAssertEqual(model.runs.shownRuns, 5)
    }

    func testAnOlderPageIsDroppedWhenAReadOfTheFirstPageMovedTheCursor() throws {
        var runs = AiRunsState()
        let filter = AiUsageFilter()
        _ = runs.apply(try HubAiRunsFixture.decode(HubAiRunsFixture.data()), filter: filter, range: .day)
        _ = runs.apply(try HubAiRunsFixture.decode(HubAiRunsFixture.data(next: "moved")), filter: filter, range: .day)
        runs.appendPage(try HubAiRunsFixture.secondPage(), before: "page2", filter: filter, range: .day)
        XCTAssertEqual(runs.shownRuns, 4)
        XCTAssertEqual(runs.next, "moved")
    }

    func testAnEmptyLastPageEndsThePagesAlsoAfterAnotherRead() throws {
        var runs = AiRunsState()
        let filter = AiUsageFilter()
        _ = runs.apply(try HubAiRunsFixture.decode(HubAiRunsFixture.data()), filter: filter, range: .day)
        var empty = HubAiRunsFixture.data(next: nil)
        empty["runs"] = [[String: Any]]()
        runs.appendPage(try HubAiRunsFixture.decode(empty), before: "page2", filter: filter, range: .day)
        XCTAssertNil(runs.next)
        _ = runs.apply(try HubAiRunsFixture.decode(HubAiRunsFixture.data()), filter: filter, range: .day)
        XCTAssertNil(runs.next)
    }

    func testASourceThatHePicksCancelsTheOneOfALink() throws {
        var runs = AiRunsState()
        runs.pendingTool = "clips"
        runs.setFilter(AiUsageFilter(source: "mail"))
        let chose = runs.apply(try HubAiRunsFixture.decode(HubAiRunsFixture.data()), filter: runs.filter, range: .day)
        XCTAssertFalse(chose)
        XCTAssertEqual(runs.filter.source, "mail")
    }

    @MainActor
    func testReadNowRunsTheReadOfThatIntegrationAndReadsTheSectionAgain() async throws {
        let ran = OSAllocatedUnfairLock(initialState: [String]())
        let reads = OSAllocatedUnfairLock(initialState: 0)
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: Self.noDoors, readRuns: { _, _, _ in
            reads.withLock { $0 += 1 }
            return try HubAiRunsFixture.decode(HubAiRunsFixture.data())
        }, readIntegration: { integration in ran.withLock { $0.append(integration) } })
        model.section = .calls
        model.activate()
        try await wait { model.runs.data != nil }
        model.readNow("mail")
        XCTAssertTrue(model.runs.reading.contains("mail"))
        try await wait { model.runs.reading.isEmpty && reads.withLock { $0 } == 2 }
        XCTAssertEqual(ran.withLock { $0 }, ["mail"])
        XCTAssertEqual(reads.withLock { $0 }, 2)
    }

    @MainActor
    func testAFailedCallsReadStaysInItsSectionAndTheWarningsOfTheOtherSectionsDoNotShowIt() async throws {
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: Self.noDoors, readRuns: { _, _, _ in
            throw AiRunsServiceError(message: "The store refused the read")
        })
        model.section = .calls
        model.activate()
        try await wait { model.errors[.calls] != nil }
        XCTAssertTrue(model.errors[.calls]?.contains("work.aiUsage") == true)
        XCTAssertTrue(model.sectionErrors.isEmpty, "the section draws its own failure")
        XCTAssertTrue(model.warnings.isEmpty)
    }

    /// The narrowest the window gets leaves 520 points beside the rail.
    @MainActor
    func testTheRangesKeepTheirWordsInTheNarrowestHeader() throws {
        // 420 is under that: there the ranges hold only because they never give way.
        for width in [420.0, 520.0] {
            let view = UsageHeaderRow(symbol: "list.bullet.rectangle", title: "AI runs",
                                      subtitle: "Every AI run that worked for you, with its tokens, price, time and result",
                                      range: .constant(UsageRange.day)) {
                Text("read 20 sec. ago").font(.system(size: 11)).lineLimit(1).layoutPriority(-1)
                Color.clear.frame(width: 56, height: 20)
            }
            .padding(.horizontal, 16)
            .frame(width: width, height: 28)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 3
            let image = try XCTUnwrap(renderer.cgImage)
            if let folder = ProcessInfo.processInfo.environment["USAGE_SNAPSHOT_DIR"] {
                let url = URL(fileURLWithPath: folder).appendingPathComponent("hub-usage-header-\(Int(width)).png")
                let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
                CGImageDestinationAddImage(destination, image, nil)
                XCTAssertTrue(CGImageDestinationFinalize(destination))
            }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: image, with: request)
            let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
            for word in ["6 h", "24 h", "7 d", "30 d"] {
                XCTAssertTrue(text.contains(word), "\(word) at \(width): \(text)")
            }
        }
    }

    /// The section as it draws at a narrow and a wide width. `USAGE_SNAPSHOT_DIR=<folder>` also writes the pictures.
    @MainActor
    func testTheRunsSectionDrawsItsPausesFiguresRanksAndLog() async throws {
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: Self.noDoors, readRuns: { _, _, _ in
            try HubAiRunsFixture.decode(HubAiRunsFixture.data())
        })
        model.section = .calls
        model.activate()
        try await wait { model.runs.data != nil }
        for width in [520.0, 980.0] {
            let view = ScrollViewlessHost(width: width) { UsageCallsSection(usage: model) }
            let image = try await view.render()
            if let folder = ProcessInfo.processInfo.environment["USAGE_SNAPSHOT_DIR"] {
                let url = URL(fileURLWithPath: folder).appendingPathComponent("hub-ai-runs-\(Int(width)).png")
                let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
                CGImageDestinationAddImage(destination, image, nil)
                XCTAssertTrue(CGImageDestinationFinalize(destination))
            }
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: image, with: request)
            let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
            for words in ["Mail is waiting since 2 Mar 09:00", "at list price", "Failed calls", "Read now", "By account", "Show more"] {
                XCTAssertTrue(text.contains(words), "\(words) at \(width): \(text)")
            }
        }
    }

    /// Two providers each with an account called "work": the session's provider picks its own windows.
    func testTheForecastChipMatchesProviderAndAccount() throws {
        let json = """
        {"generatedAt":"2026-03-02T15:00:00.000Z","source":null,"accounts":[
          {"provider":"anthropic-sub","account":"work","warning":null,"windows":[
            {"bucket":"seven_day","kind":"weekly","label":"Weekly","utilization":61,"resetsAt":"2026-03-06T15:00:00.000Z","lastSampleAt":"2026-03-02T15:00:00.000Z","samples":4,
             "ratePctPerHour":null,"basis":null,"exhaustAt":null,"minutesToExhaust":null,"beforeReset":false,"projectedAtReset":null,"resetSinceSample":false,"stale":false}]},
          {"provider":"openai-sub","account":"work","warning":null,"windows":[
            {"bucket":"primary","kind":"session","label":"5h","utilization":12,"resetsAt":"2026-03-02T18:00:00.000Z","lastSampleAt":"2026-03-02T15:00:00.000Z","samples":4,
             "ratePctPerHour":null,"basis":null,"exhaustAt":null,"minutesToExhaust":null,"beforeReset":false,"projectedAtReset":null,"resetSinceSample":false,"stale":false}]}]}
        """
        let accounts = try JSONDecoder().decode(HubForecastResult.self, from: Data(json.utf8)).accounts
        XCTAssertEqual(HubForecastStore.match(accounts, provider: "openai-sub", name: "work")?.headline?.bucket, "primary")
        XCTAssertEqual(HubForecastStore.match(accounts, provider: "anthropic-sub", name: "work")?.headline?.bucket, "seven_day")
        XCTAssertNil(HubForecastStore.match(accounts, provider: nil, name: "work"), "an ambiguous name answers nothing")
        XCTAssertEqual(Harness(rawValue: "codex")?.plugin, "openai-sub")
    }

    /// The digest's Usage section as it draws: a forecast row with its cone, then the day's spend and outlook, from
    /// canned doors. `USAGE_SNAPSHOT_DIR=<folder>` also writes the picture there.
    @MainActor
    func testTheDigestUsageSectionDrawsTheConeAndTheDaysSpend() async throws {
        let now = try XCTUnwrap(UsageTime.date("2026-03-02T15:00:00.000Z"))
        let digestJSON = """
        {"schema":"usage.digest@1","generatedAt":"2026-03-02T15:00:00.000Z","selector":{"accounts":[]},"warnings":[],
         "data":{"period":"day","days":["2026-03-01"],"windows":[],"alerts":{"total":2,"byRule":{"threshold":2},"budget":0},
           "spend":{"totalUsd":42.5,"byProvider":[{"provider":"anthropic-sub","usd":42.5}],"byModel":[],"unpriced":0,
             "topSessions":[{"agent":"claude","sessionId":"5e55-alpha","project":"-Users-someone-Projects-Shop","account":null,"costUsd":30,"next":null}]},
           "outlook":[{"account":{"provider":"anthropic-sub","accountId":"acc_work","accountName":"work"},"label":"Weekly",
             "utilization":80,"exhaustAt":"2026-03-03T09:00:00.000Z","resetsAt":"2026-03-04T15:00:00.000Z"}]}}
        """
        let seriesJSON = """
        {"schema":"usage.limits.series@1","generatedAt":"2026-03-02T15:00:00.000Z","selector":{"accounts":[]},"warnings":[],
         "data":{"agg":"raw","stepMs":0,"coverage":[],"events":[],"series":[
          {"provider":"anthropic-sub","accountId":"acc_work","accountName":"work","key":"seven_day","kind":"weekly","scopeModel":null,
           "label":"Weekly","periodMs":604800000,"availability":[],"availableNow":"limited",
           "points":[{"t":"2026-03-02T10:00:00.000Z","v":60,"severity":"ok"},{"t":"2026-03-02T14:00:00.000Z","v":78,"severity":"warning"}],
           "resets":[],"current":{"utilization":80,"resetsAt":"2026-03-04T15:00:00.000Z","severity":"warning","fetchedAt":"2026-03-02T15:00:00.000Z"},
           "forecast":{"bucket":"seven_day","kind":"weekly","label":"Weekly","utilization":80,"resetsAt":"2026-03-04T15:00:00.000Z",
             "lastSampleAt":"2026-03-02T14:00:00.000Z","samples":6,"ratePctPerHour":4,"basis":"active","exhaustAt":"2026-03-03T09:00:00.000Z",
             "minutesToExhaust":300,"beforeReset":true,"projectedAtReset":180,"resetSinceSample":false,"stale":false,
             "paceBand":{"lowPctPerHour":2,"highPctPerHour":6},"safePctPerHour":0.4}}]}}
        """
        let store = HubUsageDigestStore(client: UsageClient { argv in
            Data((argv.contains("digest") ? digestJSON : seriesJSON).utf8)
        })
        store.load(day: "2026-03-01")
        for _ in 0..<200 where store.digest == nil { try await Task.sleep(nanoseconds: 10_000_000) }
        let lane = try XCTUnwrap(store.lane(provider: "anthropic-sub", account: "work", bucket: "seven_day"))
        XCTAssertNotNil(lane.forecast?.outSpan)

        let (work, _) = try absentAccounts()
        let view = VStack(alignment: .leading, spacing: 10) {
            HubForecastRow(entry: work, cone: lane, now: now)
            HubUsageDigestSummary(store: store) { _, _ in }
        }
        .frame(width: 640)
        .padding(12)
        .background(Color.black)
        .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        if let folder = ProcessInfo.processInfo.environment["USAGE_SNAPSHOT_DIR"] {
            let url = URL(fileURLWithPath: folder).appendingPathComponent("hub-digest-usage-section.png")
            let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            XCTAssertTrue(CGImageDestinationFinalize(destination))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        let text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        XCTAssertTrue(text.contains("$42.50"), text)
        XCTAssertTrue(text.contains("Shop"), text)
        XCTAssertTrue(text.contains("runs out"), text)
    }

    /// `work` with a 5h window, `personal` without one (the same shape `HubDailyTests` reads).
    private func absentAccounts() throws -> (work: HubForecastAccount, personal: HubForecastAccount) {
        let json = """
        {"generatedAt":"2026-03-02T15:00:00.000Z","source":null,"accounts":[
          {"provider":"anthropic-sub","account":"work","warning":null,"absentWindows":[],"windows":[
            {"bucket":"seven_day","kind":"weekly","label":"Weekly","utilization":80,"resetsAt":"2026-03-04T15:00:00.000Z","lastSampleAt":"2026-03-02T14:00:00.000Z","samples":6,
             "ratePctPerHour":4,"basis":"active","exhaustAt":"2026-03-03T09:00:00.000Z","minutesToExhaust":300,"beforeReset":true,"projectedAtReset":180,"resetSinceSample":false,"stale":false}]},
          {"provider":"anthropic-sub","account":"personal","warning":null,"absentWindows":["five_hour"],"windows":[]}]}
        """
        let accounts = try JSONDecoder().decode(HubForecastResult.self, from: Data(json.utf8)).accounts
        return (try XCTUnwrap(accounts.first { $0.account == "work" }), try XCTUnwrap(accounts.first { $0.account == "personal" }))
    }

    // MARK: - Loads that land after their parameters changed

    @MainActor
    private static func scratchPreferences() throws -> UsagePreferences {
        let name = "hub-usage-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        return UsagePreferences(defaults: defaults, notificationNamespace: name, broadcasts: false, observeExternalChanges: false)
    }

    private static func value(after flag: String, in argv: [String]) -> String? {
        argv.firstIndex(of: flag).flatMap { argv.indices.contains($0 + 1) ? argv[$0 + 1] : nil }
    }

    private static func seriesJSON(since: String) -> String {
        """
        {"schema":"usage.limits.series@1","generatedAt":"2026-11-03T10:00:00.000Z",
         "window":{"from":"2026-11-02T10:00:00.000Z","to":"2026-11-03T10:00:00.000Z","tz":"UTC","label":"since \(since)"},
         "selector":{"accounts":[]},"warnings":[],"data":{"agg":"raw","stepMs":0,"series":[],"coverage":[],"events":[]}}
        """
    }

    private static func reportJSON(session: String) -> String {
        """
        {"schema":"ai.sessions.report@1","session":{"provider":"claude","sessionId":"\(session)","filePath":null},
         "report":{"overview":{"first":null,"last":null,"durationMinutes":null,"calls":0,"models":[],"compactions":0},
           "tokens":{"input":0,"cacheRead":0,"cacheWrite":0,"output":0},"cost":{"totalUsd":0,"mainUsd":0,"subagentUsd":0},
           "quotaWeight":null,"models":[],"cache":null,"losses":[],"topCalls":[],"gaps":[]}}
        """
    }

    private static let limitsJSON = """
    {"schema":"usage.limits@1","generatedAt":"2026-11-03T10:00:00.000Z","selector":{"accounts":[]},"warnings":[],
     "data":{"accounts":[{"provider":"anthropic-sub","accountId":"acc_work","accountName":"work","label":"max",
       "limits":[{"key":"seven_day","label":"Weekly","kind":"weekly","percentUsed":62,"severity":"ok"}]},
       {"provider":"openai-sub","accountId":"acc_side","accountName":"side","label":"plus",
       "limits":[{"key":"secondary","label":"Weekly","kind":"weekly","percentUsed":10,"severity":"ok"}]}]}}
    """

    @MainActor
    private func wait(_ timeout: TimeInterval = 3, until condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while !condition(), Date() < deadline { try await Task.sleep(nanoseconds: 10_000_000) }
    }

    @MainActor
    func testARangeChangeWhileTheOldRangeLoadsShowsOnlyTheNewRange() async throws {
        let preferences = try Self.scratchPreferences()
        let model = HubUsageModel(preferences: preferences, client: UsageClient { argv in
            guard argv.contains("series"), let since = Self.value(after: "--since", in: argv) else { return Data("{}".utf8) }
            // The old range answers last.
            if since == "24h" { try await Task.sleep(nanoseconds: 300_000_000) }
            return Data(Self.seriesJSON(since: since).utf8)
        })
        model.activate()
        preferences.settings.range = .sixHours
        model.rangeChanged()

        try await wait { model.series?.window?.label == "since 6h" }
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(model.series?.window?.label, "since 6h")
        XCTAssertFalse(model.loading.contains(.series))
    }

    @MainActor
    func testOpeningAnotherSessionWhileOneLoadsShowsTheOtherSession() async throws {
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: UsageClient { argv in
            guard argv.contains("report") else { return Data("{}".utf8) }
            if argv.contains("s-old") { try await Task.sleep(nanoseconds: 300_000_000) }
            return Data(Self.reportJSON(session: argv.contains("s-old") ? "s-old" : "s-new").utf8)
        })
        model.openSession("s-old")
        model.openSession("s-new")

        try await wait { model.report?.session.sessionId == "s-new" }
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(model.report?.session.sessionId, "s-new")
    }

    @MainActor
    func testAnAccountLinkSelectsRowsTheTableAlreadyHas() async throws {
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: UsageClient { argv in
            Data((argv.contains("--cached") ? Self.limitsJSON : "{}").utf8)
        })
        model.activate()
        try await wait { model.table.rows.count == 2 }

        model.selectAccounts(named: ["side"])
        XCTAssertEqual(model.selectedAccounts.count, 1)
        XCTAssertEqual(model.table.rows.first { $0.id == model.selectedAccounts.first }?.account.accountName, "side")
        XCTAssertTrue(model.pendingAccounts.isEmpty)
        model.selectAccounts(named: ["work", "later"])
        XCTAssertEqual(model.selectedAccounts.count, 1)
        XCTAssertEqual(model.pendingAccounts, ["later"])
        model.selectAccounts(named: ["missing"])
        XCTAssertTrue(model.selectedAccounts.isEmpty)
        XCTAssertEqual(model.pendingAccounts, ["missing"])
    }

    @MainActor
    func testTheAllAccountsLinkDropsAnEarlierSelectionAndASectionLinkKeepsIt() async throws {
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: UsageClient { argv in
            Data((argv.contains("--cached") ? Self.limitsJSON : "{}").utf8)
        })
        model.activate()
        try await wait { model.table.rows.count == 2 }
        model.selectAccounts(named: ["side"])
        model.section = .spend

        // A section alone (a saved place reopening) keeps what the reader picked.
        model.open(HubRequest(["--mode", "usage", "--usage-section", "limits"]))
        XCTAssertEqual(model.section, .limits)
        XCTAssertEqual(model.selectedAccounts.count, 1)

        // The widget's alert with no account: every account, and no earlier link's name waits to apply later.
        model.selectAccounts(named: ["nobody"])
        XCTAssertEqual(model.pendingAccounts, ["nobody"])
        model.section = .spend
        let request = HubRequest(["--mode", "usage", "--usage-section", "limits", "--usage-all-accounts"])
        XCTAssertTrue(request.problems.isEmpty)
        model.open(request)
        XCTAssertEqual(model.section, .limits)
        XCTAssertTrue(model.selectedAccounts.isEmpty)
        XCTAssertTrue(model.pendingAccounts.isEmpty)
        XCTAssertEqual(HubRequest(["--usage-all-accounts"]).launchMode, .usage)
    }

    /// How many times a door ran, from the client's own thread.
    private final class Reads: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0
        var value: Int { lock.withLock { count } }
        func add() { lock.withLock { count += 1 } }
    }

    @MainActor
    func testComingBackToTheWindowReadsAgainOnlyWhatIsStaleAndOnlyWhileUsageIsOpen() async throws {
        let reads = Reads()
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: UsageClient { argv in
            guard argv.contains("--cached") else { return Data("{}".utf8) }
            reads.add()
            return Data(Self.limitsJSON.utf8)
        })
        model.activate()
        try await wait { model.table.rows.count == 2 && !model.sectionLoading }
        let first = reads.value

        // Back within two minutes: the limits are fresh and are not read again.
        model.windowReturned(at: Date())
        try await wait { !model.sectionLoading }
        XCTAssertEqual(reads.value, first)

        // Back hours later: the open section reads again.
        model.windowReturned(at: Date().addingTimeInterval(3 * 3600))
        try await wait { reads.value > first && !model.sectionLoading }
        let second = reads.value

        // Another mode is open: nothing reads.
        model.deactivate()
        model.windowReturned(at: Date().addingTimeInterval(6 * 3600))
        try await wait { !model.sectionLoading }
        XCTAssertEqual(reads.value, second)
    }

    @MainActor
    func testANameTwoProvidersShareSelectsNothingAndTheProviderOrIdPicksOne() async throws {
        let json = """
        {"schema":"usage.limits@1","generatedAt":"2026-11-03T10:00:00.000Z","selector":{"accounts":[]},"warnings":[],
         "data":{"accounts":[{"provider":"anthropic-sub","accountId":"acc_a","accountName":"work","label":"max","limits":[]},
           {"provider":"openai-sub","accountId":"acc_o","accountName":"work","label":"plus","limits":[]}]}}
        """
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: UsageClient { argv in
            Data((argv.contains("--cached") ? json : "{}").utf8)
        })
        model.activate()
        try await wait { model.table.rows.count == 2 }

        model.selectAccounts(named: ["work"])
        XCTAssertTrue(model.selectedAccounts.isEmpty)

        model.selectAccounts(named: ["openai-sub/Work"])
        XCTAssertEqual(model.table.rows.first { $0.id == model.selectedAccounts.first }?.account.accountId, "acc_o")

        model.selectAccounts(named: ["acc_a"])
        XCTAssertEqual(model.table.rows.first { $0.id == model.selectedAccounts.first }?.account.accountId, "acc_a")
    }

    @MainActor
    func testARangeChangedInAnotherModeReadsTheNewRangeWhenUsageOpensAgain() async throws {
        let preferences = try Self.scratchPreferences()
        let model = HubUsageModel(preferences: preferences, client: UsageClient { argv in
            guard argv.contains("series"), let since = Self.value(after: "--since", in: argv) else { return Data("{}".utf8) }
            return Data(Self.seriesJSON(since: since).utf8)
        })
        model.activate()
        try await wait { model.series?.window?.label == "since 24h" }
        model.deactivate()

        preferences.settings.range = .sixHours
        model.activate()

        try await wait { model.series?.window?.label == "since 6h" }
        XCTAssertEqual(model.series?.window?.label, "since 6h")
    }

    @MainActor
    func testTheDriftEfficiencyLoadsGivesTheLimitsTableItsVerdict() async throws {
        let drift = """
        {"schema":"usage.limits.drift@1","generatedAt":"2026-11-03T10:00:00.000Z","selector":{"accounts":[]},"warnings":[],
         "data":{"rows":[{"account":{"provider":"anthropic-sub","accountId":"acc_work","accountName":"work"},
           "kind":"weekly","model":"all","weeks":[],"baseline":null,"verdict":"limit cut?"}]}}
        """
        let model = HubUsageModel(preferences: try Self.scratchPreferences(), client: UsageClient { argv in
            if argv.contains("drift") { return Data(drift.utf8) }
            return Data((argv.contains("--cached") ? Self.limitsJSON : "{}").utf8)
        })
        model.activate()
        try await wait { model.table.rows.count == 2 }

        // Limits reads the drift door itself, so its table carries the verdict without a visit to Efficiency.
        try await wait { model.table.rows.first { $0.account.accountId == "acc_work" }?.verdict != nil }
        XCTAssertEqual(model.table.rows.first { $0.account.accountId == "acc_work" }?.verdict, "limit cut?")

        model.section = .efficiency
        try await wait { model.section == .efficiency }
        XCTAssertEqual(model.table.rows.first { $0.account.accountId == "acc_work" }?.verdict, "limit cut?")
    }

    @MainActor
    func testADigestDayChangedWhileTheOldDayLoadsShowsTheNewDay() async throws {
        let store = HubUsageDigestStore(client: UsageClient { argv in
            guard argv.contains("digest"), let day = Self.value(after: "--day", in: argv) else {
                return Data(Self.seriesJSON(since: "6h").utf8)
            }
            if day == "2026-03-01" { try await Task.sleep(nanoseconds: 300_000_000) }
            return Data("""
            {"schema":"usage.digest@1","generatedAt":"x","selector":{"accounts":[]},"warnings":[],
             "data":{"period":"day","days":["\(day)"],"windows":[],"alerts":null,"spend":null,"outlook":[],"workers":null}}
            """.utf8)
        })
        store.loadIfStale(day: "2026-03-01")
        store.loadIfStale(day: "2026-03-02")

        try await wait { store.digest?.data.days == ["2026-03-02"] }
        try await Task.sleep(nanoseconds: 500_000_000)
        XCTAssertEqual(store.digest?.data.days, ["2026-03-02"])
    }

    func testSpendBarsKeepTheLargestGroupsAndStackTheRestAsOther() throws {
        let json = """
        {"by":["model"],"grain":"day","tz":"UTC","total":{"costUsd":10,"tokens":0,"unpriced":0},"heatmap":null,"groups":[
          {"key":{"model":"a"},"costUsd":6,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":6,"tokens":0}]},
          {"key":{"model":"b"},"costUsd":3,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":3,"tokens":0}]},
          {"key":{"model":"c"},"costUsd":1,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":1,"tokens":0}]}]}
        """
        let pivot = try JSONDecoder().decode(UsagePivotData.self, from: Data(json.utf8))
        let bars = UsageSpendBar.bars(pivot, keep: 1)
        XCTAssertEqual(bars.map(\.group), ["a", "other"])
        XCTAssertEqual(bars.map(\.usd), [6, 4])
        XCTAssertNotNil(UsageSpendBar.bucketDate("2026-10-27T06", timeZone: "UTC"))
    }

    func testTheAccountFilterKeepsRowsWithEveryWordInTheirNameProviderOrPlan() {
        let work = UsageAccountKey(provider: "openai-sub", accountId: "acc_work", accountName: "work")
        XCTAssertTrue(UsageListView.matches(work, plan: nil, filter: "  "))
        XCTAssertTrue(UsageListView.matches(work, plan: "Pro", filter: "WORK openai pro"))
        XCTAssertFalse(UsageListView.matches(work, plan: nil, filter: "work anthropic"))
    }

    func testSpendBarsKeepTwoProjectsWithOneShortNameApartAndARealOtherOutOfTheOverflow() throws {
        let json = """
        {"by":["project"],"grain":"day","tz":"UTC","total":{"costUsd":10,"tokens":0,"unpriced":0},"heatmap":null,"groups":[
          {"key":{"project":"/work/client/api"},"costUsd":4,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":4,"tokens":0}]},
          {"key":{"project":"/personal/api"},"costUsd":3,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":3,"tokens":0}]},
          {"key":{"project":"other"},"costUsd":2,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":2,"tokens":0}]},
          {"key":{"project":"/work/tail"},"costUsd":1,"tokens":0,"unpriced":0,"points":[{"t":"2026-03-01","costUsd":1,"tokens":0}]}]}
        """
        let pivot = try JSONDecoder().decode(UsagePivotData.self, from: Data(json.utf8))
        let bars = UsageSpendBar.bars(pivot, keep: 3)
        XCTAssertEqual(bars.count, 4)
        XCTAssertEqual(Set(bars.map(\.groupId)).count, 4)
        XCTAssertEqual(Set(bars.map(\.group)).count, 4)
        XCTAssertEqual(bars.first { $0.groupId == UsageSpendBar.overflowId }?.usd, 1)
        XCTAssertEqual(bars.first { $0.group == "other" }?.groupId, UsageSpendBar.overflowId)
        XCTAssertEqual(bars.map(\.usd).reduce(0, +), 10)
    }
}

final class HubUsageDoorTests: XCTestCase {
    func testLimitsLoadsItsDriftVerdict() {
        XCTAssertTrue(HubUsageSection.limits.doors(UsageSettings()).contains(.drift))
    }

    /// "Compare all" in Limits option B plots the window the room bar calls the tightest: a week at 90% beside a
    /// session at 10% plots the week, not the session.
    func testTheComparisonPlotsTheWindowTheRoomCallsTightest() {
        let account = UsageAccountKey(provider: "claude", accountId: "work", accountName: "work")
        let lanes = [
            UsageLane(id: "s", account: account, key: "session", kind: "session", title: "5h", samples: []),
            UsageLane(id: "w", account: account, key: "weekly", kind: "weekly", title: "Week", samples: []),
        ]
        let week = UsageSketchRoomB(window: "week", used: 90, resetsAt: nil, severity: "critical")
        let session = UsageSketchRoomB(window: "5h", used: 70, resetsAt: nil, severity: "ok")
        XCTAssertEqual(UsageSketchRoomB.decidingLane(lanes, room: week)?.kind, "weekly")
        XCTAssertEqual(UsageSketchRoomB.decidingLane(lanes, room: session)?.kind, "session")
        XCTAssertEqual(UsageSketchRoomB.decidingLane(lanes, room: nil)?.kind, "session")
    }

    /// The two Limits display choices are preferences: an older saved value without them reads as the defaults, and
    /// a saved choice comes back.
    func testTheLimitsDisplayChoicesAreSavedPreferences() {
        XCTAssertFalse(UsageSettings.decoded(#"{"range":"7d"}"#).limitsAllWindows)
        XCTAssertFalse(UsageSettings.decoded(#"{"range":"7d"}"#).compareAllAccounts)
        var settings = UsageSettings()
        settings.limitsAllWindows = true
        settings.compareAllAccounts = true
        let reread = UsageSettings.decoded(settings.encoded())
        XCTAssertTrue(reread.limitsAllWindows)
        XCTAssertTrue(reread.compareAllAccounts)
    }
}

/// A view drawn by AppKit in a window that is never ordered in, so pickers and charts draw as they do on screen.
@MainActor
private struct ScrollViewlessHost<Content: View> {
    let width: CGFloat
    @ViewBuilder let content: () -> Content

    func render() async throws -> CGImage {
        let root = content()
            .padding(16)
            .frame(width: width)
            .background(Color(red: 0.09, green: 0.09, blue: 0.10))
            .environment(\.colorScheme, .dark)
        let host = NSHostingView(rootView: root)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: width, height: 2400), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.frame = NSRect(x: 0, y: 0, width: width, height: host.fittingSize.height)
        window.setContentSize(host.frame.size)
        try await Task.sleep(nanoseconds: 300_000_000)
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        return try XCTUnwrap(bitmap.cgImage)
    }
}
