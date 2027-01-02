import SwiftUI
import XCTest
@testable import GenesisKit
@testable import GenesisToolsHub

@MainActor
private final class FakeAccounts: AiAccountsClient {
    var current: AiConsentList
    var refuses = false
    /// The next read waits for `release()`, with the answer of the moment it was asked.
    var holdsNextRead = false
    private(set) var held: CheckedContinuation<Void, Never>?
    func release() { held?.resume() }
    private(set) var calls: [String] = []

    init(_ current: AiConsentList) { self.current = current }

    private func refuseIfAsked() throws {
        if refuses { throw AiAccountsFailure(message: "Only a person changes this.") }
    }

    func list() async throws -> AiConsentList {
        let answer = current
        if holdsNextRead {
            holdsNextRead = false
            await withCheckedContinuation { held = $0 }
        }
        return answer
    }

    func takeBack(tool: String, use: String?) async throws {
        calls.append("takeBack \(tool) \(use ?? "-")")
        try refuseIfAsked()
        current.tools[0].uses[0].state = "never"
        current.tools[0].uses[0].accounts = []
    }

    func setPool(tool: String, accounts: [String]) async throws {
        calls.append("setPool \(tool) \(accounts.joined(separator: ","))")
        try refuseIfAsked()
        current.tools[0].pool = accounts.map { id in .init(id: id, name: current.accounts.first { $0.id == id }?.name ?? id) }
    }

    func setNotice(_ after: AiNoticeAfter) async throws {
        calls.append("setNotice \(after.rawValue)")
        try refuseIfAsked()
        current.notice.after = after.rawValue
    }
}

@MainActor
final class AiAccountsSettingsTests: XCTestCase {
    private static let json = """
    {"notice":{"after":"each-run"},
     "accounts":[{"id":"acc_work","name":"work","provider":"anthropic-sub","costs":"plan"},
                 {"id":"acc_side","name":"personal","provider":"anthropic-sub","costs":"plan"},
                 {"id":"acc_paid","name":"paid key","provider":"anthropic","costs":"money"}],
     "tools":[{"tool":"clips","title":"Clips","pool":[{"id":"acc_work","name":"work"},{"id":"acc_side","name":"personal"}],
       "uses":[{"use":"script","title":"Write and check a script","state":"yes","until":null,"howLong":"always",
                "accounts":[{"id":"acc_work","name":"work"}]},
               {"use":"titles","title":"Write titles","state":"never","until":null,"howLong":null,"accounts":[]}]}]}
    """

    private func list() throws -> AiConsentList {
        try JSONDecoder().decode(AiConsentList.self, from: Data(Self.json.utf8))
    }

    private func store(_ client: FakeAccounts) async -> AiAccountsStore {
        let store = AiAccountsStore(client: client)
        await store.load().value
        return store
    }

    func testTheListShowsEachToolsAccountsInTheirTurnAndThenTheRest() async throws {
        let store = await store(FakeAccounts(try list()))
        XCTAssertTrue(store.settled)
        let tool = try XCTUnwrap(store.list?.tools.first)
        let rows = AiAccountsStore.rows(of: tool, accounts: store.list?.accounts ?? [])
        XCTAssertEqual(rows.map(\.account.id), ["acc_work", "acc_side", "acc_paid"])
        XCTAssertEqual(rows.map(\.turn), [0, 1, nil])
        XCTAssertEqual(tool.uses.map { AiAccountsStore.stateText($0) }, ["Always", "Never asked"])
    }

    func testOnlyTheKindsAToolTakesAreOfferedAndOneInItsTurnStaysToBeUnticked() async throws {
        var content = try list()
        content.tools[0].providers = ["anthropic-sub"]
        let store = await store(FakeAccounts(content))
        func ids() -> [String] {
            guard let tool = store.list?.tools.first else { return [] }
            return AiAccountsStore.rows(of: tool, accounts: store.list?.accounts ?? []).map(\.account.id)
        }
        XCTAssertEqual(ids(), ["acc_work", "acc_side"], "a paid key that the tool cannot use is not offered")

        let paid = try XCTUnwrap(store.list?.accounts.last)
        await store.setIncluded(paid, in: "clips", true).value
        XCTAssertEqual(ids(), ["acc_work", "acc_side", "acc_paid"], "a saved one of another kind is shown")
        XCTAssertEqual(store.list?.tools.first?.takes(paid), false)
        await store.setIncluded(paid, in: "clips", false).value
        XCTAssertEqual(ids(), ["acc_work", "acc_side"])
    }

    func testAccountsThatCannotWorkStandAtTheEndAndManyExpiredPlansAreOneLine() throws {
        var content = try list()
        content.accounts[0].stopped = "login"
        content.tools[0].pool = []
        let tool = content.tools[0]
        let rows = AiAccountsStore.rows(of: tool, accounts: content.accounts)
        XCTAssertEqual(rows.map(\.account.id), ["acc_side", "acc_paid", "acc_work"])
        XCTAssertEqual(rows.last?.account.stoppedText, "Needs a new login")
        XCTAssertEqual(AiAccountsStore.folded(rows).count, 0)

        let expired = (1 ... 4).map { index in
            AiConsentList.Account(id: "acc_\(index)", name: "old \(index)", provider: "anthropic-sub", costs: "plan", stopped: "plan")
        }
        let many = AiAccountsStore.rows(of: tool, accounts: content.accounts + expired)
        XCTAssertEqual(AiAccountsStore.folded(many).map(\.id), ["acc_1", "acc_2", "acc_3", "acc_4"])
        XCTAssertEqual(AiAccountsStore.folded(AiAccountsStore.rows(of: tool, accounts: content.accounts + expired.dropLast())).count, 0,
                       "three keep their own rows")
    }

    func testTheStatesReadInWords() {
        let now = Date(timeIntervalSince1970: 1_772_463_600)
        func use(_ state: String, until: String? = nil, howLong: String? = nil) -> AiConsentList.Use {
            .init(use: "u", title: "U", state: state, until: until, howLong: howLong, accounts: [])
        }
        let until = UsageTime.iso(now.addingTimeInterval(3600))
        let clock = UsageFormat.clock(UsageTime.date(until), now: now)
        XCTAssertEqual(AiAccountsStore.stateText(use("yes", until: until, howLong: "1h"), now: now), "Until \(clock)")
        XCTAssertEqual(AiAccountsStore.stateText(use("yes", howLong: "once"), now: now), "Just this once")
        let month = now.addingTimeInterval(30 * 86_400)
        XCTAssertEqual(AiAccountsStore.stateText(use("yes", until: UsageTime.iso(month), howLong: "30d"), now: now),
                       "Until \(UsageFormat.day(month))")
        XCTAssertEqual(AiAccountsStore.stateText(use("over"), now: now), "Over")
        XCTAssertEqual(AiAccountsStore.stateText(use("open"), now: now), "Asked, waiting for you")
        XCTAssertEqual(AiAccountsStore.stateText(use("no", until: until), now: now), "Not now, until \(clock)")
    }

    func testMovingATurnAndTickingSendTheWholeOrder() async throws {
        let client = FakeAccounts(try list())
        let store = await store(client)
        await store.move("acc_side", in: "clips", by: -1).value
        XCTAssertEqual(client.calls, ["setPool clips acc_side,acc_work"])
        let paid = try XCTUnwrap(store.list?.accounts.last)
        await store.setIncluded(paid, in: "clips", true).value
        XCTAssertEqual(client.calls.last, "setPool clips acc_side,acc_work,acc_paid")
        await store.move("acc_side", in: "clips", by: -1).value
        XCTAssertEqual(client.calls.count, 2, "the first account cannot go earlier")
    }

    func testTakingBackAsksForThatKindOfWork() async throws {
        let client = FakeAccounts(try list())
        let store = await store(client)
        await store.takeBack(tool: "clips", use: "script").value
        XCTAssertEqual(client.calls, ["takeBack clips script"])
        XCTAssertEqual(store.list?.tools.first?.uses.first?.state, "never")
    }

    func testARefusedChangePutsTheOldValueBackAndSaysSoOnItsRow() async throws {
        let client = FakeAccounts(try list())
        let store = await store(client)
        client.refuses = true
        await store.setNotice(.off).value
        XCTAssertEqual(store.list?.notice.after, "each-run")
        XCTAssertEqual(store.rowErrors["notice"], "Only a person changes this.")
        await store.move("acc_side", in: "clips", by: -1).value
        XCTAssertEqual(store.list?.tools.first?.pool.map(\.id), ["acc_work", "acc_side"])
        XCTAssertNotNil(store.rowErrors["pool:clips"])
    }

    func testAnOlderReadNeverUndoesAChangeMadeWhileItWaited() async throws {
        let client = FakeAccounts(try list())
        let store = await store(client)
        client.holdsNextRead = true
        let read = store.load()
        while client.held == nil { await Task.yield() }
        await store.setNotice(.off).value
        client.release()
        await read.value
        XCTAssertEqual(store.list?.notice.after, "off")
    }

    func testTwoRefusedChangesLeaveWhatTheServiceHas() async throws {
        let client = FakeAccounts(try list())
        let store = await store(client)
        client.refuses = true
        let first = store.setNotice(.off)
        let second = store.setNotice(.background)
        await first.value
        await second.value
        XCTAssertEqual(store.list?.notice.after, "each-run")
    }

    func testNothingAskedYetSaysSoAndAFailedReadSaysWhy() async throws {
        var empty = try list()
        empty.tools = []
        let store = await store(FakeAccounts(empty))
        XCTAssertEqual(store.list?.tools.count, 0)
        XCTAssertNil(store.loadError)

        @MainActor struct Broken: AiAccountsClient {
            func list() async throws -> AiConsentList { throw AiAccountsFailure(message: "no service") }
            func takeBack(tool: String, use: String?) async throws {}
            func setPool(tool: String, accounts: [String]) async throws {}
            func setNotice(_ after: AiNoticeAfter) async throws {}
        }
        let failed = AiAccountsStore(client: Broken())
        await failed.load().value
        XCTAssertEqual(failed.loadError, "no service")
        XCTAssertTrue(failed.settled)
        XCTAssertNil(failed.list)
    }

    /// The page as it draws: a yes, a saved account of another kind, nothing asked, and two changes that were refused.
    /// `USAGE_SNAPSHOT_DIR=<folder>` writes them.
    func testThePageShots() async throws {
        guard let folder = ProcessInfo.processInfo.environment["USAGE_SNAPSHOT_DIR"] else {
            throw XCTSkip("set USAGE_SNAPSHOT_DIR to a folder for rendered pictures")
        }
        var yes = try list()
        yes.tools[0].providers = ["anthropic-sub"]
        var other = yes
        other.tools[0].pool.append(.init(id: "acc_paid", name: "paid key"))
        var empty = try list()
        empty.tools = []
        // The settings window is always dark, so the page has no light picture.
        for (name, content, scheme) in [("yes", yes, ColorScheme.dark), ("other-kind", other, .dark), ("empty", empty, .dark), ("refused", yes, .dark)] {
            let client = FakeAccounts(content)
            let store = await store(client)
            if name == "refused" {
                client.refuses = true
                await store.setNotice(.off).value
                await store.move(content.tools[0].pool[0].id, in: "clips", by: 1).value
            }
            // Opaque cards: a glass surface draws white into a cached picture.
            let host = NSHostingView(rootView: AiAccountsSettingsView(store: store)
                .frame(width: 640)
                .padding(20)
                .background(scheme == .dark ? Color.black : Color.white)
                .environment(\.nativeSettingsReduceTransparency, true)
                .environment(\.colorScheme, scheme))
            host.frame = CGRect(origin: .zero, size: host.fittingSize)
            let window = NSWindow(contentRect: CGRect(origin: CGPoint(x: -10_000, y: -10_000), size: host.fittingSize),
                                  styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
            window.alphaValue = 0
            window.ignoresMouseEvents = true
            window.contentView = host
            window.order(.below, relativeTo: 0)
            defer { window.close() }
            RunLoop.main.run(until: Date().addingTimeInterval(0.6))
            host.layoutSubtreeIfNeeded()
            let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: rep)
            try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                .write(to: URL(fileURLWithPath: folder).appendingPathComponent("ai-accounts-\(name).png"))
        }
    }
}

@MainActor
private final class FakeGpu: RentedGpuClient {
    var current: RentedGpuState
    var refuses = false
    private(set) var calls: [String] = []

    init(_ current: RentedGpuState) { self.current = current }

    private func refuseIfAsked() throws {
        if refuses { throw AiAccountsFailure(message: "Only a person does this.") }
    }

    func card() async throws -> RentedGpuState { current }
    func setUp(account: String, limitUsd: Double) async throws {
        calls.append("setUp \(account) \(limitUsd)")
        try refuseIfAsked()
    }
    func setUpAgain() async throws { calls.append("setUpAgain") }
    func stop() async throws { calls.append("stop") }
    func setLimit(_ usd: Double) async throws {
        calls.append("setLimit \(usd)")
        try refuseIfAsked()
        current.limitUsd = usd
    }
    func remove() async throws { calls.append("remove") }
    func listen(changed: @escaping @MainActor () async -> Void, progress: @escaping @MainActor (RentedGpuState.Busy) -> Void) async {}
}

@MainActor
final class RentedGpuCardTests: XCTestCase {
    private func card(state: String, words: String, used: String = "3.14", limit: String = "30",
                      missing: String = "null", help: String = "null") throws -> RentedGpuState {
        let json = """
        {"title":"ZONOS3-Small","company":"Modal","site":"modal.com","budget":"Modal gives 30 dollars of use each month.",
         "state":"\(state)","words":"\(words)","usedUsd":\(used),"limitUsd":\(limit),"accounts":["work"],
         "missing":\(missing),"help":\(help),"busy":null}
        """
        return try JSONDecoder().decode(RentedGpuState.self, from: Data(json.utf8))
    }

    private func setUpCard() throws -> RentedGpuState { try card(state: "asleep", words: "Asleep. Wakes in about 65 s, about $0.19.") }

    func testAPickedLimitIsSavedAtOnce() async throws {
        let client = FakeGpu(try setUpCard()), store = RentedGpuStore(client: client)
        await store.read()
        XCTAssertEqual(store.shownLimitCents, 3_000)
        XCTAssertEqual(store.card.flatMap { RentedGpuStore.moneyWords($0) }, "$3.14 of $30.00 used this month, as this Mac counts it.")
        XCTAssertEqual(client.calls, [], "reading the card changes nothing")
        await store.pickLimit(1_250)
        XCTAssertEqual(client.calls, ["setLimit 12.5"])
        XCTAssertEqual(store.card?.limitUsd, 12.5)
        client.refuses = true
        await store.pickLimit(2_000)
        XCTAssertEqual(store.actionError, "Only a person does this.")
        XCTAssertEqual(store.shownLimitCents, 1_250, "a refused limit is not shown as saved")
    }

    func testSetUpNeedsAnAccountAndALimit() async throws {
        let off = try card(state: "not-set-up", words: "Not set up.", used: "null", limit: "null")
        let client = FakeGpu(off), store = RentedGpuStore(client: client)
        await store.read()
        XCTAssertFalse(store.canSetUp, "there is no hidden limit")
        await store.pickLimit(3_000)
        XCTAssertTrue(store.canSetUp)
        await store.setUp()
        XCTAssertEqual(client.calls, ["setUp work 30.0"])
    }

    func testAnOldProgramIsSetUpAgainOnlyWhenAsked() async throws {
        var old = try setUpCard()
        old.outdated = "The program at the GPU is older than this tool."
        let client = FakeGpu(old), store = RentedGpuStore(client: client)
        await store.read()
        XCTAssertEqual(client.calls, [], "nothing is deployed by itself")
        await store.setUpAgain()
        XCTAssertEqual(client.calls, ["setUpAgain"])
    }

    /// Pictures of the card in its states, for VOICES_PICTURES=<folder>. Nothing is on the screen.
    func testCardPictures() async throws {
        guard let folder = ProcessInfo.processInfo.environment["VOICES_PICTURES"] else { throw XCTSkip("pictures, for VOICES_PICTURES=<folder>") }
        let all: [(String, RentedGpuState)] = [
            ("set-up", try setUpCard()),
            ("limit", try card(state: "limit", words: "At its limit. $29.90 of $30.00 used this month.", used: "29.9")),
            ("not-set-up", try card(state: "not-set-up", words: "Not set up.", used: "null", limit: "null",
                                    help: "\"Set-up builds the model at Modal. It does not wake the GPU.\"")),
            ("no-program", try card(state: "not-set-up", words: "Not set up.", used: "null", limit: "null",
                                    missing: "{\"name\":\"modal\",\"install\":\"uv tool install modal\"}",
                                    help: "\"Modal needs the program modal. Install it with: uv tool install modal\"")),
        ]
        for (name, state) in all {
            let store = RentedGpuStore(client: FakeGpu(state))
            await store.read()
            for (look, scheme) in [("dark", ColorScheme.dark), ("light", .light)] {
                let host = NSHostingView(rootView: RentedGpuCard(store: store)
                    .frame(width: 640).padding(20)
                    .background(scheme == .dark ? Color.black : Color.white)
                    .environment(\.nativeSettingsReduceTransparency, true)
                    .environment(\.colorScheme, scheme))
                host.frame = CGRect(origin: .zero, size: host.fittingSize)
                let window = NSWindow(contentRect: CGRect(origin: CGPoint(x: -10_000, y: -10_000), size: host.fittingSize),
                                      styleMask: [.borderless], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.appearance = NSAppearance(named: scheme == .dark ? .darkAqua : .aqua)
                window.alphaValue = 0
                window.ignoresMouseEvents = true
                window.contentView = host
                window.order(.below, relativeTo: 0)
                defer { window.close() }
                RunLoop.main.run(until: Date().addingTimeInterval(0.4))
                host.layoutSubtreeIfNeeded()
                let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: rep)
                try XCTUnwrap(rep.representation(using: .png, properties: [:]))
                    .write(to: URL(fileURLWithPath: folder).appendingPathComponent("rented-gpu-card-\(name)-\(look).png"))
            }
        }
    }
}
