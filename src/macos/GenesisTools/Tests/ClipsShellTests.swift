import AppKit
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The window around the pages: places, the clip on the stage, Keep and Drop with ⌘Z, and quick changes of the page.
@MainActor
final class ClipsShellTests: ClipsWindowCase {
    static let clips = ["laugh", "shout", "chat"]

    static func card(_ id: String, _ reason: ClipsReason = .laugh, stage: String = "new", at second: Double = 600, origin: String = "app", ready: Bool = true) -> [String: Any] {
        let own: [String: Any] = ["signal": reason.rawValue, "reason": reason.rawValue, "score": 0.9, "weight": 3, "count": NSNull(), "fromSec": 3, "toSec": 5, "say": "he laughs"]
        let theirs: [String: Any] = ["signal": "viewers", "reason": "viewers", "score": 0.4, "weight": 3, "count": 24, "fromSec": 0, "toSec": 30, "say": "24 clipped it"]
        var card: [String: Any] = ["clipId": id, "title": "Clip \(id)", "streamer": "alice-live", "durationSec": 30, "stage": stage, "ready": ready, "atSec": second]
        card["recordingId"] = "rec-1"
        card["origin"] = origin
        card["main"] = reason.rawValue
        card["warnings"] = [Any]()
        card["sound"] = [0.1, 0.8, 0.3]
        card["createdAt"] = "2026-12-28T03:00:00.000Z"
        card["why"] = [own, theirs]
        for empty in ["step", "decidedBy", "gone", "poster", "preview", "cover"] { card[empty] = NSNull() }
        if !ready { card["step"] = "Finding the face" }
        return card
    }

    static let draft: [String: Any] = {
        var draft: [String: Any] = ["clipId": "laugh", "title": "", "durationSec": 1, "state": "draft", "ready": true, "reasons": [Any](), "notes": [Any]()]
        for empty in ["streamer", "poster", "preview"] { draft[empty] = NSNull() }
        return draft
    }()

    static func today(_ clips: [[String: Any]]) -> [String: Any] {
        let chat: [Double] = (0..<60).map { Double($0 % 7) / 7 }
        let moment: [String: Any] = ["id": "m1", "atSec": 9000, "say": "the chat was fast"]
        var stream: [String: Any] = ["recordingId": "rec-1", "title": "A long night", "streamer": "alice-live", "name": "Alice Live", "durationSec": 18000]
        stream["startedAt"] = "2026-12-27T20:00:00.000Z"
        stream["chat"] = chat
        stream["sound"] = NSNull()
        stream["peaks"] = [Any]()
        stream["moments"] = [moment]
        stream["note"] = NSNull()
        stream["clips"] = clips
        var today: [String: Any] = ["since": "2026-12-27T08:00:00.000Z", "streams": clips.isEmpty ? [] : [stream]]
        for list in ["posts", "asks", "views", "live", "unreadable"] { today[list] = [Any]() }
        return today
    }

    func testTodayOpensOnTheFirstClipThatWaits() async throws {
        let (shell, _) = try await openShell([Self.card("a", stage: "kept", at: 100), Self.card("b", at: 200, ready: false), Self.card("c", at: 300)])
        XCTAssertEqual(shell.place, .today)
        XCTAssertEqual(shell.chosen, "c", "a decided clip and one that is still made are passed over")
        XCTAssertNil(shell.work.clipID, "the editor opens nothing by itself")
    }

    func testKeepIsSavedAndTheNextClipComes() async throws {
        let (shell, backend) = try await openShell()
        XCTAssertEqual(shell.chosen, "laugh")
        shell.decideChosen(.kept)
        XCTAssertEqual(shell.card("laugh").map(shell.stage), .kept, "the stamp does not wait for the service")
        try await until("the next clip") { shell.chosen == "shout" }
        try await until("the save") { backend.calls.contains("draft.set") }
        shell.undo()
        XCTAssertEqual(shell.card("laugh").map(shell.stage), .new)
        XCTAssertEqual(shell.chosen, "laugh", "⌘Z goes back to the clip that it changes")
        shell.redo()
        XCTAssertEqual(shell.card("laugh").map(shell.stage), .kept)
    }

    func testASecondPressCountsDuringTheStamp() async throws {
        let (shell, _) = try await openShell()
        shell.decideChosen(.kept)
        shell.choose("shout", plays: false)
        shell.decideChosen(.dropped)
        XCTAssertEqual(Self.clips.compactMap { shell.card($0).map(shell.stage) }, [.kept, .dropped, .new])
        try await until("the last one") { shell.chosen == "chat" }
    }

    func testARefusedDecisionGoesBackAndSaysWhy() async throws {
        let (shell, backend) = try await openShell()
        backend.failures["draft.set"] = ClipsFailure(sentence: "The disk is full.")
        shell.decideChosen(.kept)
        try await until("the way back") { shell.card("laugh").map(shell.stage) == .new }
        XCTAssertEqual(shell.work.notice?.text, "The disk is full.")
    }

    func testTheAnswerOfADecisionReplacesTheCardAndTakingItBackIsNull() async throws {
        var kept = Self.card("laugh", stage: "kept")
        kept["decidedBy"] = "you"
        let (shell, backend) = try await openShell(more: ["clip.decide": ["clip": kept]])
        shell.decideChosen(.kept)
        try await until("the answer") { shell.card("laugh")?.decidedBy == "you" }
        XCTAssertEqual(shell.card("laugh")?.stage, .kept)
        XCTAssertFalse(backend.calls.contains("draft.set"))
        let back = try JSONEncoder().encode(ClipsAPI.Decide.Params(clipId: "laugh", is: nil))
        XCTAssertTrue(String(decoding: back, as: UTF8.self).contains("\"is\":null"))
    }

    func testAClipThatIsOutCannotBeDropped() async throws {
        let (shell, backend) = try await openShell([Self.card("a", stage: "out"), Self.card("b", stage: "planned")])
        shell.decide("a", .dropped)
        shell.decide("b", .dropped)
        XCTAssertFalse(backend.calls.contains("draft.set"))
    }

    func testAFailedReadSaysSoAndTheNextOneFillsThePage() async throws {
        let backend = try fixture()
        backend.pages = try pages(["today.get": Self.today([Self.card("a")])])
        backend.failures["today.get"] = ClipsFailure(sentence: "No answer.")
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        try await until("the failure") { shell.today.failure != nil }
        backend.failures = [:]
        await shell.readPage()
        XCTAssertEqual(shell.today.value?.clips.count, 1)
        backend.failures["today.get"] = ClipsFailure(sentence: "No answer.")
        await shell.readPage()
        XCTAssertNotNil(shell.today.value, "a later failure leaves the page as it is")
    }

    /// A clip that somebody cut by hand has no reason. It was shown as "He goes quiet", which nobody had measured.
    func testAClipWithoutAReasonIsNeverGivenOne() async throws {
        var byHand = Self.card("hand", origin: "person"), old = Self.card("old"), newer = Self.card("newer")
        for key in ["why", "warnings"] { byHand[key] = [Any]() }
        byHand["main"] = NSNull()
        (old["main"], old["why"]) = (NSNull(), [Any]())
        let unknown: [String: Any] = ["signal": "dance", "reason": "dance", "score": 0.9, "weight": 3, "count": NSNull(), "fromSec": 0, "toSec": 3, "say": "he dances"]
        (newer["main"], newer["why"]) = ("dance", [unknown])
        let (shell, _) = try await openShell([byHand, old, newer, Self.card("laugh")])
        shell.go(.clips)
        try await until("the wall") { shell.clips.value != nil }
        let cards = Dictionary(uniqueKeysWithValues: (shell.clips.value ?? []).map { ($0.id, $0) })
        XCTAssertNil(cards["hand"]?.reason)
        XCTAssertEqual(cards["hand"]?.words, "Cut by hand")
        XCTAssertNil(cards["hand"]?.happens)
        XCTAssertNil(cards["old"]?.reason)
        XCTAssertEqual(cards["old"]?.words, "", "an old clip without numbers says nothing about itself")
        XCTAssertEqual(cards["newer"]?.reason, .other, "a word of a newer service is no known reason")
        XCTAssertEqual(cards["newer"]?.words, "he dances")
        for reason in ClipsReason.allCases where reason != .laugh && reason != .other {
            shell.filter = .reason(reason)
            XCTAssertEqual(shell.shownClips.map(\.id), reason == .viewers ? ["laugh"] : [], "\(reason)")
        }
        shell.filter = .byHand
        XCTAssertEqual(shell.shownClips.map(\.id), ["hand"])
        XCTAssertNil(SignDrawing.shapes[.other], "there is no sign for what nobody knows")
    }

    func testThePostIsOnePageAndLeadsBackToTheEditor() async throws {
        let (shell, _) = try await openShell()
        shell.open(clip: "laugh")
        shell.work.goToPost?("laugh")
        XCTAssertEqual(shell.inner, .text("laugh"))
        XCTAssertEqual(shell.text?.clip, "laugh")
        shell.close()
        XCTAssertEqual(shell.inner, .clip("laugh"), "back to where he came from")
        shell.close()
        XCTAssertNil(shell.inner)
    }

    func testOnlyAPostWithAUsualCanBeBetterThanUsual() throws {
        var today = Self.today([Self.card("a")])
        func row(_ id: String, _ now: Int, _ usual: Any) -> [String: Any] { ["clipId": id, "platform": "tiktok", "now": now, "more": 10, "usual": usual] }
        func best(_ rows: [[String: Any]]) throws -> String? {
            today["views"] = rows
            return try JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: today)).best?.clipId
        }
        XCTAssertNil(try best([row("a", 90_000, NSNull())]), "nobody knows what is usual")
        XCTAssertNil(try best([row("a", 800, 799.5)]))
        XCTAssertEqual(try best([row("a", 2140, 800), row("b", 900, 100.5), row("c", 5, NSNull())]), "b")
    }

    /// "Stop all" was shown as done while a run went on. The truth is what still runs, never the press.
    /// The pictures of the moments are read from the site by the window itself, where no register of the service reaches.
    func testStopAllHoldsThePicturesThatTheWindowLoads() throws {
        let web = SpikeThumbnails()
        web.use(URL(string: "http://127.0.0.1:9/recording.m3u8"))
        web.want(5)
        XCTAssertTrue(web.isReading)
        web.isHeld = true
        XCTAssertFalse(web.isReading)
        web.want(9)
        XCTAssertFalse(web.isReading, "nothing new begins while all work is stopped")
        web.isHeld = false
        XCTAssertTrue(web.isReading, "it goes on by itself after Go on")
        web.forget()

        let file = SpikeThumbnails()
        file.isHeld = true
        file.use(URL(fileURLWithPath: "/invented/movie.mp4"))
        file.want(5)
        XCTAssertTrue(file.isReading, "a file of this Mac loads nothing")
        file.forget()
    }

    func testWorkSaysWhoDidItWhenThatWasNotThePersonHimself() {
        XCTAssertNil(ClipsWorkList.Actor(kind: "person", name: nil).says)
        XCTAssertEqual(ClipsWorkList.Actor(kind: "app", name: "watch alice-live").says, "By itself.")
        XCTAssertEqual(ClipsWorkList.Actor(kind: "agent", name: "helper").says, "By an agent, Helper.")
        XCTAssertEqual(ClipsWorkList.Actor(kind: "agent", name: "claude-code").says, "By an agent, Claude Code.")
    }

    func testStopAllIsDoneOnlyWhenTheLastProgramEnded() throws {
        func list(_ paused: Bool, stopping: Bool = false, _ jobs: [(kind: String, label: String, state: String)]) throws -> ClipsWorkList {
            let rows: [[String: Any]] = jobs.enumerated().map { index, job in
                let own: [String: Any] = ["id": "\(index)", "kind": job.kind, "label": job.label, "state": job.state, "target": [String: Any]()]
                var row: [String: Any] = ["job": own, "by": ["kind": "app"], "first": false, "idle": false]
                for empty in ["step", "waits", "leftSec", "stuck", "detail"] { row[empty] = NSNull() }
                return row
            }
            return try JSONDecoder().decode(ClipsWorkList.self, from: JSONSerialization.data(withJSONObject: ["paused": paused, "stopping": stopping, "program": NSNull(), "rows": rows, "asks": [Any]()] as [String: Any]))
        }
        let cut = (kind: "prepare", label: "Clips of A long night", state: "running"), waits = (kind: "clip.export", label: "An export", state: "queued"), post = (kind: "post.start", label: "Bridge to TikTok", state: "running")
        XCTAssertEqual(try list(false, [cut]).halt, .going)
        XCTAssertNil(try list(false, [cut]).stopSays)
        XCTAssertEqual(try list(true, stopping: true, [cut, waits]).stopSays, "Stopping… Still ends: Clips of A long night.")
        XCTAssertEqual(try list(true, stopping: true, [post]).stopSays, "Stopping… Bridge to TikTok is on its way to the site and cannot be stopped any more.")
        XCTAssertEqual(try list(true, [waits]).halt, .stopped)
        XCTAssertEqual(try list(true, stopping: true, [waits]).stopSays, "Stopping…", "between two steps of a run nothing is named")
    }

    func testAMessageLeadsToItsClip() async throws {
        let (shell, _) = try await openShell()
        shell.work.notice = .init(text: "The clip is cut.", link: .clip("shout"), stays: true)
        shell.follow(try XCTUnwrap(shell.work.notice?.link))
        XCTAssertEqual(shell.inner, .clip("shout"))
        XCTAssertNil(shell.work.notice)
    }

    func testAPostThatIsOutIsAskedForItsLinkOnce() async throws {
        for (text, address) in [(" https://www.tiktok.com/@alice/video/1\n", "https://www.tiktok.com/@alice/video/1"), ("youtu.be/abc", "https://youtu.be/abc"),
                                ("https://www.tiktok.com/", nil), ("no link", nil), ("file:///tmp/a", nil), ("", nil)] as [(String, String?)] {
            XCTAssertEqual(PostLink.address(text), address, text)
        }
        let backend = LinkBackend(), model = PostingModel(backend: backend)
        var row: [String: Any] = ["clipId": "a", "channelId": "c", "platform": "tiktok", "state": "needs-person", "group": "you", "title": "", "ai": false, "stopped": false, "acts": ["done"]]
        row["at"] = "2026-12-28T18:00:00.000Z"
        let card = try JSONDecoder().decode(ClipsPlan.Card.self, from: JSONSerialization.data(withJSONObject: ["clipId": "a", "at": "2026-12-28T18:00:00.000Z", "group": "you", "usd": 0, "rows": [row]]))
        model.act(.done, on: card)
        try await wait { model.linkless.map(\.id) == ["a/tiktok"] }
        model.act(.done, on: card)
        try await wait { backend.links.count == 2 }
        XCTAssertEqual(model.linkless.count, 1, "one post is asked about once")
        model.give(link: "https://www.tiktok.com/@alice/video/1", to: card.rows[0])
        try await wait { model.linkless.isEmpty }
        XCTAssertEqual(backend.links, [nil, nil, "https://www.tiktok.com/@alice/video/1"])
        model.act(.done, on: card)
        try await wait { model.linkless.count == 1 }
        model.give(link: nil, to: card.rows[0])
        XCTAssertTrue(model.linkless.isEmpty, "not now")
    }

    func testASavedLinkReachesAnOlderWeekAndARefusedOneKeepsTheQuestion() async throws {
        let backend = LinkBackend(), model = PostingModel(backend: backend)
        backend.methods = [ClipsAPI.Plan.name]
        var row: [String: Any] = ["clipId": "a", "channelId": "c", "platform": "tiktok", "state": "needs-person", "group": "you", "title": "", "ai": false, "stopped": false, "acts": ["done"]]
        row["at"] = "2026-12-28T18:00:00.000Z"
        let card = try JSONDecoder().decode(ClipsPlan.Card.self, from: JSONSerialization.data(withJSONObject: ["clipId": "a", "at": "2026-12-28T18:00:00.000Z", "group": "you", "usd": 0, "rows": [row]]))
        model.act(.done, on: card)
        try await wait { model.linkless.count == 1 }
        model.walk(-1)
        try await wait { backend.olderPlans == 1 }
        backend.isRefusing = true
        let refused = await model.give(link: "https://youtu.be/abc", to: card.rows[0]).value
        XCTAssertFalse(refused, "the field keeps the link")
        XCTAssertEqual(model.linkless.count, 1)
        backend.isRefusing = false
        let before = backend.olderPlans
        let saved = await model.give(link: "https://youtu.be/abc", to: card.rows[0]).value
        XCTAssertTrue(saved)
        XCTAssertEqual(backend.olderPlans, before + 1, "the older week on the stage is read again")
    }

    func testTheLinkQuestionNamesItsClip() {
        XCTAssertEqual(PostLinkBand.headline(clip: "The bridge", platform: "tiktok"), "The bridge is out on TikTok")
        XCTAssertEqual(PostLinkBand.headline(clip: nil, platform: "tiktok"), "It is out on TikTok")
    }

    private func wait(_ what: String = "the answer", until isTrue: () -> Bool) async throws {
        for _ in 0..<200 where !isTrue() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(isTrue(), what)
    }

    func testPaperFliesOnlyWhenASiteMadeItPublicWhileWeLooked() throws {
        func plan(_ state: String, _ group: String, clip: String = "a") throws -> ClipsPlan {
            var row: [String: Any] = ["clipId": clip, "channelId": "c", "platform": "tiktok", "state": state, "group": group, "title": "", "ai": false, "stopped": false, "acts": [String]()]
            row["at"] = "2026-12-28T18:00:00.000Z"
            for empty in ["say", "keeper", "url", "usd", "views", "jobId"] { row[empty] = NSNull() }
            let card: [String: Any] = ["clipId": clip, "at": "2026-12-28T18:00:00.000Z", "group": group, "usd": 0, "rows": [row]]
            let answer: [String: Any] = ["days": [["day": "2026-12-28", "cards": [card]] as [String: Any]], "clock": ["daemon": true, "armed": true, "paused": false]]
            return try JSONDecoder().decode(ClipsPlan.self, from: JSONSerialization.data(withJSONObject: answer))
        }
        let waits = try plan("planned", "waits"), out = try plan("published", "out")
        XCTAssertEqual(PostingModel.out(from: waits, to: out).count, 1)
        XCTAssertTrue(PostingModel.out(from: nil, to: out).isEmpty, "what was out before the window opened is old news")
        XCTAssertTrue(PostingModel.out(from: out, to: out).isEmpty, "once")
        XCTAssertTrue(PostingModel.out(from: waits, to: try plan("scheduled", "waits")).isEmpty, "the site has it, and nobody can see it yet")
        XCTAssertTrue(PostingModel.out(from: try plan("planned", "waits", clip: "b"), to: out).isEmpty, "a post of an older week that is only read now")
        XCTAssertEqual(Paper.burst("a"), Paper.burst("a"))
        XCTAssertEqual(Paper.burst("a").count, 24)
    }

    func testTheSoundsAreShortAndNeverLoud() {
        for sound in ClipsSounds.Sound.allCases {
            let samples = ClipsSounds.samples(of: sound)
            XCTAssertLessThan(Double(samples.count) / 44_100, 0.25)
            XCTAssertLessThanOrEqual(samples.map(abs).max() ?? 0, 1)
            XCTAssertGreaterThan(samples.map(abs).max() ?? 0, 0.1, "\(sound) can be heard")
            XCTAssertEqual(ClipsSounds.wave(samples).count, 44 + samples.count * 2)
        }
    }

    func testTheExportSaysOnceHowMuchLouderItIs() {
        XCTAssertEqual(ClipsLoudness(from: -20.6, to: -14.4).say, "Louder: -20.6 to -14.4.")
        XCTAssertEqual(ClipsLoudness(from: -9, to: -14).say, "Quieter: -9.0 to -14.0.")
        XCTAssertNil(ClipsLoudness(from: -14.2, to: -14).say)
        XCTAssertNil(ClipsLoudness(from: nil, to: -14).say)
    }

    func testACardPlaysAtItsReason() async throws {
        let (shell, _) = try await openShell([ClipsShellTests.card("a")])
        XCTAssertEqual(try XCTUnwrap(shell.onStage).bestSecond, 2.6, accuracy: 0.01, "a little before he laughs at 0:03")
    }

    func testTheNightShowsWhatTheServiceSaysAndNothingOfDeleting() async throws {
        let answer: [String: Any] = ["hours": ["from": "23:00", "to": "08:00"], "awayMin": 15, "waiting": 16, "keepFreeGb": 20, "batteryAbove": 50, "mostLoad": NSNull(), "dropDays": 7, "outDays": 14, "say": "Works from 23:00 to 8:00."]
        let (shell, backend) = try await openShell(more: ["night.get": answer, "night.set": answer])
        let model = NightModel(backend: shell.backend)
        await model.read()
        XCTAssertEqual(model.night.value?.say, "Works from 23:00 to 8:00.")
        XCTAssertEqual(model.night.value?.batteryAbove, 50)
        XCTAssertNil(model.night.value?.mostLoad)
        model.set(.init(awayMin: 20))
        try await until("the save") { backend.calls.contains("night.set") }
        let any = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClipsAPI.NightSet.Params(hours: .any))) as? [String: Any]
        XCTAssertEqual(any?.keys.sorted(), ["hours"], "null is written, and what did not change is left out")
        XCTAssertTrue(any?["hours"] is NSNull)
        let power = try JSONSerialization.jsonObject(with: JSONEncoder().encode(ClipsAPI.NightSet.Params(batteryAbove: .off, mostLoad: .at(200)))) as? [String: Any]
        XCTAssertEqual(power?.keys.sorted(), ["batteryAbove", "mostLoad"])
        XCTAssertTrue(power?["batteryAbove"] is NSNull)
        XCTAssertEqual(NightModel.moved("23:30", by: 1), "00:00")
        XCTAssertEqual(NightModel.moved("00:00", by: -1), "23:30")
    }

    func testTheNightOfAnOlderServiceSaysSo() async throws {
        let (shell, _) = try await openShell()
        let model = NightModel(backend: shell.backend)
        await model.read()
        XCTAssertNil(model.night.value)
        XCTAssertEqual(model.night.failure?.isUnknownMethod, true)
    }

    func testTheMonthHoldsWholeWeeksAndTheHeadKeepsTheNumbersOfNow() async throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Prague"))
        let first = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 3, day: 1)))
        let days = PostingModel.days(ofMonth: first, calendar)
        XCTAssertEqual(days.count, 42, "March 2026 begins on a Sunday, so it needs six weeks")
        XCTAssertEqual(PostingModel.name(days[0], calendar), "2026-02-23")
        XCTAssertEqual(PostingModel.name(days[41], calendar), "2026-04-05", "also over the change to summer time")
        let (shell, _) = try await openShell(more: ["post.plan": ["days": [Any](), "clock": ["daemon": true, "armed": true, "paused": false]]])
        shell.go(.posting)
        try await until("the week") { shell.posting.plan.value != nil }
        shell.posting.face = .month
        try await until("the month") { shell.posting.walked.value != nil }
        shell.posting.open(day: days[20], card: nil)
        XCTAssertEqual(shell.posting.face, .week)
        XCTAssertFalse(shell.posting.isThisWeek)
        shell.posting.goToday()
        XCTAssertTrue(shell.posting.isThisWeek)
        XCTAssertNotNil(shell.posting.plan.value)
    }

    /// The answer of clip.list for a clip whose movie was moved away, as the service of 2026-12-28 gives it.
    func testAClipWhoseMovieIsGoneSaysSoAndCanOnlyBeDropped() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("gone-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        var lost = Self.card("lost", ready: false)
        lost["step"] = NSNull()
        lost["gone"] = "The movie of this clip was moved or deleted."
        lost["missing"] = ["state": "movie-gone", "path": "\(folder.path)/clips/a: b/lost.mp4", "canLoad": false, "whyNot": "The site does not have it any more."] as [String: Any]
        var found = Self.card("lost")
        found["preview"] = "/dev/null/lost.mp4"
        let (shell, backend) = try await openShell([Self.card("a"), lost], more: ["clip.movie.find": ["clip": found]])
        XCTAssertEqual(shell.chosen, "a", "a clip that plays comes first")
        shell.step(1)
        let card = try XCTUnwrap(shell.onStage)
        XCTAssertEqual(card.id, "lost")
        XCTAssertEqual(card.reason, .laugh, "why it was chosen is still true")
        XCTAssertEqual(card.goneFolder?.standardizedFileURL.path, folder.standardizedFileURL.path, "the nearest folder that is still there")
        shell.decideChosen(.kept)
        XCTAssertEqual(shell.stage(of: card), .new)
        XCTAssertEqual(shell.work.notice?.isError, true)
        XCTAssertTrue(shell.kept.isEmpty)
        shell.open(clip: "lost")
        XCTAssertNil(shell.inner, "there is nothing to edit")
        shell.decideChosen(.dropped)
        XCTAssertEqual(shell.stage(of: card), .dropped)
        shell.undo()
        shell.useMovie(at: "/somewhere/lost.mp4", for: "lost")
        try await until("the movie that he showed") { shell.card("lost")?.gone == nil }
        XCTAssertTrue(backend.calls.contains("clip.movie.find"))
        XCTAssertNil(shell.card("lost")?.missing)
        XCTAssertEqual(shell.onStage?.ready, true, "it can be kept again")
    }

    /// A clip that lost parts plays and can be kept, says so first, and the site can give it again.
    func testAClipThatLostPartsSaysSoAndIsLoadedAgain() async throws {
        let what = "This file has 4 holes, 8.2 s are missing.", say = "\(what) Load it again."
        var holed = Self.card("holed")
        holed["warnings"] = [["kind": "holes", "short": "8.2 s are missing", "say": say]]
        holed["lost"] = ["say": say, "what": what, "holes": 4, "missingSec": 8.2, "atSec": 3.2, "canLoad": true, "whyNot": NSNull()] as [String: Any]
        let job: [String: Any] = ["id": "again", "kind": "clip.movie", "label": "Loading", "state": "queued", "target": ["clipId": "holed"]]
        let (shell, backend) = try await openShell([holed], more: ["clip.movie.load": ["job": job]])
        let card = try XCTUnwrap(shell.onStage)
        XCTAssertEqual(card.lost, .init(say: say, what: what, canLoad: true))
        XCTAssertEqual(card.warnings.first?.say, say)
        shell.loadMovie(of: card)
        try await until("the site is asked") { backend.calls.contains("clip.movie.load") }
        XCTAssertEqual(shell.onStage?.ready, true)
    }

    /// Without the pointer: the tabs of a page, the places of the list, and the tiles of Looks.
    func testEveryPageIsReachedByTheKeysAlone() async throws {
        let rows = TileRows([["a", "b"], ["c", "d", "e", "f", "g"]], columns: 3)
        XCTAssertEqual(rows.rows, [["a", "b"], ["c", "d", "e"], ["f", "g"]])
        XCTAssertEqual(rows.step(from: "b", across: 0, down: 1), "d")
        XCTAssertEqual(rows.step(from: "e", across: 0, down: 1), "g", "a short row takes its last one")
        XCTAssertEqual(rows.step(from: "b", across: 1, down: 0), "c")
        XCTAssertEqual(rows.step(from: "g", across: 1, down: 0), "g")
        XCTAssertEqual(rows.step(from: "gone", across: 1, down: 0), "a")
        XCTAssertNil(TileRows([], columns: 3).step(from: nil, across: 1, down: 0))
        let (shell, _) = try await openShell()
        XCTAssertFalse(shell.hasTabs)
        var seen: [ShellModel.Place] = [shell.place]
        for _ in 0..<(ShellModel.Place.fixed.count + shell.streamers.count) {
            shell.stepPlace(1)
            seen.append(shell.place)
        }
        XCTAssertEqual(seen.first, seen.last, "it goes round")
        XCTAssertEqual(Set(seen).count, ShellModel.Place.fixed.count + shell.streamers.count)
        shell.go(.looks)
        XCTAssertTrue(shell.hasTabs)
        shell.stepTab(-1)
        XCTAssertEqual(shell.looks.tab, .sounds)
        shell.stepTab(-1)
        XCTAssertEqual(shell.looks.tab, .layouts)
        XCTAssertFalse(shell.walksTiles(36), "nothing is pointed at yet, so Return takes nothing")
        XCTAssertTrue(shell.walksTiles(124))
        XCTAssertEqual(shell.looks.start.pointedLayout, StartModel.layouts[0].id)
        XCTAssertTrue(shell.walksTiles(36))
        shell.go(.today)
        XCTAssertFalse(shell.walksTiles(124), "elsewhere the arrows go from clip to clip")
    }

    func testAStreamSaysOnlyWhatIsKnownOfIt() throws {
        func lead(_ change: (inout [String: Any]) -> Void) throws -> String {
            var today = Self.today([Self.card("a")])
            var stream = try XCTUnwrap((today["streams"] as? [[String: Any]])?.first)
            change(&stream)
            today["streams"] = [stream]
            let read = try JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: today))
            return TodayHead.lead(read, done: 0, open: 1, kept: 0)
        }
        XCTAssertEqual(try lead { $0["startedAt"] = NSNull() }, "Alice Live streamed for five hours.")
        XCTAssertEqual(try lead { ($0["startedAt"], $0["durationSec"]) = (NSNull(), 0) }, "Alice Live streamed.")
        XCTAssertEqual(try lead { ($0["startedAt"], $0["durationSec"], $0["name"]) = (NSNull(), 0, "") }, "Somebody streamed.")
    }

    func testAClipWithoutItsSecondHasNoPlaceOnTheHill() throws {
        var card = Self.card("a")
        card["atSec"] = NSNull()
        let today = try JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: Self.today([card, Self.card("b", at: 900)])))
        XCTAssertEqual(today.streams[0].ofNight.map(\.id), ["b"])
        XCTAssertEqual(today.streams[0].withoutHour.map(\.id), ["a"], "it stands in a row and not at the start of the night")
    }

    func testNothingPlaysUntilAPersonPlaysIt() async throws {
        defaults.set(true, forKey: ClipsPreferences.playOnSelect.key)
        let (shell, _) = try await openShell()
        XCTAssertEqual(shell.chosen, "laugh")
        XCTAssertFalse(shell.player.isPlaying, "the window chose the first clip, and that makes no sound")
        XCTAssertTrue(shell.playsChosen)
        shell.work.defaults.set(false, forKey: ClipsPreferences.playOnSelect.key)
        XCTAssertFalse(shell.playsChosen, "the setting counts for a click too")
        let before = shell.player.muted
        XCTAssertTrue(ShellKey.sound.run(on: shell))
        XCTAssertEqual(shell.player.muted, !before)
        XCTAssertEqual(ClipsPlayer(defaults: defaults, silent: true).muted, !before, "it stays like that after a new start")
    }

    /// The real service says "19 viewers made a clip of it", which has no shorter form. The card stopped the app for that.
    func testACardWhoseWordsHaveNoShortFormIsDrawn() async throws {
        var card = Self.card("a", .viewers, origin: "viewers")
        let why: [String: Any] = ["signal": "viewers", "reason": "viewers", "score": 0.9, "weight": 3, "count": NSNull(), "fromSec": 0, "toSec": 30, "say": "the chat and 19 viewers liked it"]
        card["why"] = [why]
        let (shell, _) = try await openShell([card])
        XCTAssertEqual(shell.onStage?.words, "the chat and 19 viewers liked it")
        XCTAssertEqual(shell.onStage?.words, shell.onStage?.shortWords, "only a whole \"he\" goes")
        let host = NSHostingView(rootView: ClipCell(shell: shell, card: try XCTUnwrap(shell.onStage)).environment(\.clipsSkin, .cutouts))
        host.frame = NSRect(x: 0, y: 0, width: 160, height: 260)
        host.layoutSubtreeIfNeeded()
        XCTAssertGreaterThan(host.fittingSize.height, 0)
    }

    func testTheFirstSentenceCallsAFolderNoStream() async throws {
        var folder = Self.today([Self.card("a", .viewers, origin: "viewers"), Self.card("b", .viewers, origin: "viewers")])
        var streams = try XCTUnwrap(folder["streams"] as? [[String: Any]])
        streams[0]["recordingId"] = "folder-alice-1"
        streams.append(try XCTUnwrap((Self.today([Self.card("c")])["streams"] as? [[String: Any]])?.first))
        folder["streams"] = streams
        let today = try JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: folder))
        XCTAssertEqual(TodayHead.lead(today, done: 0, open: 3, kept: 0), "2 clips from viewers, 1 from the stream of 27 December.")
        XCTAssertEqual(TodayHead.lead(today, done: 3, open: 0, kept: 1), "3 looked at, 1 kept.")
    }

    func testAnOlderServiceGivesTheSamePageFromTheOverview() async throws {
        let backend = try fixture()
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        try await until("Today") { shell.today.value != nil }
        XCTAssertFalse(backend.calls.contains("today.get"))
        XCTAssertEqual(Set(shell.today.value?.streams.flatMap(\.clips).map(\.id) ?? []), Set((shell.work.overview.value?.drafts ?? []).map(\.id)), "nothing is lost")
        XCTAssertTrue(shell.today.value?.clips.contains { $0.id == "the-bridge" } == true)
        let bridge = shell.today.value?.clips.first { $0.id == "the-bridge" }
        XCTAssertEqual(bridge?.reason, .chat, "the first sentence is the reason")
        XCTAssertEqual(bridge?.viewers, 7)
        XCTAssertEqual(shell.streamers.map(\.slug), ["alice-live", "bob-plays", "streamer-a"], "somebody without a recording and a clip is no row")
        XCTAssertFalse(shell.can("clip.cover"))
    }

    func testAPageWithoutItsMethodSaysSoAndIsNeverEmptyOrInvented() async throws {
        let backend = try fixture()
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        try await until("Today") { shell.today.value != nil }
        shell.go(.posting)
        try await until("the week") { shell.posting.plan.failure != nil }
        XCTAssertEqual(shell.posting.plan.failure?.isUnknownMethod, true)
        shell.go(.streamer("alice-live"))
        try await until("the streamer") { shell.person?.page.value != nil && shell.person?.rules.failure != nil }
        XCTAssertEqual(shell.person?.rules.failure?.isUnknownMethod, true)
        XCTAssertFalse(shell.person?.can(ClipsAPI.Watch.name) ?? true, "so the page says nothing about what happens after a stream")
    }

    func testEscLeavesTheClipAndTheStageStays() async throws {
        let (shell, _) = try await openShell([Self.card("the-bridge")])
        shell.open(clip: "the-bridge")
        XCTAssertEqual(shell.work.clipID, "the-bridge")
        XCTAssertTrue(ShellKey.close.run(on: shell))
        XCTAssertNil(shell.inner)
        XCTAssertNil(shell.work.clipID)
        XCTAssertEqual(shell.chosen, "the-bridge")
        XCTAssertFalse(ShellKey.close.run(on: shell), "a second Esc is for the views")
    }

    func testTypedWordsOfAPostStayWhenThePageIsLeft() async throws {
        let (shell, _) = try await openShell([Self.card("the-bridge")])
        shell.open(text: "the-bridge")
        shell.text?.type(text: "He never saw it")
        shell.text?.add(tag: "#gta 6")
        shell.close()
        shell.open(text: "the-bridge")
        XCTAssertEqual(shell.text?.text, "He never saw it")
        XCTAssertEqual(shell.text?.tags.last, "gta6")
    }

    /// The function check of 2026-12-28 closed the app with "more Update Constraints in Window passes than there are views".
    /// Every page is laid out in a real window at many sizes, and each change comes before the last one has settled.
    func testQuickChangesOfThePageAndTheSizeNeverLoopTheLayout() async throws {
        var answers: [String: Any] = ["post.plan": ["days": [Any](), "clock": ["daemon": true, "armed": true, "paused": false]]]
        answers["recording.activity"] = ClipsRecordingTests.activity([ClipsRecordingTests.spike(1, 600, score: 9), ClipsRecordingTests.spike(2, 9000, score: 5)])
        let (shell, _) = try await openShell(more: answers)
        let window = ClipsWindow.makeWindow(shell: shell, size: NSSize(width: 1440, height: 900))
        window.alphaValue = 0
        window.setFrameOrigin(NSPoint(x: -4000, y: -4000))
        window.orderBack(nil)
        defer { window.orderOut(nil) }
        let places: [ShellModel.Place] = ShellModel.Place.fixed + [.streamer("alice-live"), .streamer("carol")]
        let sizes = [NSSize(width: 1100, height: 720), NSSize(width: 1239, height: 800), NSSize(width: 1240, height: 721), NSSize(width: 2200, height: 1300)]
        for round in 0..<60 {
            shell.go(places[round % places.count])
            if round % 5 == 0 { window.setContentSize(sizes[round / 5 % sizes.count]) }
            if round % 7 == 3 { shell.open(text: "laugh") }
            if round % 7 == 5 { shell.showsWork.toggle() }
            if round % 6 == 2 { shell.open(recording: "rec-1", at: round % 12 == 2 ? 9000 : nil) }
            if round % 6 == 4 { shell.step(round % 4 == 0 ? 1 : -1) }
            if round % 11 == 4 { shell.isListHidden.toggle() }
            window.layoutIfNeeded()
            if round % 3 == 0 { await Task.yield() }
        }
        try await Task.sleep(for: .milliseconds(200))
        window.layoutIfNeeded()
        let size = window.contentView?.frame.size
        XCTAssertEqual(size?.width, window.contentLayoutRect.width, "the content never made the window another size")
    }
}

extension ClipsWindowCase {
    func pages(_ answers: [String: Any]) throws -> PagesFixture {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("clips-pages-\(UUID().uuidString).json")
        try JSONSerialization.data(withJSONObject: answers).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        return try PagesFixture(file: file)
    }

    /// The window on invented answers, as far as Today.
    func openShell(_ clips: [[String: Any]]? = nil, more: [String: Any] = [:]) async throws -> (ShellModel, FixtureBackend) {
        let backend = try fixture(), rows = clips ?? ClipsShellTests.clips.map { ClipsShellTests.card($0) }
        var answers: [String: Any] = ["today.get": ClipsShellTests.today(rows), "clip.list": ["clips": rows], "draft.set": ["draft": ClipsShellTests.draft]]
        answers.merge(more) { _, new in new }
        backend.pages = try pages(answers)
        let shell = ShellModel(work: ClipsWindowModel(backend: backend, player: ClipsPlayer(defaults: defaults, silent: true), defaults: defaults))
        shell.start()
        try await until("Today") { shell.today.value != nil || shell.today.failure != nil }
        return (shell, backend)
    }
}

/// A service that knows one thing: which link each finished post got.
@MainActor
private final class LinkBackend: ClipsBackend {
    var onSignal: ((ClipsSignal) -> Void)?
    var methods: Set<String> = []
    private(set) var links: [String?] = []
    /// How often a week that is not the one of now was read.
    private(set) var olderPlans = 0
    var isRefusing = false
    func start() {}
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws {}
    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        if let asked = params as? ClipsAPI.Plan.Params, asked.from != nil { olderPlans += 1 }
        guard !isRefusing, let asked = params as? ClipsAPI.FinishPost.Params else { throw ClipsFailure(sentence: "No service.") }
        links.append(asked.url)
        let post: [String: Any] = ["clipId": asked.clipId, "channelId": "c", "platform": asked.platform, "state": "published", "url": asked.url ?? NSNull(), "afterwards": [String]()]
        return try JSONDecoder().decode(M.Result.self, from: JSONSerialization.data(withJSONObject: ["post": post]))
    }
}
