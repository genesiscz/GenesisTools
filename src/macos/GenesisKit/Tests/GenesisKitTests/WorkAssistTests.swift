import SwiftUI
import XCTest
@testable import GenesisKit

/// What a fake does not need stays unusable, so a test reads only what it sets.
@MainActor
private final class AssistSource: WorkSource {
    var ended: [WorkRowValue] = []
    var askedSince: Date?
    var undone: [(ref: String, rev: Int?, project: String?)] = []
    var undoFails = false
    var marks: [String?] = []
    var expected: [String?] = []
    var markedFrom: String?
    var notedSince = false
    var draftsRead: [(tone: WorkReminderTone, language: WorkReminderLanguage?)] = []
    var choices: WorkAgentChoices?
    var agentReads = 0
    /// How many rows one read of the ended items gives.
    var page = 200
    var holdDrafts = false
    var writes: [CheckedContinuation<String, Never>] = []
    var holdStart = false
    var starting: CheckedContinuation<Void, Never>?

    func startAgent(_ request: WorkAgentRequest, project: String?) async throws {
        if holdStart { await withCheckedContinuation { starting = $0 } }
    }
    func reminderWrite(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                       project: String?) async throws -> WorkReminderText {
        let text = await withCheckedContinuation { writes.append($0) }
        return WorkReminderText(who: who, language: "en", text: text, by: "a model")
    }

    func agents(ref: String, project: String?) async throws -> WorkAgentChoices {
        agentReads += 1
        guard let choices else { throw WorkSourceError("none") }
        return choices
    }

    func projects() async throws -> [String] { [] }
    func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("none") }
    func snapshot(project: String) async throws -> WorkSnapshotValue { throw WorkSourceError("none") }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func setNotify(project: String?, scope: WorkNotifyScope, type: String, action: String, level: String?) async throws
        -> WorkActionOutcome { WorkActionOutcome(ok: true, message: "") }
    func restoreNotify(project: String?, scope: WorkNotifyScope, changes: [WorkNotifyChange]) async throws
        -> WorkActionOutcome { WorkActionOutcome(ok: true, message: "") }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        WorkActionOutcome(ok: true, message: "")
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { $0.finish() } }

    func endedByEvent(project: String?, since: Date) async throws -> [WorkRowValue] {
        askedSince = since
        return Array(ended.prefix(page))
    }
    func undoEventEnd(ref: String, rev: Int?, project: String?) async throws {
        if undoFails { throw WorkSourceError("it changed in the meantime") }
        undone.append((ref, rev, project))
        ended.removeAll { $0.ref == ref }
    }
    func reminded(who: String, refs: [String], at: String?, expect: String?,
                  project: String?) async throws -> WorkReminderMarks {
        marks.append(at)
        expected.append(expect)
        if expect != nil, notedSince { return WorkReminderMarks(marks: [], kept: refs) }
        return WorkReminderMarks(marks: refs.map { .init(ref: $0, from: markedFrom, to: "2027-01-01T09:00:00Z") })
    }
    func reminderDraft(who: String, refs: [String], tone: WorkReminderTone, language: WorkReminderLanguage?,
                       project: String?) async throws -> WorkReminderText {
        draftsRead.append((tone, language))
        // A read that never ends, as long as a test looks; the cancel of the view's task ends it.
        if holdDrafts { try await Task.sleep(for: .seconds(30)) }
        return WorkReminderText(who: who, language: "en", text: "Hello, how far is the crate?")
    }
}

/// A clock a test moves by hand; `sleep` returns once the clock passed it.
private final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var moment: Date
    private var asked: [Duration] = []
    private var passed: TimeInterval = 0

    init(_ start: Date) { moment = start }

    var now: Date {
        get { lock.withLock { moment } }
        set { lock.withLock { moment = newValue } }
    }
    var waits: [Duration] { lock.withLock { asked } }

    func pass(_ seconds: TimeInterval) {
        lock.withLock { moment = moment.addingTimeInterval(seconds); passed += seconds }
    }

    func sleep(_ duration: Duration) async throws {
        let until: TimeInterval = lock.withLock {
            asked.append(duration)
            return passed + Double(duration.components.seconds)
        }
        while lock.withLock({ passed < until }) { try await Task.sleep(for: .milliseconds(5)) }
    }
}

@MainActor
final class WorkAssistTests: XCTestCase {
    private let choices = WorkAgentChoices(folder: nil, agents: [
        .init(id: "claude", accounts: [.init(name: "spent", ready: false, why: "no budget"),
                                       .init(name: "work", ready: true, why: "")]),
        .init(id: "codex", accounts: [.init(name: "home", ready: true, why: "")]),
    ], brief: "")

    func testTheFirstAccountWithBudgetIsPickedUntilAPersonPicks() {
        XCTAssertEqual(choices.choice(agent: nil, account: nil)?.account?.name, "work")
        XCTAssertEqual(choices.choice(agent: "codex", account: "work")?.account?.name, "home",
                       "an account of another agent is not carried over")
        XCTAssertEqual(choices.choice(agent: "claude", account: "spent")?.account?.name, "spent")
    }

    private func detail(state: String, eventEnded: String?) -> WorkItemDetail {
        WorkItemDetail(item: .init(id: "w_one", title: "Ship the crate", type: "task", state: state),
                       members: [], refs: [], pointers: [], log: [], eventEnded: eventEnded)
    }

    func testUndoOfAnEventEndIsOfferedForADay() throws {
        let now = Date()
        let iso = ISO8601DateFormatter()
        let lately = iso.string(from: now.addingTimeInterval(-3600))
        let old = iso.string(from: now.addingTimeInterval(-25 * 3600))
        XCTAssertTrue(detail(state: "done", eventEnded: lately).offersEventUndo(now: now))
        XCTAssertFalse(detail(state: "done", eventEnded: old).offersEventUndo(now: now))
        XCTAssertFalse(detail(state: "open", eventEnded: lately).offersEventUndo(now: now))
        XCTAssertFalse(detail(state: "done", eventEnded: nil).offersEventUndo(now: now))
    }

    func testTheAgentFormShowsWhoCanStartAndWhatItGets() async throws {
        let source = AssistSource()
        source.choices = WorkAgentChoices(folder: "/code/pier", agents: choices.agents, brief: "Read w_one first.")
        let screen = WorkScreenModel(source: source)
        let section = WorkAgentStartSection(model: screen, drafts: WorkItemInspectorDrafts(),
                                            item: detail(state: "open", eventEnded: nil).item, startsOpen: true)
        let drawn = try WidgetInboxRender.draw(section, size: CGSize(width: 380, height: 320), name: "p18-agent",
                                                    waitForDetail: true) { _, _ in
            WidgetInboxRender.waitFor("the choices") { source.agentReads > 0 }
        }.joined(separator: "\n")
        XCTAssertTrue(drawn.contains("/code/pier"), drawn)
        XCTAssertTrue(drawn.contains("Start"), drawn)
    }

    func testTheReminderShowsTheFixedTextToChangeAndToCopy() async throws {
        let source = AssistSource()
        let section = WorkReminderSection(
            model: WorkScreenModel(source: source), drafts: WorkItemInspectorDrafts(),
            item: detail(state: "open", eventEnded: nil).item,
            wait: WorkWait(who: "Ada", what: "answer", since: "2026-12-30T10:00:00Z"), startsOpen: true
        ) { _, _ in AnyView(EmptyView()) }
        let drawn = try WidgetInboxRender.draw(section, size: CGSize(width: 380, height: 340), name: "p18-reminder",
                                               waitForDetail: true) { _, _ in
            WidgetInboxRender.waitFor("the fixed text") { !source.draftsRead.isEmpty }
        }.joined(separator: "\n")
        for words in ["how far is the crate", "Friendly", "Mark as reminded"] {
            XCTAssertTrue(drawn.contains(words), "\(words) is not in the panel:\n\(drawn)")
        }
        XCTAssertNil(source.draftsRead.first?.language, "the titles pick the language until a person does")
        XCTAssertTrue(source.marks.isEmpty)
    }

    func testUndoOfAReminderPutsTheTimeBeforeBack() async throws {
        for (before, back) in [(nil, "none"), ("2026-12-30T10:00:00Z", "2026-12-30T10:00:00Z")] as [(String?, String)] {
            let source = AssistSource()
            source.markedFrom = before
            let screen = WorkScreenModel(source: source)
            let noted = await screen.markReminded(who: "Ada", ref: "w_one", project: "Pier")
            XCTAssertTrue(noted, "the panel closes on it")
            XCTAssertEqual(source.marks, [nil], "with no time the store takes the moment of the click")
            let notice = try XCTUnwrap(screen.noticeStack.notices.last { $0.actions.contains { $0.label == "Undo" } })
            XCTAssertTrue(notice.text.contains("Ada"), notice.text)
            let undo = try XCTUnwrap(notice.actions.first { $0.label == "Undo" })
            screen.noticeStack.press(undo, of: notice.id)
            XCTAssertEqual(screen.noticeStack.waiting.count, 1, "it says that it undoes")
            for _ in 0..<50 where !screen.noticeStack.waiting.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertEqual(screen.noticeStack.notices.map(\.text), ["Put the reminder note back"], "the result took its place")
            XCTAssertEqual(source.marks, [nil, back])
            XCTAssertEqual(source.expected, [nil, "2027-01-01T09:00:00Z"], "a newer note is not written over")
        }
    }

    func testUndoOfAReminderSaysThatANewerNoteStays() async throws {
        let source = AssistSource()
        let screen = WorkScreenModel(source: source)
        await screen.markReminded(who: "Ada", ref: "w_one", project: "Pier")
        source.notedSince = true
        await screen.unmarkReminded(who: "Ada", marks: [.init(ref: "w_one", to: "2027-01-01T09:00:00Z")],
                                    project: "Pier")
        let notice = try XCTUnwrap(screen.noticeStack.notices.last)
        XCTAssertTrue(notice.text.contains("newer reminder"), notice.text)
    }

    func testTheEndedListShowsWhereAnItemCameFrom() async throws {
        let source = AssistSource()
        source.ended = [WorkRowValue(ref: "w_one", state: "done", type: "task", title: "Ship the crate",
                                     origin: WorkOriginValue(label: "Teams", glyph: "chat", place: "Pier crew",
                                                             at: "2027-01-01T10:00:00Z"))]
        let model = WidgetEventEnded(source: source)
        await model.load(project: nil)
        let list = WidgetEventEndedList(model: model, project: nil)
            .padding(8).modifier(NativeGlassSurface(radius: 14)).environment(\.nativeSettingsTheme, .ember)
        let drawn = try WidgetInboxRender.draw(list, size: CGSize(width: 360, height: 120), name: "p18-ended")
            .joined(separator: "\n")
        for words in ["Done by an event", "Ship the crate", "Pier crew", "Undo"] {
            XCTAssertTrue(drawn.contains(words), "\(words) is not in the list:\n\(drawn)")
        }
    }

    func testTheWidgetReadsTheLastDayAndUndoesAtTheRevisionItShows() async {
        let source = AssistSource()
        source.ended = [WorkRowValue(ref: "w_one", state: "done", type: "task", title: "Ship the crate",
                                     project: "Pier", rev: 7)]
        let model = WidgetEventEnded(source: source)
        let now = Date(timeIntervalSince1970: 2_000_000_000)
        model.now = { now }
        await model.load(project: nil)
        XCTAssertEqual(source.askedSince, now.addingTimeInterval(-24 * 3600))
        XCTAssertEqual(model.rows.map(\.ref), ["w_one"])
        await model.undo(model.rows[0])
        XCTAssertEqual(source.undone.map(\.rev), [7])
        XCTAssertEqual(source.undone.map(\.project), ["Pier"])
        XCTAssertTrue(model.rows.isEmpty)
        XCTAssertNil(model.failure)
    }

    func testAFailedUndoKeepsTheRowAndSaysWhy() async throws {
        let source = AssistSource()
        source.ended = [WorkRowValue(ref: "w_one", state: "done", type: "task", title: "Ship the crate")]
        source.undoFails = true
        let model = WidgetEventEnded(source: source)
        await model.load(project: nil)
        await model.undo(model.rows[0])
        XCTAssertEqual(model.rows.count, 1)
        XCTAssertNil(model.pending.first)
        XCTAssertEqual(model.undoFailures["w_one"], "it changed in the meantime", "the reload keeps the reason")
        await model.load(project: nil)
        XCTAssertEqual(model.undoFailures["w_one"], "it changed in the meantime")
        let list = WidgetEventEndedList(model: model, project: nil)
            .padding(8).modifier(NativeGlassSurface(radius: 14)).environment(\.nativeSettingsTheme, .ember)
        let drawn = try WidgetInboxRender.draw(list, size: CGSize(width: 360, height: 150), name: "p18-undo-failed")
            .joined(separator: "\n")
        XCTAssertTrue(drawn.contains("changed in the meantime"), drawn)
        source.undoFails = false
        await model.undo(model.rows[0])
        XCTAssertNil(model.undoFailures["w_one"])
        XCTAssertTrue(model.rows.isEmpty)
    }

    private func endedRow(_ ref: String, _ title: String, at moment: Date) -> WorkRowValue {
        WorkRowValue(ref: ref, state: "done", type: "task", title: title,
                     eventEnded: ISO8601DateFormatter().string(from: moment))
    }

    func testAnUndoRowGoesWhenItsDayIsOverWithNothingElseChanging() async throws {
        let source = AssistSource()
        let start = Date(timeIntervalSince1970: 2_000_000_000)
        source.ended = [endedRow("w_one", "Ship the crate", at: start.addingTimeInterval(-23 * 3600)),
                        endedRow("w_two", "Paint the pier", at: start.addingTimeInterval(-3600))]
        let model = WidgetEventEnded(source: source)
        let clock = Clock(start)
        model.now = { clock.now }
        model.wait = { try await clock.sleep($0) }
        await model.load(project: nil)
        XCTAssertEqual(model.rows.map(\.ref), ["w_one", "w_two"])
        for _ in 0..<100 where clock.waits.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(clock.waits, [.seconds(3600)], "one timer, for the next row that ends")
        clock.pass(3601)
        for _ in 0..<100 where model.rows.count == 2 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(model.rows.map(\.ref), ["w_two"])
    }

    func testTheListReadsAgainWhenARowEndsSoTheNextOnesTakeItsPlace() async throws {
        let source = AssistSource()
        let start = Date(timeIntervalSince1970: 2_000_000_000)
        source.page = 1
        source.ended = [endedRow("w_one", "Ship the crate", at: start.addingTimeInterval(-23 * 3600)),
                        endedRow("w_two", "Paint the pier", at: start.addingTimeInterval(-3600))]
        let model = WidgetEventEnded(source: source)
        let clock = Clock(start)
        model.now = { clock.now }
        model.wait = { try await clock.sleep($0) }
        await model.load(project: nil)
        XCTAssertEqual(model.rows.map(\.ref), ["w_one"])
        for _ in 0..<100 where clock.waits.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        // The store no longer gives the row whose day is over.
        source.ended.removeFirst()
        clock.pass(3601)
        for _ in 0..<100 where model.rows.map(\.ref) != ["w_two"] { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(model.rows.map(\.ref), ["w_two"])
    }

    func testANoteTypedAgainWhileTheAgentStartsStaysThoughItReadsTheSame() async throws {
        let source = AssistSource()
        source.holdStart = true
        let drafts = WorkItemInspectorDrafts()
        let key = WorkItemInspectorDrafts.Key(ref: "w_one", purpose: "agent-note")
        let section = WorkAgentStartSection(model: WorkScreenModel(source: source), drafts: drafts,
                                            item: detail(state: "open", eventEnded: nil).item)
        let choice = (agent: choices.agents[1], account: choices.agents[1].accounts.first)
        drafts.binding(key).wrappedValue = "Check the crate"
        let first = Task { await section.start(choice, again: false, folder: "/code/pier") }
        while source.starting == nil { await Task.yield() }
        drafts.binding(key).wrappedValue = "Check the crate"
        source.starting?.resume()
        await first.value
        XCTAssertEqual(drafts.typed(key), "Check the crate")

        source.holdStart = false
        await section.start(choice, again: false, folder: "/code/pier")
        XCTAssertNil(drafts.typed(key), "the note that went out is cleared")
    }

    /// A reminder panel in a window that takes clicks.
    private func panel(_ source: AssistSource, _ drafts: WorkItemInspectorDrafts, who: String) async throws
        -> (window: NSWindow, host: NSView) {
        let section = WorkReminderSection(
            model: WorkScreenModel(source: source), drafts: drafts, item: detail(state: "open", eventEnded: nil).item,
            wait: WorkWait(who: who, what: "answer", since: "2026-12-30T10:00:00Z"), startsOpen: true
        ) { _, _ in AnyView(EmptyView()) }
        let (window, host) = WidgetInboxFeedTests.clickableHost(section, size: CGSize(width: 520, height: 460))
        try await until("the draft") { WidgetInboxRender.lines(in: host).contains { $0.contains("Mark as reminded") } }
        return (window, host)
    }

    private func until(_ what: String, _ ready: () -> Bool) async throws {
        for _ in 0..<200 where !ready() { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(ready(), "no \(what)")
    }

    private func press(_ words: String, _ panel: (window: NSWindow, host: NSView)) async throws {
        try await Task.sleep(for: .milliseconds(300))
        let drawn = WidgetInboxFeedTests.recognized(panel.host)
        let line = try XCTUnwrap(drawn.first { $0.text.contains(words) }, "\(words): \(drawn.map(\.text))")
        // The words can share a recognized line with their neighbours, so the click goes to their own part of it.
        let found = try XCTUnwrap(line.text.range(of: words))
        let width = line.box.width / CGFloat(line.text.count)
        let box = CGRect(x: line.box.minX + width * CGFloat(line.text.distance(from: line.text.startIndex,
                                                                                to: found.lowerBound)),
                         y: line.box.minY, width: width * CGFloat(words.count), height: line.box.height)
        WidgetInboxFeedTests.click(box, in: panel.window, host: panel.host)
        try await Task.sleep(for: .milliseconds(100))
    }

    private func editor(in view: NSView) -> NSTextView? {
        (view as? NSTextView) ?? view.subviews.lazy.compactMap { self.editor(in: $0) }.first
    }

    func testAReminderKeepsTheTextOfOnePersonAwayFromAnother() async throws {
        let source = AssistSource()
        let drafts = WorkItemInspectorDrafts()
        drafts.binding(WorkItemInspectorDrafts.reminderKey(ref: "w_one", who: "Ada", tone: .neutral, language: "en"))
            .wrappedValue = "Typed for Ada"
        let ada = try await panel(source, drafts, who: "Ada")
        defer { ada.window.close() }
        XCTAssertEqual(editor(in: ada.host)?.string, "Typed for Ada")
        let bo = try await panel(source, drafts, who: "Bo")
        defer { bo.window.close() }
        XCTAssertEqual(editor(in: bo.host)?.string, "Hello, how far is the crate?")
    }

    func testWhileAnotherToneLoadsTheShownTextStaysAndNothingChangesIt() async throws {
        UserDefaults.standard.removeObject(forKey: "work.reminder.tone")
        defer { UserDefaults.standard.removeObject(forKey: "work.reminder.tone") }
        let source = AssistSource()
        let drafts = WorkItemInspectorDrafts()
        drafts.binding(WorkItemInspectorDrafts.reminderKey(ref: "w_one", who: "Ada", tone: .neutral, language: "en"))
            .wrappedValue = "Typed in neutral"
        let shown = try await panel(source, drafts, who: "Ada")
        defer { shown.window.close() }
        XCTAssertEqual(editor(in: shown.host)?.isEditable, true)
        source.holdDrafts = true
        try await press("Firm", shown)
        try await until("the firm read") { source.draftsRead.last?.tone == .firm }
        try await until("a text that takes no typing") { editor(in: shown.host) == nil }
        XCTAssertTrue(WidgetInboxRender.lines(in: shown.host).contains { $0.contains("Typed in neutral") },
                      "the shown text keeps its own tone")
        try await press("Write with a model", shown)
        XCTAssertTrue(source.writes.isEmpty, "no model writes from a text that is not the asked one")
    }

    func testASlowerReplyOfAModelDoesNotReplaceANewerOneAfterThePanelWasClosed() async throws {
        UserDefaults.standard.removeObject(forKey: "work.reminder.tone")
        let source = AssistSource()
        let drafts = WorkItemInspectorDrafts()
        let key = WorkItemInspectorDrafts.reminderKey(ref: "w_one", who: "Ada", tone: .neutral, language: "en")
        let shown = try await panel(source, drafts, who: "Ada")
        defer { shown.window.close() }
        try await press("Write with a model", shown)
        try await until("the first request") { source.writes.count == 1 }
        try await press("Close", shown)
        try await press("Write a reminder", shown)
        try await until("the panel again") {
            WidgetInboxRender.lines(in: shown.host).contains { $0.contains("Mark as reminded") }
        }
        try await press("Write with a model", shown)
        try await until("the second request") { source.writes.count == 2 }
        source.writes[1].resume(returning: "The newer text")
        try await until("the newer text") { drafts.typed(key) == "The newer text" }
        source.writes[0].resume(returning: "The slower text")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(drafts.typed(key), "The newer text")
    }

    func testARowPastItsDayIsNotDrawnEvenBeforeTheTimerRuns() async throws {
        let source = AssistSource()
        let start = Date(timeIntervalSince1970: 2_000_000_000)
        source.ended = [endedRow("w_one", "Ship the crate", at: start.addingTimeInterval(-23 * 3600))]
        let model = WidgetEventEnded(source: source)
        let clock = Clock(start)
        model.now = { clock.now }
        model.wait = { try await clock.sleep($0) }
        await model.load(project: nil)
        clock.now = start.addingTimeInterval(2 * 3600)
        let list = WidgetEventEndedList(model: model, project: nil)
            .padding(8).modifier(NativeGlassSurface(radius: 14)).environment(\.nativeSettingsTheme, .ember)
        let drawn = try WidgetInboxRender.draw(list, size: CGSize(width: 360, height: 120), name: "p18-expired")
            .joined(separator: "\n")
        XCTAssertFalse(drawn.contains("Ship the crate"), drawn)
    }

    func testTheUndoSaysThatASessionGetsAMessageOnlyWhenItDoes() {
        XCTAssertTrue(WorkItemDetail.eventUndoHelp(tells: true).contains("gets a message"))
        XCTAssertFalse(WorkItemDetail.eventUndoHelp(tells: false).contains("message"))
    }

    func testAModelsTextKeepsWhatWasTypedAndGivesItBack() async throws {
        let drafts = WorkItemInspectorDrafts()
        let key = WorkItemInspectorDrafts.reminderKey(ref: "w_one", who: "Ada", tone: .neutral, language: "en")
        let reply = WorkReminderText(who: "Ada", language: "en", text: "Model text", by: "work, a model")
        drafts.binding(key).wrappedValue = "My own words"
        drafts.takeModelText(reply, into: key)
        XCTAssertEqual(drafts.typed(key), "Model text")
        XCTAssertEqual(drafts.ownTexts(key), ["My own words"])
        XCTAssertEqual(drafts.modelWriter(key), "work, a model")
        drafts.takeModelText(reply, into: key)
        XCTAssertEqual(drafts.ownTexts(key), ["My own words"], "a second model text does not take the place of mine")

        let source = AssistSource()
        let section = WorkReminderSection(
            model: WorkScreenModel(source: source), drafts: drafts,
            item: detail(state: "open", eventEnded: nil).item,
            wait: WorkWait(who: "Ada", what: "answer", since: "2026-12-30T10:00:00Z"), startsOpen: true
        ) { _, _ in AnyView(EmptyView()) }
        let drawn = try WidgetInboxRender.draw(section, size: CGSize(width: 380, height: 420), name: "p18-model-text",
                                               waitForDetail: true) { _, _ in
            WidgetInboxRender.waitFor("the fixed text") { !source.draftsRead.isEmpty }
        }.joined(separator: "\n")
        for words in ["Written by work, a model", "Back to my text", "Back to the fixed text"] {
            XCTAssertTrue(drawn.contains(words), "\(words) is not in the panel:\n\(drawn)")
        }
        drafts.binding(key).wrappedValue = "Changed by hand"
        XCTAssertNil(drafts.modelWriter(key))
    }

    func testNoTextOfThePersonIsLostOverSeveralModelTexts() {
        let drafts = WorkItemInspectorDrafts()
        let key = WorkItemInspectorDrafts.Key(ref: "w_one", purpose: "reminder:neutral:en")
        func write(_ text: String) {
            drafts.takeModelText(WorkReminderText(who: "Ada", language: "en", text: text, by: "a model"), into: key)
        }
        drafts.binding(key).wrappedValue = "My own words"
        write("First")
        drafts.binding(key).wrappedValue = "First, changed"
        write("Second")
        var back: [String?] = []
        for _ in 0..<3 {
            drafts.takeOwnText(key)
            back.append(drafts.typed(key))
        }
        XCTAssertEqual(back, ["First, changed", "My own words", "First, changed"])
        drafts.binding(key).wrappedValue = "One more"
        drafts.takeFixedText(key)
        XCTAssertNil(drafts.typed(key))
        XCTAssertEqual(drafts.ownTexts(key), ["My own words", "First, changed", "One more"])
    }

    func testAnActiveItemOffersOneMoreStart() async throws {
        let source = AssistSource()
        source.choices = WorkAgentChoices(folder: "/code/pier", agents: choices.agents, brief: "Read w_one first.")
        let screen = WorkScreenModel(source: source)
        let section = WorkAgentStartSection(model: screen, drafts: WorkItemInspectorDrafts(),
                                            item: detail(state: "active", eventEnded: nil).item, startsOpen: true)
        let drawn = try WidgetInboxRender.draw(section, size: CGSize(width: 380, height: 320), name: "p18-one-more",
                                               waitForDetail: true) { _, _ in
            WidgetInboxRender.waitFor("the choices") { source.agentReads > 0 }
        }.joined(separator: "\n")
        XCTAssertTrue(drawn.contains("Start one more"), drawn)
    }

    func testARefusedUndoInTheHubSaysSoAndKeepsTheReason() async throws {
        let source = AssistSource()
        source.undoFails = true
        let model = WorkScreenModel(source: source)
        await model.undoEventEnd(ref: "w_one", rev: 7, project: nil)
        let notice = try XCTUnwrap(model.noticeStack.notices.last)
        XCTAssertEqual(notice.text, "The item was not opened again")
        XCTAssertEqual(notice.tone, .error)
        XCTAssertEqual(notice.actions.map(\.label), ["Details"])
    }

    func testTheLiveSourceNamesTheRevisionOfAnUndo() async throws {
        let peer = FakeRPCPeer()
        try peer.start()
        defer { peer.stop() }
        let rpc = GenesisToolsRPC(path: peer.path, startService: {})
        defer { rpc.close() }
        let sent = peer.serve([("work.reopen", Self.reply("reopen", [:]))])
        let source = LiveWorkSource(rpc: rpc, walPath: peer.path + "-store/work.db-wal")
        try await source.undoEventEnd(ref: "w_one", rev: 7, project: "Pier")
        let params = try await sent.value
        XCTAssertEqual(params[0]["ref"] as? String, "w_one")
        XCTAssertEqual(params[0]["ifRev"] as? Int, 7)
    }

    func testAnAgentStartThatFailedDoesNotReadAsStartedAndOneMoreSaysAgain() async throws {
        let peer = FakeRPCPeer()
        try peer.start()
        defer { peer.stop() }
        let rpc = GenesisToolsRPC(path: peer.path, startService: {})
        defer { rpc.close() }
        let sent = peer.serve([
            ("work.startAgent", Self.reply("startAgent", Self.started(error: "the launcher ended with 1"))),
            ("work.startAgent", Self.reply("startAgent", Self.started(error: nil))),
        ])
        let source = LiveWorkSource(rpc: rpc, walPath: peer.path + "-store/work.db-wal")
        let first = WorkAgentRequest(ref: "w_one", agent: "claude", account: "work", note: nil, folder: nil,
                                     again: false)
        do {
            try await source.startAgent(first, project: "Pier")
            XCTFail("a failed launch read as started")
        } catch {
            XCTAssertEqual(error.localizedDescription, "the launcher ended with 1")
        }
        var second = first
        second.again = true
        try await source.startAgent(second, project: "Pier")
        let params = try await sent.value
        XCTAssertNil(params[0]["again"])
        XCTAssertEqual(params[1]["again"] as? Bool, true)
    }

    private static func started(error: String?) -> [String: Any] {
        var start: [String: Any] = ["item": "w_one", "agent": "claude", "account": "work", "folder": "/code/pier",
                                    "name": NSNull(),
                                    "ts": "2027-01-01T09:00:00Z"]
        start["error"] = error ?? NSNull()
        return ["dryRun": false, "brief": "Read w_one first.", "start": start]
    }

    private static func reply(_ verb: String, _ data: [String: Any]) -> [String: Any] {
        ["v": 1, "verb": verb, "ok": true, "data": data, "diagnostics": [], "next": []]
    }
}
