import AppKit
import SwiftUI
import XCTest
@testable import GenesisToolsClips

/// The polish of 2026-12-28: what the stage plays, what a card says, the questions of Today and the empty week.
@MainActor
final class ClipsPolishTests: ClipsWindowCase {
    private func card(_ id: String = "a", _ change: (inout [String: Any]) -> Void = { _ in }) throws -> ClipCard {
        try JSONDecoder().decode(ClipCard.self, from: JSONSerialization.data(withJSONObject: raw(id, change)))
    }

    private func raw(_ id: String, _ change: (inout [String: Any]) -> Void) -> [String: Any] {
        var raw = ClipsShellTests.card(id)
        change(&raw)
        return raw
    }

    private func mark(_ reason: String, _ from: Double, _ to: Double) -> [String: Any] { ["reason": reason, "fromSec": from, "toSec": to, "say": reason == "laugh" ? "He laughs" : "He shouts"] }

    // MARK: The stage

    /// Point 14: the stage began in front of the cut and had the length of the raw piece.
    func testAFinishedClipHasItsOwnLengthAndPicture() throws {
        let finished = try card { ($0["durationSec"], $0["playsSec"], $0["preview"], $0["movie"]) = (102.7, 30.3, "/clip.mp4", "/raw.mp4") }
        XCTAssertEqual(finished.stageSec, 30.3)
        XCTAssertEqual(finished.still, "/clip.mp4", "a frame of what is posted, and not of the wide movie")
        XCTAssertEqual(finished.plays, "/clip.mp4")
        XCTAssertEqual(try card { $0["playsSec"] = NSNull() }.stageSec, 30)
        let late = try card { ($0["playsSec"], $0["why"], $0["marks"]) = (12, [Any](), [self.mark("laugh", 11.5, 12)]) }
        XCTAssertEqual(late.bestSecond, 10, accuracy: 0.01, "two seconds fit before its end")
    }

    func testNoSignOfTheHillCoversAnotherOne() throws {
        let marks = try card { $0["marks"] = [self.mark("laugh", 10, 11), self.mark("laugh", 10.6, 12), self.mark("shout", 10.2, 11), self.mark("laugh", 29, 30)] }.hillMarks
        let places = StageMarks.places(marks, seconds: 30, width: 480)
        XCTAssertEqual(places.map(\.reason), [.laugh, .shout, .laugh])
        XCTAssertEqual(places[0].says, "He laughs, 0:10 to 0:11\nHe laughs, 0:10 to 0:12", "one sign says both")
        for (one, next) in zip(places, places.dropFirst()) { XCTAssertGreaterThanOrEqual(next.x - one.x, 32) }
        XCTAssertLessThanOrEqual(places.last?.x ?? 0, 440, "the last one stands inside the stage")
    }

    /// A clip that was changed is drawn once it rests on the stage, and one that cannot be drawn is not asked for again.
    func testAClipThatWasChangedIsDrawnAsItWillBePosted() async throws {
        let backend = try fixture()
        backend.pages = try pages(["clip.preview": ["status": "ready", "path": "/new.mp4", "spans": [Any]()]])
        let drawing = StageDrawing(backend: backend)
        drawing.rest = .milliseconds(20)
        var told = 0
        drawing.drawn = { told += 1 }
        let old = try card { $0["previewIsNow"] = false }
        let asked = { backend.calls.filter { $0 == "clip.preview" }.count }
        drawing.look(at: old, isHeld: true)
        drawing.look(at: try card { $0["previewIsNow"] = true }, isHeld: false)
        drawing.look(at: try card(), isHeld: false)
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(asked(), 0, "nothing is drawn while work is stopped, for a new one, or for a service that says nothing")
        drawing.look(at: old, isHeld: false)
        try await until("the picture") { told == 1 }
        XCTAssertNil(drawing.clip)
        backend.failures["clip.preview"] = ClipsFailure(sentence: "No.")
        for _ in 0..<2 {
            drawing.look(at: try card("b") { $0["previewIsNow"] = false }, isHeld: false)
            try await Task.sleep(for: .milliseconds(80))
        }
        XCTAssertEqual(asked(), 2)
        XCTAssertNil(drawing.clip)
    }

    // MARK: What a card says

    /// Points 11 and 20: twelve grey cards were "cut by hand", and a stamp lay on all fourteen.
    func testAClipCutByItsSecondsStillSaysWhatIsHeardInIt() throws {
        let heard = try card { ($0["why"], $0["main"], $0["origin"], $0["marks"]) = ([Any](), "laugh", "person", [self.mark("laugh", 1, 2), self.mark("shout", 3, 4), self.mark("laugh", 5, 6), self.mark("laugh", 9, 10)]) }
        XCTAssertEqual(heard.words, "he laughs 3 times")
        XCTAssertEqual(heard.shortWords, "laughs 3 times")
        XCTAssertTrue(heard.isByHand)
        XCTAssertEqual(try card { ($0["why"], $0["main"], $0["origin"]) = ([Any](), NSNull(), "person") }.words, "Cut by hand")
    }

    func testWhatIsTrueForAllIsNotSaid() async throws {
        let kept = { (id: String, by: String) in self.raw(id) { ($0["stage"], $0["decidedBy"]) = ("kept", by) } }
        let (shell, _) = try await openShell([kept("a", "claude"), kept("b", "claude")])
        await shell.readClips()
        let first = try XCTUnwrap(shell.card("a"))
        XCTAssertNil(shell.saysWho(first), "Claude kept them all")
        XCTAssertFalse(shell.stampsWall)
        let (other, _) = try await openShell([kept("a", "claude"), kept("b", "you"), raw("c") { _ in }])
        await other.readClips()
        XCTAssertEqual(other.saysWho(try XCTUnwrap(other.card("a"))), "Claude kept this one")
        XCTAssertNil(other.saysWho(try XCTUnwrap(other.card("b"))))
        XCTAssertTrue(other.stampsWall, "one waits for its word, so the kept ones are marked")
    }

    // MARK: Today

    private func asking(_ asks: [[String: Any]], _ clips: [[String: Any]]) -> [String: Any] {
        var today = ClipsShellTests.today([])
        today["asks"] = asks
        return ["today.get": today, "clip.list": ["clips": clips], "streamer.join": ["streamers": [Any]()], "streamer.separate": ["streamers": [Any]()]]
    }

    private let same: [String: Any] = {
        let undo: [String: Any] = ["method": "streamer.separate", "params": ["streamer": "alicetv"]]
        let yes: [String: Any] = ["label": "Yes, put them together", "method": "streamer.join", "params": ["streamer": "alicetv", "into": "alice"], "done": "alicetv is Alice now.", "undo": undo]
        return ["key": "same:alice:alicetv", "text": "Is alicetv the same person as Alice?", "costs": "Both have the same name.", "answers": [yes], "about": ["streamer": "alice"]]
    }()

    /// Point 16: one click joins two names, and Undo separates them.
    func testAnAnswerOfTodayCanBeTakenBack() async throws {
        let (shell, backend) = try await openShell([], more: asking([same], []))
        let ask = try XCTUnwrap(shell.today.value?.asks.first), answer = ask.answers[0]
        XCTAssertEqual(answer.streamer, "alicetv")
        shell.answer(ask, answer)
        try await until("the answer") { backend.calls.contains("streamer.join") && shell.work.notice != nil }
        XCTAssertEqual(shell.work.notice?.text, "alicetv is Alice now.")
        XCTAssertEqual(shell.work.notice?.link, .undo)
        XCTAssertEqual(shell.undoTitle, "Undo the Answer")
        shell.follow(.undo)
        try await until("the way back") { backend.calls.contains("streamer.separate") }
        XCTAssertNil(shell.undoTitle)
        XCTAssertEqual(shell.redoTitle, "Redo the Answer")
        let before = backend.calls.filter { $0 == "streamer.join" }.count
        shell.redo()
        try await until("the answer again") { backend.calls.filter { $0 == "streamer.join" }.count > before }
    }

    func testAQuestionThatHeSentAwayStaysAway() async throws {
        let (shell, _) = try await openShell([], more: asking([same], []))
        let today = try XCTUnwrap(shell.today.value)
        XCTAssertEqual(shell.quietAsks(today).count, 1)
        shell.putOff(today.asks[0])
        XCTAssertEqual(shell.quietAsks(today), [])
        XCTAssertEqual(ShellModel.savedPutOff(defaults), ["same:alice:alicetv"], "also after the window was closed")
    }

    func testTheNewestPutOffQuestionIsNeverTheOneThatIsForgotten() async throws {
        let (shell, _) = try await openShell([], more: asking([same], []))
        let today = try XCTUnwrap(shell.today.value), old = (0..<60).map { "old:\($0)" }
        shell.putOff = Set(old)
        shell.work.defaults.set(old, forKey: "clips.asksPutOff")
        shell.putOff(today.asks[0])
        XCTAssertEqual(shell.work.defaults.stringArray(forKey: "clips.asksPutOff"), Array(old.dropFirst()) + [today.asks[0].key])
    }

    /// Point 15: with fourteen kept clips the page said "You watch nobody yet".
    func testWithoutANewStreamTodayShowsWhatIsReadyToGoOut() async throws {
        let kept = ["a", "b"].map { raw($0) { $0["stage"] = "kept" } }
        let (shell, _) = try await openShell([], more: asking([], kept + [raw("c") { $0["stage"] = "dropped" }]))
        try await until("the clips") { shell.clips.value != nil && shell.chosen != nil }
        XCTAssertEqual(shell.order.map(\.id), ["a", "b"])
        XCTAssertEqual(shell.chosen, "a", "the stage is not empty")
        shell.step(1)
        XCTAssertEqual(shell.chosen, "b")
    }

    /// Point 0: a row came in while a click was on its way, and the click hit another key.
    func testNewRowsWaitUntilThePointerRests() async throws {
        let (shell, _) = try await openShell()
        var idle = 0.1
        shell.attention.pointerIdle = { idle }
        await shell.attention.pointerRests()
        shell.attention.pretend()
        var isOver = false
        let waits = Task { @MainActor in
            await shell.attention.pointerRests()
            isOver = true
        }
        try await Task.sleep(for: .milliseconds(120))
        XCTAssertFalse(isOver)
        idle = 1.2
        await waits.value
        let one = try JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: ClipsShellTests.today([raw("a") { _ in }])))
        let more = try JSONDecoder().decode(ClipsToday.self, from: JSONSerialization.data(withJSONObject: asking([same], [])["today.get"] ?? [:]))
        XCTAssertNotEqual(one.rows, more.rows)
    }

    // MARK: Posting

    func testADayOffersItsUsualHourAndNoneThatIsOver() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Prague"))
        let at = { (day: Int, hour: Int, minute: Int) in try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour, minute: minute))) }
        let offer = { WeekBoard.offer(on: try at($0, 0, 0), now: try at(28, $1, $2), calendar: calendar) }
        XCTAssertEqual(try offer(29, 15, 0), try at(29, 19, 30))
        XCTAssertEqual(try offer(28, 15, 0), try at(28, 19, 30))
        XCTAssertEqual(try offer(28, 20, 0), try at(28, 21, 0), "the usual hour has gone by, so a later one")
        XCTAssertNil(try offer(28, 22, 0))
        XCTAssertNil(try offer(27, 9, 0))
    }

    /// A clip gets its day without a mouse: the arrows mark it, and P, Return or the number of the day opens its words.
    func testAnEmptyWeekIsPlannedWithTheKeysAlone() async throws {
        let week: [String: Any] = ["days": [Any](), "clock": ["daemon": true, "armed": true, "paused": false]]
        let kept = ["a", "b"].map { raw($0) { $0["stage"] = "kept" } }
        let (shell, _) = try await openShell([], more: asking([], kept).merging(["post.plan": week]) { _, new in new })
        XCTAssertNil(shell.offeredClips)
        shell.go(.posting)
        try await until("the week") { shell.offeredClips != nil }
        XCTAssertEqual(shell.pickedClip?.id, "a")
        XCTAssertTrue(shell.walksTiles(124))
        XCTAssertEqual(shell.posting.picked, "b")
        XCTAssertTrue(shell.walksTiles(20), "3 is the third day")
        XCTAssertEqual(shell.inner, .text("b"))
        let day = try XCTUnwrap(shell.wishedTime)
        XCTAssertEqual(Calendar.current.startOfDay(for: day), shell.posting.day(2))
        XCTAssertEqual(Calendar.current.component(.hour, from: day), 19)
        shell.close()
        XCTAssertTrue(ShellKey.post.run(on: shell), "P takes the next free day")
        XCTAssertEqual(shell.inner, .text("b"))
        XCTAssertFalse(shell.walksTiles(124), "the page of the words keeps its arrows")
    }

    /// From the last clip of the evening to the last free day without a mouse: Return, then P for each clip.
    func testTheEveningEndsWithTheKeysAlone() async throws {
        let noon = Calendar.current.date(byAdding: .hour, value: 12, to: Calendar.current.startOfDay(for: .now))!
        func post(_ clip: String, _ days: Int) -> [String: Any] {
            let at = Calendar.current.date(byAdding: .day, value: days, to: noon)!.ISO8601Format()
            return ["clipId": clip, "at": at, "group": "waits", "usd": 0, "rows": [["clipId": clip, "channelId": "a", "platform": "tiktok", "at": at, "state": "planned", "group": "waits", "title": "Waits", "ai": false, "stopped": false, "acts": ["move", "cancel"]]]]
        }
        func week(_ cards: [[String: Any]]) -> [String: Any] { ["days": [["day": "a", "cards": cards]], "clock": ["daemon": true, "armed": true, "paused": false]] }
        let kept = ["a", "b", "c"].map { raw($0) { $0["stage"] = "kept" } }, old = raw("old") { $0["stage"] = "planned" }
        let (shell, backend) = try await openShell(kept, more: ["clip.list": ["clips": kept + [old]], "post.plan": week([post("old", 1)])])
        XCTAssertTrue(shell.isDecided)
        XCTAssertTrue(shell.walksTiles(36), "Return is the white key of Today")
        XCTAssertEqual(shell.place, .posting)
        try await until("the shelf") { shell.pickedClip?.id == "a" && shell.chosen == "a" }
        XCTAssertFalse(shell.invitesPosts)
        XCTAssertTrue(shell.walksTiles(126))
        XCTAssertNil(shell.pickedClip, "the posts are the row over the shelf")
        XCTAssertEqual(shell.chosen, "old")
        XCTAssertTrue(shell.walksTiles(125))
        XCTAssertEqual(shell.pickedClip?.id, "a")
        XCTAssertTrue(ShellKey.post.run(on: shell))
        XCTAssertEqual(shell.inner, .text("a"))
        XCTAssertFalse(Calendar.current.isDate(try XCTUnwrap(shell.wishedTime), inSameDayAs: shell.posting.day(1)), "that day has a post")
        backend.pages = try pages(["clip.list": ["clips": kept + [old]], "post.plan": week([post("old", 1), post("a", 2)])])
        await shell.posting.read()
        XCTAssertEqual(shell.nextToPost?.id, "b")
        shell.openNext()
        XCTAssertEqual(shell.inner, .text("b"))
        XCTAssertFalse([1, 2].contains { Calendar.current.isDate(shell.wishedTime ?? .distantPast, inSameDayAs: shell.posting.day($0)) })
        shell.close()
        try await until("the shelf again") { shell.pickedClip?.id == "b" }
    }

    /// A stream that gave no clip ended as "Nothing new", and its work counted "0 of 0".
    func testARunWithoutAClipSaysSo() throws {
        func run(_ change: [String: Any]) throws -> ClipsPrepareRun {
            let raw: [String: Any] = ["id": "a", "source": "alice", "sourceId": "twitch-1", "state": "finished", "clips": 0, "ready": 0, "failed": 0, "updatedAt": Date.now.ISO8601Format()]
            return try JSONDecoder().decode(ClipsPrepareRun.self, from: JSONSerialization.data(withJSONObject: raw.merging(change) { _, new in new }))
        }
        XCTAssertTrue(try run([:]).isFruitless())
        XCTAssertFalse(try run(["clips": 2, "ready": 2]).isFruitless())
        XCTAssertFalse(try run(["state": "running"]).isFruitless())
        XCTAssertFalse(try run([:]).isFruitless(now: .now.addingTimeInterval(86_400)), "yesterday is over")
        let row = try JSONDecoder().decode(ClipsWorkList.Row.self, from: Data(#"{"job":{"id":"a","kind":"prepare","label":"a","state":"running","target":{},"createdAt":"2026-12-28T10:00:00Z"},"by":{"kind":"person"},"first":false,"idle":false,"step":{"at":0,"of":0,"text":"Finding the moments"}}"#.utf8))
        XCTAssertEqual(row.says, "Finding the moments")
    }

    /// The stage was empty while the first clip was made, and it has to go on to the first one that is ready.
    func testTheStageShowsTheClipThatIsMadeUntilOneIsReady() async throws {
        let making: (String) -> [String: Any] = { id in self.raw(id) { ($0["ready"], $0["stage"], $0["preview"], $0["movie"], $0["step"]) = (false, "new", NSNull(), NSNull(), "Drawing the preview") } }
        let (shell, backend) = try await openShell([making("a"), making("b")])
        try await until("the stage") { shell.chosen == "a" }
        XCTAssertEqual(shell.onStage?.isShown, false)
        let rows = [making("a"), raw("b") { _ in }]
        backend.pages = try pages(["today.get": ClipsShellTests.today(rows), "clip.list": ["clips": rows]])
        await shell.readToday()
        XCTAssertEqual(shell.chosen, "b")
        shell.choose("a")
        await shell.readToday()
        XCTAssertEqual(shell.chosen, "a", "his own choice stays")
    }

    /// An evening says what came from it and what is left, and it never counts a moment that was cut.
    func testAnEveningSaysWhatIsLeft() {
        let row = { (moments: Int, clips: Int, note: String?) in ClipsRecordingRow(recordingId: "a", title: "A long night", startedAt: nil, durationSec: 18_420, chat: nil, moments: moments, clips: clips, note: note) }
        XCTAssertEqual(Evening.words(row(16, 8, nil)), "5 h 7 min. 8 clips, 8 moments without a clip.")
        XCTAssertEqual(Evening.words(row(0, 0, nil)), "5 h 7 min. Nobody looked for its moments yet.")
        XCTAssertEqual(Evening.words(row(1, 2, "The site took it away.")), "5 h 7 min. 2 clips. The site took it away.")
    }

    /// Two clips on one evening get two hours.
    func testAnOfferIsAFreeHour() throws {
        let day = Calendar.current.date(byAdding: .day, value: 3, to: Calendar.current.startOfDay(for: .now))!
        let first = try XCTUnwrap(WeekBoard.offer(on: day)), second = try XCTUnwrap(WeekBoard.offer(on: day, taken: [first]))
        XCTAssertEqual(Calendar.current.component(.hour, from: first), 19)
        XCTAssertEqual(Calendar.current.component(.hour, from: second), 17)
        XCTAssertNil(WeekBoard.offer(on: Calendar.current.date(byAdding: .day, value: -1, to: .now)!))
    }

    /// On the 28th four empty weeks were the largest thing of the month.
    func testTheMonthShowsWhatCanStillBePlanned() throws {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = try XCTUnwrap(TimeZone(identifier: "Europe/Prague"))
        let first = try XCTUnwrap(calendar.date(from: DateComponents(year: 2026, month: 12, day: 1)))
        let days = { try PostingModel.days(ofMonth: first, calendar, now: XCTUnwrap(calendar.date(from: DateComponents(year: $0, month: $1, day: $2, hour: 15)))) }
        XCTAssertEqual(try days(2026, 12, 28).count, 49, "this week and two more")
        XCTAssertEqual(try days(2026, 12, 3).count, 35)
        XCTAssertEqual(try days(2027, 3, 3).count, 35, "another month has its own weeks only")
    }

    /// Point 8: "paid" lay on every head of the week.
    func testALabelThatEveryPostHasIsSaidOnce() throws {
        let plan = { (labels: [String?]) in
            let cards = try labels.enumerated().map { index, label in
                var row: [String: Any] = ["clipId": "c\(index)", "channelId": "mine", "platform": "tiktok", "at": "2026-12-28T18:0\(index):00.000Z", "state": "planned", "group": "waits", "title": "Waits", "ai": false, "stopped": false, "acts": [Any]()]
                if let label { row["disclosure"] = label }
                return ClipsPlan.Card(clipId: "c\(index)", at: "2026-12-28T18:0\(index):00.000Z", group: .waits, usd: 0, rows: [try JSONDecoder().decode(ClipsPlanRow.self, from: JSONSerialization.data(withJSONObject: row))])
            }
            return ClipsPlan(days: [.init(day: "2026-12-28", cards: cards)], clock: .init(daemon: true, armed: true, paused: false))
        }
        XCTAssertEqual(try plan(["paid", "paid"]).sharedLabel, "paid")
        XCTAssertNil(try plan(["paid", nil]).sharedLabel)
        XCTAssertNil(try plan(["paid", "own-brand"]).sharedLabel)
        XCTAssertNil(try plan(["paid"]).sharedLabel, "one card says it itself")
        XCTAssertNil(try plan([]).sharedLabel)
    }
}
