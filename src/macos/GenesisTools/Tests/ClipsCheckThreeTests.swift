import AppKit
import XCTest
@testable import GenesisToolsClips
@testable import GenesisToolsHost

/// The faults of the third function check (2026-12-28), each one so that it cannot come back.
@MainActor
final class ClipsCheckThreeTests: ClipsWindowCase {
    /// A second start of `--clips` on a scratch home was handed to the window of the real one.
    func testARequestReachesOnlyTheWindowOfItsOwnHome() throws {
        let real = NativePreview.requestPrefix("clips", home: "/Users/alice", realHome: "/Users/alice")
        XCTAssertEqual(real, NativePreview.namespace + ".clips", "a window of an older build still hears its own home")
        let one = NativePreview.requestPrefix("clips", home: "/tmp/one", realHome: "/Users/alice"), two = NativePreview.requestPrefix("clips", home: "/tmp/two", realHome: "/Users/alice")
        XCTAssertEqual(Set([real, one, two]).count, 3)

        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("clips-homes-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        // The names carry this run, so that no window of this Mac hears the test.
        let run = "." + UUID().uuidString
        func window(_ prefix: String, _ lock: String) -> SingleInstance { SingleInstance(name: "clips-test", lockFile: folder.appendingPathComponent(lock), notificationPrefix: prefix + run, retryHint: "", log: { _ in }) }
        let first = window(one, "one.lock"), second = window(two, "two.lock")
        XCTAssertTrue(first.claim())
        XCTAssertTrue(second.claim())
        var heard: [String] = []
        let reached = expectation(description: "its own window")
        first.serve { _ in heard.append("one") }
        second.serve { args in
            heard.append("two " + args.joined())
            reached.fulfill()
        }
        DistributedNotificationCenter.default().postNotificationName(.init(two + run + ".request"), object: nil, userInfo: ["args": ["--ready"], "token": "t"], deliverImmediately: true)
        wait(for: [reached], timeout: 5)
        XCTAssertEqual(heard.count, 1)
        XCTAssertTrue(heard[0].hasPrefix("two"), heard[0])
    }

    private func night(_ cards: [[String: Any]]) throws -> ClipsToday.Stream {
        var today = ClipsShellTests.today(cards)
        today["asks"] = [Any]()
        return try XCTUnwrap(JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: today)).streams.first)
    }

    private func unmade(_ id: String, _ step: String = "It was stopped before it got its effects.") -> [String: Any] {
        var card = ClipsShellTests.card(id)
        (card["ready"], card["step"], card["origin"], card["atSec"]) = (false, step, "app", 4838)
        return card
    }

    /// Today said "4 clips still being made" while nothing made them.
    func testOnlyAJobMakesAClip() async throws {
        let cards = [ClipsShellTests.card("a"), unmade("half"), unmade("quarter")]
        let stream = try night(cards)
        let (shell, _) = try await openShell(cards)
        XCTAssertEqual(stream.unmade.count, 2)
        XCTAssertEqual(shell.making(of: stream), .stopped)
        let job: [String: Any] = ["id": "p", "kind": "prepare", "label": "Clips", "state": "queued", "target": ["vodId": stream.recordingId]]
        shell.work.jobs = [try JSONDecoder().decode(ClipsJob.self, from: JSONSerialization.data(withJSONObject: job))]
        XCTAssertEqual(shell.making(of: stream), .going)
        shell.activity = ClipsWork(running: 0, waiting: 1, needsYou: 0, say: "You stopped all work.", share: nil, paused: true)
        XCTAssertEqual(shell.making(of: stream), .held)
        XCTAssertEqual(shell.making(of: try night([ClipsShellTests.card("a")])), .none)
    }

    /// The service answered these three, and the window drew none of them (judge of the bundle).
    func testWhatAnAgentDidAndWhatAProgrammeWantsIsSaid() async throws {
        var raw = ClipsShellTests.card("a")
        (raw["stage"], raw["decidedBy"], raw["streamer"]) = ("kept", "claude", "alice")
        let card = { (raw: [String: Any]) in try JSONDecoder().decode(ClipCard.self, from: JSONSerialization.data(withJSONObject: raw)) }
        XCTAssertEqual(try card(raw).agent, "Claude")
        raw["decidedBy"] = "you"
        XCTAssertNil(try card(raw).agent)
        (raw["stage"], raw["decidedBy"]) = ("new", "claude")
        XCTAssertNil(try card(raw).agent, "nobody has decided")

        let broken: [String: Any] = ["path": "/invented/clips/holiday/clip.json", "why": "Unexpected token } in JSON at position 12"]
        let (shell, backend) = try await openShell([raw], more: ["clip.list": ["clips": [raw], "unreadable": [broken]], "publication.add": ["publication": ["clipId": "a", "channelId": "best", "platform": "tiktok", "url": NSNull(), "submittedAt": NSNull(), "views": [Any]()]]])
        shell.go(.clips)
        try await until("the file") { shell.unreadable.count == 1 }

        func post(_ submitted: Any, _ label: String) throws -> ClipsPlan.Card {
            let row: [String: Any] = ["clipId": "a", "channelId": "best", "platform": "tiktok", "at": "2026-12-26T10:00:00.000Z", "state": "published", "group": "out", "title": "Out", "say": NSNull(), "keeper": NSNull(), "ai": false, "disclosure": label, "submittedAt": submitted, "url": "https://example.com/1", "usd": NSNull(), "views": NSNull(), "jobId": NSNull(), "stopped": false, "acts": ["open"]]
            return try JSONDecoder().decode(ClipsPlan.Card.self, from: JSONSerialization.data(withJSONObject: ["clipId": "a", "at": "2026-12-26T10:00:00.000Z", "group": "out", "usd": 0, "rows": [row]] as [String: Any]))
        }
        XCTAssertEqual(try post(NSNull(), "paid").label, "paid")
        XCTAssertNil(try post(NSNull(), "none").label)
        XCTAssertNil(shell.linkSays(try post(NSNull(), "paid")), "without a programme nobody waits for a link")
        XCTAssertEqual(shell.linkSays(try post("2026-12-27T10:00:00.000Z", "paid"))?.words, "Link sent 27 December")
        shell.sentLink(of: try post(NSNull(), "paid").rows[0])
        try await until("the note") { backend.calls.contains("publication.add") }
    }

    /// "Text to post" without an account named a command that does not exist, and there was no other way on (function check 4).
    func testTheTextPageMakesTheFirstAccountItself() async throws {
        let (shell, _) = try await openShell()
        shell.work.overview.value.map { var none = $0; none.channels = []; shell.work.overview = .loaded(none) }
        shell.open(text: "laugh")
        let before = try XCTUnwrap(shell.text)
        XCTAssertTrue(before.channels.isEmpty)
        before.type(text: "My own words")
        let made = try JSONDecoder().decode(ClipsChannel.self, from: Data(#"{"id":"mine","name":"Mine","scope":{"kind":"mixed","slug":null,"agreement":null},"accounts":[{"platform":"tiktok","url":"https://www.tiktok.com/@mine"}]}"#.utf8))
        shell.work.overview.value.map { var some = $0; some.channels = [made]; shell.work.overview = .loaded(some) }
        // The account can also come from the page Posting, and then this page is opened again.
        shell.close()
        shell.open(text: "laugh")
        XCTAssertEqual(shell.text?.channel, "mine")
        XCTAssertEqual(shell.text?.text, "My own words", "what he typed stays")
        XCTAssertEqual(shell.inner, .text("laugh"))
        // No page tells a person to go to a terminal for something that the window can do.
        let pages = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../Sources/Parts/Clips/Pages/TextPage.swift").standardizedFileURL
        if let text = try? String(contentsOf: pages, encoding: .utf8) { XCTAssertFalse(text.contains("tools clips")) }
    }

    /// Half of a plus stood under a card or under another plus.
    func testAPlusIsNeverCovered() {
        let cards: [(x: CGFloat, width: CGFloat)] = [(100, 118), (230, 118)]
        let found = NightField.pluses([30, 40, 110, 210, 224, 340, 500, 502, 690], beside: cards, in: 704)
        for place in found {
            for card in cards { XCTAssertTrue(place.x <= card.x - 13 || place.x >= card.x + card.width + 13, "\(place.x) is under a card") }
            XCTAssertTrue((13...691).contains(place.x))
        }
        for (left, right) in zip(found.map(\.x).sorted(), found.map(\.x).sorted().dropFirst()) { XCTAssertGreaterThanOrEqual(right - left, 26) }
        XCTAssertEqual(found.first { $0.moments.contains(6) }?.moments, [6, 7], "two at one place are one with a number")
        XCTAssertTrue(NightField.pluses([150], beside: [(8, 688)], in: 704).isEmpty, "where there is no room the number in the head counts it")
    }
}
