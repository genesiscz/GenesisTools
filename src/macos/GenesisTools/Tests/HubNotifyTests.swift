import XCTest
@testable import GenesisToolsHost
@testable import GenesisToolsHub

/// The PR notifications popover reads `tools hub notify status --json` and `poll --force --json`
/// (src/hub/lib/notify-poll.ts), and a banner click runs `open -n GenesisTools.app --args --hub --mode prs
/// [--pr <ref>]` (`openHubCommand`). The samples below were captured from the CLI under a scratch
/// GENESIS_TOOLS_HOME, with names and paths replaced by invented ones; the shapes are untouched.
final class HubNotifyTests: XCTestCase {
    /// A home with no notify.json, no state file and no daemon task.
    private let firstRunJSON = """
    {"config":{"enabled":true,"intervalMinutes":3,"onlyMine":false,"events":{"thread":true,"reviewRequested":true,"ciFailed":true,"ciPassed":false,"botReview":true,"merged":true},"repos":{},"botLogins":[]},"configPath":"/tmp/gt-home/.genesis-tools/hub/notify.json","statePath":"/tmp/gt-home/.genesis-tools/hub/notify-state.json","lastPollAt":null,"nextPollAt":null,"repos":{},"hosts":{},"recent":[],"requestsLastHour":0,"pollsLastHour":0,"daemonTask":false,"daemonTaskEvery":null,"daemonTaskWanted":"every 1 minute"}
    """

    /// After polls: one repo fine, one failing and backing off, per-repo events, recent events.
    private let polledJSON = """
    {"config":{"enabled":true,"intervalMinutes":3,"onlyMine":false,"events":{"thread":false,"ciFailed":true,"ciPassed":false,"botReview":true,"merged":true},"repos":{"/tmp/gt/web":{"enabled":true,"events":{"ciPassed":true},"intervalMinutes":5},"/tmp/gt/shop":{"enabled":true},"/tmp/gt/old":{"enabled":false}},"botLogins":["reviewbot"]},
     "configPath":"/tmp/gt-home/.genesis-tools/hub/notify.json","statePath":"/tmp/gt-home/.genesis-tools/hub/notify-state.json",
     "lastPollAt":"2026-09-24T21:42:23.186Z","nextPollAt":"2026-09-24T21:45:23.186Z",
     "repos":{
       "github.com/acme/web":{"path":"/tmp/gt/web","failures":0,"nextAt":null,"lastOkAt":"2026-09-24T21:42:23.186Z","lastError":null,"lastMs":1158,"viewer":"alice"},
       "gitlab.example.invalid/group/shop":{"failures":2,"nextAt":"2026-09-24T21:49:13.685Z","lastOkAt":null,"lastError":"dial tcp: lookup gitlab.example.invalid: no such host.","lastMs":542,"path":"/tmp/gt/shop"}
     },
     "hosts":{"github.com":{"remaining":4670,"resetAt":"2026-09-24T21:43:47Z"}},
     "recent":[
       {"key":"github.com/acme/web#424","provider":"github","project":"acme/web","number":424,"url":"https://github.com/acme/web/pull/424","title":"Add the thing","type":"ciFailed","message":"CI failed on web#424 at f092d29","at":"2026-09-24T21:42:23.186Z","posted":true},
       {"key":"gitlab.example.invalid/group/shop#12","provider":"gitlab","project":"group/shop","number":12,"url":"https://gitlab.example.invalid/group/shop/-/merge_requests/12","title":"Fix the cart","type":"botReview","message":"reviewbot finished a review on shop!12","at":"2026-09-24T21:39:23.199Z","posted":false}
     ],
     "requestsLastHour":6,"pollsLastHour":6,"daemonTask":true}
    """

    func testFirstRunStatusDecodes() throws {
        let status = try HubNotifyStatus.decode(Data(firstRunJSON.utf8))
        XCTAssertNil(status.lastPollAt)
        XCTAssertEqual(status.daemonTask, false)
        XCTAssertNil(status.daemonTaskEvery)
        XCTAssertEqual(status.daemonTaskWanted, "every 1 minute")
        XCTAssertTrue(status.config.repos.isEmpty)
        XCTAssertEqual(Set(status.config.events.keys), Set(HubNotifyEvent.allCases.map(\.rawValue)))
    }

    func testPolledStatusDecodesEveryField() throws {
        let status = try HubNotifyStatus.decode(Data(polledJSON.utf8))
        XCTAssertEqual(status.config.repos["/tmp/gt/web"]?.events?["ciPassed"], true)
        XCTAssertNil(status.config.repos["/tmp/gt/shop"]?.events)
        // A repo's own cadence (per-project jobs); a repo without one follows the global interval.
        XCTAssertEqual(status.config.repos["/tmp/gt/web"]?.intervalMinutes, 5)
        XCTAssertNil(status.config.repos["/tmp/gt/shop"]?.intervalMinutes)
        XCTAssertEqual(status.config.botLogins, ["reviewbot"])
        let failing = status.repos.values.first { $0.path == "/tmp/gt/shop" }
        XCTAssertEqual(failing?.failures, 2)
        XCTAssertNotNil(failing?.lastError)
        XCTAssertEqual(status.recent.map(\.ref), ["acme/web#424", "group/shop!12"])
        var merge = HubPRRef(project: "group/shop", number: 12)
        merge.isMergeRequest = true
        XCTAssertEqual(HubPRRef(status.recent[1].ref), merge)
    }

    func testDaemonTaskUnknownIsNull() throws {
        let json = firstRunJSON.replacingOccurrences(of: "\"daemonTask\":false", with: "\"daemonTask\":null")
        XCTAssertNil(try HubNotifyStatus.decode(Data(json.utf8)).daemonTask)
    }

    func testPollReportSummaries() {
        let polled = """
        {"at":"2026-09-24T21:42:46.929Z","skipped":null,"dryRun":false,"repos":[{"key":"github.com/acme/web","path":"/tmp/gt/web","provider":"github","prs":11,"requests":1,"ms":860,"error":null,"skipped":null}],"items":[],"posted":0,"requests":1,"elapsedMs":871}
        """
        let notDue = """
        {"at":"2026-09-24T21:43:00.326Z","skipped":"not due: the last poll ran at 2026-09-24T21:42:59.184Z, every 3 min","dryRun":false,"repos":[],"items":[],"posted":0,"requests":0,"elapsedMs":2}
        """
        let done = HubNotifyStore.pollSummary(Data(polled.utf8))
        XCTAssertEqual(done.text, "Polled: 0 events, 0 posted, 1 request")
        XCTAssertEqual(done.tone, .success)
        XCTAssertNil(done.more)
        // A skip is one sentence with its tone; the CLI's own reason waits behind Details (H5, H6).
        let skipped = HubNotifyStore.pollSummary(Data(notDue.utf8))
        XCTAssertEqual(skipped.text, "The check did not run.")
        XCTAssertEqual(skipped.tone, .warning)
        XCTAssertEqual(skipped.more, "not due: the last poll ran at 2026-09-24T21:42:59.184Z, every 3 min")
        let unreadable = HubNotifyStore.pollSummary(Data("not json".utf8))
        XCTAssertEqual(unreadable.tone, .warning)
        XCTAssertEqual(unreadable.more, "not json")
    }

    /// The bell and the PR activity page name the daemon task's state and its fix in the same words (H8, H17).
    func testTheDaemonTaskStateAndItsFixReadTheSameEverywhere() throws {
        let missing = try HubNotifyStatus.decode(Data(firstRunJSON.utf8))
        XCTAssertEqual(missing.daemonTitle, "Nothing polls yet: the daemon task is missing")
        XCTAssertEqual(missing.daemonFixTitle, "Add the daemon task")
        let ticking = try HubNotifyStatus.decode(Data(polledJSON.utf8))
        XCTAssertEqual(ticking.daemonTitle, "The daemon checks every minute")
        XCTAssertNil(ticking.daemonFixTitle)
        let stale = try HubNotifyStatus.decode(Data(firstRunJSON
            .replacingOccurrences(of: "\"daemonTask\":false", with: "\"daemonTask\":true")
            .replacingOccurrences(of: "\"daemonTaskEvery\":null", with: "\"daemonTaskEvery\":\"every 5 minutes\"").utf8))
        XCTAssertEqual(stale.daemonTitle, "The daemon task still runs every 5 minutes")
        XCTAssertEqual(stale.daemonFixTitle, "Tick every minute")
        let unread = try HubNotifyStatus.decode(Data(firstRunJSON
            .replacingOccurrences(of: "\"daemonTask\":false", with: "\"daemonTask\":null").utf8))
        XCTAssertNil(unread.daemonFixTitle, "an unreadable task list offers no fix: the task may be there")
    }

    /// One cadence list for the bell and the page; a stored value outside it stays pickable.
    func testTheCadenceChoicesKeepAStoredValueOutsideTheList() {
        XCTAssertEqual(HubNotifyWords.cadenceOptions(including: 3), HubNotifyWords.cadenceChoices)
        XCTAssertEqual(HubNotifyWords.cadenceOptions(including: 7), [1, 2, 3, 5, 7, 10, 15, 20, 30, 45, 60])
        XCTAssertEqual(HubNotifyWords.cadenceTitle(1), "Every minute")
        XCTAssertEqual(HubNotifyWords.cadenceTitle(15), "Every 15 minutes")
    }

    /// A failing project reads as one sentence; the host's error is not in it.
    func testAFailingProjectIsOneSentenceWithoutTheRawError() throws {
        let status = try HubNotifyStatus.decode(Data(polledJSON.utf8))
        let failing = try XCTUnwrap(status.repos.values.first { $0.path == "/tmp/gt/shop" })
        XCTAssertTrue(failing.problemText.hasPrefix("2 polls failed. The next try is at "), failing.problemText)
        XCTAssertFalse(failing.problemText.contains("no such host"))
    }

    /// The argv a banner click hands the hub (`openHubCommand` in notify-poll.ts, pinned by notify.test.ts).
    func testClickArgumentsOpenThePRsMode() {
        let github = HubRequest(["--mode", "prs", "--pr", "acme/web#7"])
        XCTAssertEqual(github.mode, .prs)
        XCTAssertEqual(github.pr, HubPRRef(project: "acme/web", number: 7))
        var mergeRequest = HubPRRef(project: "group/sub/app", number: 12)
        mergeRequest.isMergeRequest = true
        XCTAssertEqual(HubRequest(["--mode", "prs", "--pr", "group/sub/app!12"]).pr, mergeRequest)
        XCTAssertEqual(HubRequest(["--mode", "prs", "--pr", "42"]).pr, HubPRRef(project: nil, number: 42))
        let noPR = HubRequest(["--mode", "prs"])
        XCTAssertEqual(noPR.mode, .prs)
        XCTAssertNil(noPR.pr)
    }

    /// Counts the reads of the fake `tools` below; the reads run off the main thread.
    private final class CallCount: @unchecked Sendable {
        private let lock = NSLock()
        private var count = 0

        func next() -> Int { lock.withLock { count += 1; return count } }
        var value: Int { lock.withLock { count } }
    }

    @MainActor
    func testARequestSettingsReadThatALaterReadReplacedChangesNothingWhenItAnswersLast() async throws {
        let calls = CallCount()
        let store = RequestNoticeSettingsStore(output: { _ in
            if calls.next() == 1 {
                Thread.sleep(forTimeInterval: 0.4)
                return Data(#"{"notification":{"grouping":"separate"}}"#.utf8)
            }
            return Data(#"{"notification":{"grouping":"grouped","repeatTimes":0,"repeatAfterMinutes":15}}"#.utf8)
        })
        store.load()
        var deadline = ContinuousClock.now + .seconds(5)
        while calls.value < 1 && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        store.load()
        deadline = ContinuousClock.now + .seconds(5)
        while (calls.value < 2 || store.busy) && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        let newest = RequestNoticeValues(grouping: .grouped, repeatTimes: 0, repeatAfterMinutes: 15)
        XCTAssertEqual(store.values, newest)

        // The first read answers 0.4 s after it started, after the second one.
        try await Task.sleep(for: .milliseconds(700))
        XCTAssertEqual(store.values, newest, "the older read put its grouping back into the picker")
        XCTAssertFalse(store.busy)
    }

    /// The page appears again while a change is being saved: a read that started then answered with the old object.
    @MainActor
    func testARequestSettingsReadDuringAWriteNeitherShowsTheOldValueNorHidesAFailedWrite() async throws {
        struct Refused: Error {}
        for fails in [false, true] {
            let sets = CallCount()
            let store = RequestNoticeSettingsStore(output: { args in
                if args.contains("set") {
                    _ = sets.next()
                    Thread.sleep(forTimeInterval: 0.3)
                    if fails { throw Refused() }
                }
                return Data(#"{"notification":{"grouping":"grouped"}}"#.utf8)
            })
            store.load()
            var deadline = ContinuousClock.now + .seconds(5)
            while store.busy && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            store.set(.separate)
            deadline = ContinuousClock.now + .seconds(5)
            while sets.value < 1 && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            store.load()
            XCTAssertEqual(store.values?.grouping, .separate)
            while store.busy && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertEqual(store.values?.grouping, fails ? .grouped : .separate)
            XCTAssertEqual(store.failure != nil, fails, "a failed write must stay on the page")
        }
    }


    func testTheRequestSettingsReadTheDefaultsOfAKeyTheStoredObjectLacks() {
        XCTAssertEqual(RequestNoticeValues(notification: [:]),
                       RequestNoticeValues(grouping: .grouped, repeatTimes: 2, repeatAfterMinutes: 30))
        XCTAssertEqual(RequestNoticeValues(notification: ["grouping": "separate", "repeatTimes": 0, "repeatAfterMinutes": 0.5]),
                       RequestNoticeValues(grouping: .separate, repeatTimes: 0, repeatAfterMinutes: 0.5))
        XCTAssertTrue(RequestNoticeSettingsView.repeatDetail(RequestNoticeValues(notification: [:])).contains("30 minutes"))
        XCTAssertTrue(RequestNoticeSettingsView.repeatDetail(RequestNoticeValues(notification: ["repeatAfterMinutes": 0]))
            .hasPrefix("Repeats are off"))
    }
}
