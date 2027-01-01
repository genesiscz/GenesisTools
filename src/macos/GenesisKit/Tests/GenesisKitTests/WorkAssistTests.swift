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
        return ended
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
        return WorkReminderText(who: who, language: "en", text: "Hello, how far is the crate?")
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
            notice.actions.first { $0.label == "Undo" }?.perform(notice.id)
            for _ in 0..<50 where source.marks.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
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
        for words in ["DONE BY AN EVENT", "Ship the crate", "Pier crew", "Undo"] {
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

    func testAFailedUndoKeepsTheRowAndSaysWhy() async {
        let source = AssistSource()
        source.ended = [WorkRowValue(ref: "w_one", state: "done", type: "task", title: "Ship the crate")]
        source.undoFails = true
        let model = WidgetEventEnded(source: source)
        await model.load(project: nil)
        await model.undo(model.rows[0])
        XCTAssertEqual(model.rows.count, 1)
        XCTAssertNil(model.pending.first)
    }
}
