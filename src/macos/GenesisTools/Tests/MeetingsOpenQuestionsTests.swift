import AppKit
import SwiftUI
import XCTest
@testable import GenesisToolsMeetings

/// The list of open speaker questions of all meetings: its words and order, what a click and a key open, the project's
/// own list, the reads after a change, and the place it keeps.
@MainActor
final class MeetingsOpenQuestionsTests: XCTestCase {
    // MARK: Invented questions

    private static func question(_ meeting: String, _ id: String = "i9", title: String = "Weekly sync", project: String? = nil,
                                 text: String = "Who is Person 1?", settles: Int = 3, others: [String] = []) -> [String: Any] {
        let start = "2026-11-02T13:00:00.000Z"
        var places: [[String: Any]] = [["meeting": meeting, "title": title, "start": start, "items": settles - others.count]]
        places += others.map { ["meeting": $0, "title": "Design talk", "start": start, "items": 1] }
        var json: [String: Any] = ["key": "\(meeting)/\(id)", "meeting": meeting, "title": title, "start": start, "question": id,
                                   "label": "Q1", "text": text, "choices": ["Alice Example"], "fromSec": 1, "toSec": 5,
                                   "settles": settles, "meetings": places]
        json["project"] = project
        return json
    }

    private static func answer(_ questions: [[String: Any]], total: Int? = nil) -> [String: Any] {
        ["schema": 1, "total": ["questions": total ?? questions.count, "settles": 40, "meetings": questions.count], "questions": questions]
    }

    private static func decoded(_ questions: [[String: Any]], total: Int? = nil) throws -> OpenQuestions {
        try MeetingsService.decode(OpenQuestions.self, answer(questions, total: total))
    }

    private func window(_ setUp: (UserDefaults) -> Void = { _ in }) throws -> MeetingsWindowModel {
        let suite = "meetings.tests.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
        setUp(defaults)
        return MeetingsWindowModel(defaults: defaults, loadDetail: { _ in })
    }

    private func host(_ model: MeetingsWindowModel, project: String? = nil, height: CGFloat = 400) -> NSWindow {
        FrameProbe.enabled = true
        FrameProbe.reset()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 340, height: height), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.contentView = NSHostingView(rootView: OpenQuestionsList(model: model, project: project).frame(width: 340, height: height))
        window.orderFrontRegardless()
        addTeardownBlock { @MainActor in
            window.orderOut(nil)
            window.close()
            FrameProbe.enabled = false
            FrameProbe.reset()
        }
        settle()
        return window
    }

    private func settle(_ seconds: Double = 0.4) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func frame(_ key: String) -> CGRect? { FrameProbe.frames["meetings.question.\(key)"] }

    private func click(_ key: String, in window: NSWindow) throws {
        let frame = try XCTUnwrap(frame(key), "the row of \(key) is drawn")
        // The far right edge: the whole row is the target, not its words.
        let point = NSPoint(x: frame.maxX - 8, y: window.frame.height - frame.midY)
        for type in [NSEvent.EventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
            window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 0, clickCount: 1, pressure: 1)))
            settle(0.05)
        }
        settle()
    }

    private func press(_ keyCode: UInt16, _ characters: String, in window: NSWindow) throws {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
            window.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: keyCode)))
        }
        settle(0.1)
    }

    // MARK: Words

    func testARowSaysHowManyLinesTheAnswerNamesAndInHowManyMeetings() throws {
        let utc = try XCTUnwrap(TimeZone(identifier: "UTC"))
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = utc
        let now = try XCTUnwrap(MeetingsFormat.date("2026-11-03T09:00:00Z"))
        let list = try Self.decoded([Self.question("m1", settles: 214), Self.question("m2", settles: 1),
                                     Self.question("m3", settles: 5, others: ["m4", "m5"]), Self.question("m6", settles: 0),
                                     Self.question("m7", title: "m7")]).questions
        XCTAssertEqual(list.map(OpenQuestionWords.reach),
                       ["Names 214 lines", "Names 1 line", "Names 5 lines in 3 meetings", nil, "Names 3 lines"])
        XCTAssertEqual(OpenQuestionWords.reachDetail(list[2], now: now, calendar: calendar).split(separator: "\n").map(String.init),
                       ["The lines you hear get the name. The other lines of the voice show it as a guess.",
                        "Weekly sync, Yesterday 13:00: 3 lines", "Design talk, Yesterday 13:00: 1 line", "Design talk, Yesterday 13:00: 1 line"])
        XCTAssertEqual(OpenQuestionWords.title(list[4].title, meeting: "m7"), "Untitled meeting")
        XCTAssertNil(OpenQuestionWords.page(try Self.decoded([Self.question("m1")])))
        XCTAssertEqual(OpenQuestionWords.page(try Self.decoded([Self.question("m1")], total: 612))?.hasPrefix("The first 1 of 612 questions"), true)
        XCTAssertEqual(OpenQuestionWords.summary(.init(questions: 1, settles: 4, meetings: 2)), "1 question in 2 meetings")
    }

    // MARK: Click and keys

    func testAClickOpensTheMeetingAtItsQuestionAndTheListKeepsTheOrderOfTheService() throws {
        let model = try window()
        model.go(.questions(nil))
        // Not the order of the counts: the service decides it.
        let list = [Self.question("m2", "i4", settles: 9), Self.question("m1", "i7", settles: 2), Self.question("m3", "i1", settles: 5)]
        model.questions.show(.loaded(try Self.decoded(list)), in: nil)
        let window = host(model)
        let tops = try ["m2/i4", "m1/i7", "m3/i1"].map { try XCTUnwrap(frame($0)).minY }
        XCTAssertEqual(tops, tops.sorted())

        try click("m1/i7", in: window)
        XCTAssertEqual(model.detail?.id, "m1")
        XCTAssertEqual(model.detail?.tab, .items)
        XCTAssertEqual(model.detail?.selectedRow, "i7")
        XCTAssertEqual(model.selectedMeetingID, "m1")
        XCTAssertEqual(model.place, .questions(nil), "the list stays beside the meeting")
        XCTAssertEqual(model.questions.selected[nil], "m1/i7")
        XCTAssertEqual(model.detail?.rowTakesKeyboard, false, "a click leaves the arrows with the list")

        // The keys: down to the third question, Return opens it and hands the keyboard to its row.
        try press(125, "\u{F701}", in: window)
        XCTAssertEqual(model.questions.selected[nil], "m3/i1")
        XCTAssertEqual(model.detail?.id, "m1", "an arrow opens nothing")
        try press(36, "\r", in: window)
        XCTAssertEqual(model.detail?.id, "m3")
        XCTAssertEqual(model.detail?.selectedRow, "i1")
        XCTAssertEqual(model.detail?.rowTakesKeyboard, true)
    }

    /// A keyboard request waits for the rows of its meeting; anything the reader does meanwhile ends it.
    func testAPendingKeyboardRequestEndsWhenTheReaderDoesSomethingElse() throws {
        let model = try window()
        let question = try XCTUnwrap(try Self.decoded([Self.question("m1", "i7")]).questions.first)
        _ = NSApplication.shared
        func ask() throws -> MeetingDetailModel {
            model.openQuestion(question, in: nil, takesKeyboard: true)
            let detail = try XCTUnwrap(model.detail)
            XCTAssertTrue(detail.rowTakesKeyboard)
            return detail
        }
        let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        var detail = try ask()
        NSApplication.shared.sendEvent(click)
        XCTAssertFalse(detail.rowTakesKeyboard, "a click moved the reader on")

        detail = try ask()
        NSApplication.shared.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: 0, context: nil, characters: "\t",
            charactersIgnoringModifiers: "\t", isARepeat: false, keyCode: 48)))
        XCTAssertFalse(detail.rowTakesKeyboard, "so did Tab")

        detail = try ask()
        detail.show(.transcript)
        XCTAssertFalse(detail.rowTakesKeyboard, "and another tab")

        detail = try ask()
        detail.rows = .failed(.init(sentence: "the rows did not load", detail: ""), previous: nil)
        XCTAssertFalse(detail.rowTakesKeyboard, "and rows that did not load")
    }

    /// An answer given between the first queue read and the subscription sends this window no event.
    func testTheSubscriptionReadsTheQuestionsAgain() async throws {
        let fake = try service { _ in Self.answer([Self.question("m1")]) }
        try await fake.withVoiceWindow { model in
            model.questions.countDelay = .milliseconds(20)
            model.questions.listDelay = .milliseconds(20)
            model.go(.questions(nil))
            let first = await waitUntil(5) { model.questions.count(nil) == 1 }
            XCTAssertTrue(first)
            let before = self.asked(fake).count
            model.startLiveUpdates()
            let again = await waitUntil(5) { self.asked(fake).count > before }
            XCTAssertTrue(again, "the list reads once the subscription is on")
            model.stopLiveUpdates()
        }
    }

    /// A changed apply line moves questions in or out of the queue, and the settings edit sends no meeting event.
    func testAChangedApplyLineReadsTheQuestionsAgain() async throws {
        let fake = try service { _ in Self.answer([Self.question("m1")]) }
        try await fake.withVoiceWindow { model in
            func config(_ line: Double) throws -> ConfigShow {
                try JSONDecoder().decode(ConfigShow.self, from: Data("""
                {"path":"/x/config.json","value":{"version":3,"global":{"dictionary":{"entries":[]},"language":"cs",
                 "capture":{"backend":"native","displays":2,"activeFps":1,"idleFps":0.1,"threshold":0.02,"jpegQuality":0.75,
                 "resolutionCap":2880,"retentionDays":30,"recorders":{}},"assign":{"ask":true,"lookbackHours":48,"maxProposals":5,
                 "calendarSlackMin":15},"suggest":{"applyAbove":\(line),"listenBelow":0.6}},
                 "projects":{},"sources":{},"languages":{}}}
                """.utf8))
            }
            var line = 0.5
            model.readSettings = { _ in try config(line) }
            model.questions.countDelay = .milliseconds(20)
            model.questions.listDelay = .milliseconds(20)
            model.go(.questions(nil))
            model.loadSettings(quiet: true)
            let first = await waitUntil(5) { model.settingsRaw != nil && model.questions.count(nil) == 1 }
            XCTAssertTrue(first)
            let before = self.asked(fake).count
            line = 0.8
            model.loadSettings(quiet: true)
            let again = await waitUntil(5) { self.asked(fake).count > before }
            XCTAssertTrue(again, "the queue reads again at the new line")
        }
    }

    func testTheKeyThatOpensTheListGivesItTheArrows() throws {
        let model = try window()
        model.questions.show(.loaded(try Self.decoded([Self.question("m1"), Self.question("m2")])), in: nil)
        model.showQuestions(takesKeyboard: true)
        let window = host(model)
        try press(125, "\u{F701}", in: window)
        XCTAssertEqual(model.questions.selected[nil], "m1/i9")
        let item = MeetingsMenu.build(appName: "GenesisTools").items.compactMap(\.submenu).flatMap(\.items).first { $0.keyEquivalent == "4" }
        XCTAssertEqual(item?.title, "Open Questions")
    }

    func testAnAnsweredQuestionLeavesTheListAndTheArrowsGoOnFromItsPlace() throws {
        let model = try window()
        let all = ["m1", "m2", "m3", "m4"].map { Self.question($0) }
        for (offset, next) in [(1, "m3/i9"), (-1, "m1/i9")] {
            model.questions.show(.loaded(try Self.decoded(all)), in: nil)
            model.questions.select("m2/i9", in: nil)
            model.questions.show(.loaded(try Self.decoded([all[0], all[2], all[3]])), in: nil)
            XCTAssertNil(model.questions.selected[nil], "no other row is marked as if it were open")
            XCTAssertEqual(model.questions.step(offset, in: nil), next)
        }
        model.questions.select("m4/i9", in: nil)
        XCTAssertNil(model.questions.step(1, in: nil), "the end of the list")
        XCTAssertEqual(model.questions.selected[nil], "m4/i9")
    }

    /// Its header named no day, because only a meeting of the list's days is in the overview.
    func testAMeetingOlderThanTheListSaysWhenItWas() throws {
        let json = #"{"id":"m1","title":"Roadmap","labels":[],"start":"2026-03-02T13:00:00.000Z","items":[],"context":[],"speakers":{"labels":{}},"sources":{},"participants":[]}"#
        let record = try JSONDecoder().decode(MeetingRecordView.self, from: Data(json.utf8))
        XCTAssertEqual(MeetingDetailView.whenLine(nil, record: record), MeetingsFormat.dayTime(record.start))
        XCTAssertTrue(MeetingDetailView.whenLine(nil, record: record).contains("Mar"))
        XCTAssertEqual(MeetingDetailView.whenLine(nil, record: nil), "")
    }

    /// A question group chosen in the Items tab hid the row, so the click showed a list without it.
    func testAnOpenedQuestionIsNotHiddenByTheChosenGroup() throws {
        let model = try window { $0.set("spot-check", forKey: ItemsTab.questionGroupKey) }
        model.openQuestion(try Self.decoded([Self.question("m1")]).questions[0], in: nil)
        XCTAssertNil(model.defaults.string(forKey: ItemsTab.questionGroupKey))
        XCTAssertEqual(model.detail?.itemsFilter, .all)
    }

    // MARK: The place in the list

    func testTheListKeepsItsPlaceWhenRowsGoAndWhenItOpensAgain() throws {
        let model = try window()
        model.go(.questions(nil))
        let all = (0..<60).map { Self.question("m\($0)", title: "Meeting \($0)") }
        model.questions.show(.loaded(try Self.decoded(all)), in: nil)
        let first = host(model)
        let scroll = try XCTUnwrap(Self.scrollView(in: XCTUnwrap(first.contentView)))
        for _ in 0..<15 {
            let wheel = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: -100, wheel2: 0, wheel3: 0))
            scroll.scrollWheel(with: try XCTUnwrap(NSEvent(cgEvent: wheel)))
            settle(0.05)
        }
        settle()
        let scrolled = scroll.contentView.bounds.minY
        XCTAssertEqual(scrolled, 1500, accuracy: 1)
        let top = try XCTUnwrap(model.questions.topRow[nil])
        let row = try XCTUnwrap(frame(top)).height + 2

        // Two questions above the reader's place get an answer: the list moves by their height, so the rows on screen
        // stand still.
        model.questions.show(.loaded(try Self.decoded(Array(all[2...]))), in: nil)
        settle()
        XCTAssertEqual(scroll.contentView.bounds.minY, scrolled - 2 * row, accuracy: 1)

        // Another place of the window, then the list again.
        first.contentView = NSView()
        let again = host(model)
        settle()
        let back = try XCTUnwrap(Self.scrollView(in: XCTUnwrap(again.contentView)))
        XCTAssertEqual(back.contentView.bounds.minY, scrolled - 2 * row, accuracy: row, "the same first row")
        XCTAssertEqual(model.questions.topRow[nil], top)
    }

    func testTheFirstRowOnScreenHoldsThePlaceUnlessItMovedFarInTheOrder() {
        let before = (0..<40).map { "q\($0)" }
        func top(_ key: String, _ now: [String]) -> String? { OpenQuestionsModel.top(key, before: before, now: now) }
        XCTAssertEqual(top("q0", ["wide"] + before), "wide", "a list at its start stays at its start")
        XCTAssertEqual(top("q20", Array(before[3...])), "q20")
        XCTAssertEqual(top("q20", before.filter { $0 != "q20" }), "q21", "it got its answer: the next row takes its place")
        XCTAssertEqual(top("q20", before.filter { $0 != "q20" } + ["q20"]), "q21", "it fell to the end, and the reader stays")
        XCTAssertEqual(top("q39", ["q1"]), "q1")
        XCTAssertNil(top("q20", []))
    }

    func testAListAtItsStartShowsAWiderQuestionThatComesIn() throws {
        let model = try window()
        let all = (0..<40).map { Self.question("m\($0)") }
        model.questions.show(.loaded(try Self.decoded(all)), in: nil)
        let window = host(model)
        let start = try XCTUnwrap(frame("m0/i9")).minY
        model.questions.show(.loaded(try Self.decoded([Self.question("wide", settles: 90)] + all)), in: nil)
        settle()
        XCTAssertEqual(try XCTUnwrap(frame("wide/i9")).minY, start, accuracy: 3)
        withExtendedLifetime(window) {}
    }

    private static func scrollView(in view: NSView) -> NSScrollView? {
        (view as? NSScrollView) ?? view.subviews.lazy.compactMap { scrollView(in: $0) }.first
    }

    // MARK: States

    func testTheListSaysThatItReadsThatNothingIsOpenAndWhyItFailed() async throws {
        let model = try window()
        model.questions.show(.loading(previous: nil), in: "Atlas")
        model.questions.show(.loaded(.none), in: nil)
        // This window has no service.
        model.go(.questions("Harbour"))
        let failed = await waitUntil(5) { model.questions.state("Harbour").failure != nil }
        XCTAssertTrue(failed)
        // A read that fails later keeps the questions on screen under its reason.
        let known = try Self.decoded([Self.question("m1", text: "Who is Speaker 4?")])
        model.questions.show(.failed(.init(sentence: "the store is busy.", detail: ""), previous: known), in: "Quay")

        // One picture of all four: reading a picture takes seconds.
        let states = VStack(spacing: 0) {
            ForEach(["Atlas", nil, "Harbour", "Quay"], id: \.self) { (project: String?) in
                OpenQuestionsList(model: model, project: project).frame(height: 180)
            }
        }
        let words = try MeetingQuestionPicture.text(states, name: "questions-states", native: true, width: 360)
        for expected in ["Reading the open questions", "No open question", "No meeting asks who speaks", "The open questions did not load",
                         "service does not run", "Details", "the store is busy", "Who is Speaker 4?"] {
            XCTAssertTrue(words.contains(expected), "\(expected): \(words)")
        }
    }

    // MARK: Against a service

    private func service(_ reply: @escaping ([String: Any]) -> [String: Any]) throws -> FakeMeetingsService {
        let fake = try FakeMeetingsService()
        fake.fixtureMethods = [MeetingsAPI.QuestionsQueue.name]
        fake.fixtureReply = { _, params in reply(params) }
        fake.answers["subscribe"] = ["result": ["events": MeetingsAPI.windowEvents]]
        return fake
    }

    private func asked(_ fake: FakeMeetingsService) -> [String?] {
        fake.received.filter { $0["method"] as? String == MeetingsAPI.QuestionsQueue.name }
            .map { ($0["params"] as? [String: Any])?["project"] as? String }
    }

    func testEachListReadsItsOwnProjectAndAChangeReadsWhatIsOnScreenOnce() async throws {
        var answered = false
        let fake = try service { params in
            let harbour = [Self.question("m1", project: "Harbour")]
            return Self.answer(params["project"] == nil ? harbour + [Self.question("m2")] : (answered ? [] : harbour))
        }
        try await fake.withVoiceWindow { model in
            model.questions.listDelay = .milliseconds(50)
            model.questions.countDelay = .milliseconds(50)
            model.go(.questions("Harbour"))
            let both = await waitUntil(5) { model.questions.count(nil) == 2 && model.questions.count("Harbour") == 1 }
            XCTAssertTrue(both, "the list of the project, and the number of all meetings beside the entry")
            XCTAssertEqual(Set(self.asked(fake)), ["Harbour", nil])
            let limits = fake.received.compactMap { ($0["params"] as? [String: Any])?["limit"] as? Int }
            XCTAssertEqual(Set(limits), [OpenQuestionsModel.pageSize])

            answered = true
            let event = MeetingsEvent.meetingChanged(try MeetingsService.decode(MeetingsAPI.MeetingChanged.self, ["meeting": "m1", "parts": ["show"]]))
            for _ in 0..<5 { model.questions.receive(.event(event)) }
            let gone = await waitUntil(5) { model.questions.count("Harbour") == 0 }
            XCTAssertTrue(gone, "the answered question leaves the list")
            let settled = await waitUntil(5) { self.asked(fake).count == 4 }
            XCTAssertTrue(settled, "five changes are one read of each list: \(self.asked(fake))")

            let frames = MeetingsEvent.meetingChanged(try MeetingsService.decode(MeetingsAPI.MeetingChanged.self, ["meeting": "m1", "parts": ["timeline"]]))
            XCTAssertFalse(OpenQuestionsModel.changesQuestions(frames), "a frame of a live recording asks nobody")
        }
    }

    func testAHiddenEntryAndACoveredWindowReadNothing() async throws {
        let fake = try service { _ in Self.answer([Self.question("m1")]) }
        try await fake.withVoiceWindow { model in
            model.defaults.set(false, forKey: MeetingsPreferences.Panes.openQuestions.key)
            model.go(.all)
            model.defaults.set(true, forKey: MeetingsPreferences.Panes.openQuestions.key)
            model.windowVisible = false
            model.windowSettingsChanged()
            XCTAssertEqual(model.questions.state(nil), .idle)
            model.windowVisible = true
            let read = await waitUntil(5) { model.questions.count(nil) == 1 }
            XCTAssertTrue(read, "the number is read when the window can be seen")
            XCTAssertEqual(self.asked(fake).count, 1)
        }
    }

    func testAProjectWithoutAMeetingHasNoOpenQuestion() async throws {
        let fake = try FakeMeetingsService()
        fake.answers[MeetingsAPI.QuestionsQueue.name] = ["error": ["code": MeetingsAPI.refusedCode, "message": "No meeting has the project",
                                                                   "data": ["code": "no-project-meetings"]]]
        try await fake.withVoiceWindow { model in
            model.defaults.set(false, forKey: MeetingsPreferences.Panes.openQuestions.key)
            model.go(.questions("Quay"))
            let empty = await waitUntil(5) { model.questions.state("Quay") == .loaded(.none) }
            XCTAssertTrue(empty, "\(model.questions.state("Quay"))")
        }
    }
}
