import AppKit
import GenesisKitBase
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisKit

/// The wait, close check and triggers of an item in the Work screen: the same fields and words as the web panel
/// (src/work/ui/features/detail/Waits.tsx).
enum WorkWaitsFixture {
    static let detailJSON = #"""
    {
      "item": {
        "id": "w_waits0001", "title": "Card icon", "type": "task", "state": "open", "project": "Orchard",
        "fields": {
          "where": "src/fixture/card.ts:12",
          "waitingFor": {"who": "Design", "what": "review", "note": "Asked on the thread", "link": "https://example.com/mr/17",
                         "since": "2026-12-01T09:00:00.000Z"},
          "closeCheck": {"text": "The icon matches the design", "command": "echo checked"},
          "triggers": [
            {"id": "r1", "kind": "date", "target": "2026-12-20", "on": "reached", "effect": "ready",
             "addedTs": "2026-12-09T21:27:12.094Z"},
            {"id": "r2", "kind": "github-pr", "target": "https://github.com/example/project/pull/9", "on": "approved",
             "arg": "alice", "effect": "note", "fromWait": true, "addedTs": "2026-12-09T21:28:12.094Z"}
          ]
        }
      },
      "refs": {"out": [], "in": []},
      "pointers": [],
      "log": [
        {"seq": 3, "v": 1, "ts": "2026-12-09T21:30:00.000Z", "item": "w_waits0001",
         "actor": {"kind": "agent", "harness": "cli", "sessionTitle": null}, "kind": "triggered",
         "payload": {"trigger": {"id": "r2", "kind": "github-pr", "target": "https://github.com/example/project/pull/9",
                                 "on": "approved", "effect": "note"},
                     "event": "approved", "text": "PR #9 was approved by alice",
                     "url": "https://github.com/example/project/pull/9", "set": {}},
         "origin": {"via": "local"}}
      ]
    }
    """#

    static let triggersJSON = #"""
    {
      "rows": [
        {"def": {"id": "r1", "kind": "date", "target": "2026-12-20", "on": "reached", "effect": "ready"},
         "label": "Date 2026-12-20 · is reached", "state": {"failures": 0}},
        {"def": {"id": "r2", "kind": "github-pr", "target": "https://github.com/example/project/pull/9", "on": "approved",
                 "arg": "alice", "effect": "note", "fromWait": true},
         "label": "GitHub PR · approved by alice", "url": "https://github.com/example/project/pull/9",
         "state": {"lastCheckTs": "2026-12-09T08:00:00.000Z", "nextCheckTs": "2026-12-09T08:15:00.000Z", "failures": 2,
                   "lastError": "HTTP 502"}}
      ],
      "kinds": [
        {"id": "date", "label": "Date", "events": [{"id": "reached", "label": "is reached"}]},
        {"id": "github-pr", "label": "GitHub PR",
         "events": [{"id": "merged", "label": "is merged"}, {"id": "approved", "label": "approved", "arg": "user"}]}
      ]
    }
    """#

    static func detail() throws -> WorkItemDetail {
        try JSONDecoder().decode(WorkItemDetail.self, from: Data(detailJSON.utf8))
    }

    static func triggers() throws -> WorkTriggers {
        try JSONDecoder().decode(WorkTriggers.self, from: Data(triggersJSON.utf8))
    }
}

final class WorkWaitsTests: XCTestCase {
    func testTheDetailDecodesTheWaitCloseCheckAndTriggersAndKeepsThemOutOfTheTextFields() throws {
        let item = try WorkWaitsFixture.detail().item
        XCTAssertEqual(item.wait, WorkWait(who: "Design", what: "review", note: "Asked on the thread",
                                           link: "https://example.com/mr/17", since: "2026-12-01T09:00:00.000Z"))
        XCTAssertEqual(item.closeCheck, WorkCloseCheck(text: "The icon matches the design", command: "echo checked"))
        XCTAssertEqual(item.triggers.map(\.id), ["r1", "r2"])
        XCTAssertEqual(item.triggers.map(\.fromWait), [false, true])
        XCTAssertEqual(item.triggers.last?.arg, "alice")
        XCTAssertEqual(item.fields?["where"], "src/fixture/card.ts:12")
        for key in ["waitingFor", "closeCheck", "triggers"] {
            XCTAssertNil(item.fields?[key], "\(key) has its own section, not a line of raw JSON")
        }
    }

    func testAFiredTriggerSaysWhatHappenedAndWhere() throws {
        let event = try XCTUnwrap(try WorkWaitsFixture.detail().log.first)
        XCTAssertEqual(event.action, "fired a trigger")
        XCTAssertEqual(event.summary, "PR #9 was approved by alice\nhttps://github.com/example/project/pull/9")
        XCTAssertTrue(WorkNotifyWords.actions.contains("triggered"))
        XCTAssertEqual(WorkNotifyWords.action("triggered"), "Trigger fired")
        XCTAssertEqual(WorkWords.field("waitingFor"), "Waiting for")
    }

    func testTheWordsAreTheWebPanelsWords() throws {
        XCTAssertEqual(WorkWaitWords.kinds.map(WorkWaitWords.kind),
                       ["An answer", "A review", "A decision", "A merge", "A deploy", "Something else"])
        XCTAssertEqual(WorkWaitWords.effect("ready"), "Clears the wait")
        XCTAssertEqual(WorkWaitWords.effect("note"), "Only tells the inbox")
        XCTAssertEqual(WorkWaitWords.effect("finish"), "Ends the item, with the event as its proof")
        let now = try XCTUnwrap(WorkWaitWords.date("2026-12-09T12:00:00.000Z"))
        XCTAssertEqual(WorkWaitWords.age(since: "2026-12-09T08:00:00Z", now: now), "today")
        XCTAssertEqual(WorkWaitWords.age(since: "2026-12-01T09:00:00.000Z", now: now), "8 d")
        XCTAssertEqual(WorkWaitWords.day("2026-12-20", now: now), "Dec 20")
        XCTAssertEqual(WorkWaitWords.day("2026-12-20", time: true, now: now), "Dec 20", "a day has no time")
        XCTAssertEqual(WorkWaitWords.day("2025-12-04", now: now), "Dec 4, 2025")
        XCTAssertEqual(WorkWaitWords.check(nil, now: now).text, "Not checked yet")
        let triggers = try WorkWaitsFixture.triggers()
        let failing = WorkWaitWords.check(triggers.rows[1].state, now: now)
        XCTAssertTrue(failing.failing)
        XCTAssertTrue(failing.text.hasPrefix("Failed 2 times: HTTP 502; next Dec 9, "), failing.text)
        XCTAssertEqual(WorkWaitWords.check(.init(failures: 1, lastError: nil), now: now).text, "Failed once: no reason given")
        XCTAssertEqual(WorkWaitWords.event(triggers.rows[1].def, kinds: triggers.kinds), "approved by alice")
        XCTAssertEqual(WorkWaitWords.event(triggers.rows[0].def, kinds: triggers.kinds), "is reached")
        XCTAssertNotNil(WorkWaitWords.webAddress("https://example.com/mr/17"))
        XCTAssertNil(WorkWaitWords.webAddress("2026-12-20"))
        XCTAssertNil(WorkWaitWords.webAddress("javascript:alert(1)"))
    }

    func testTheAddFormNeedsATargetAndLeavesTheEventToTheStoreWithoutAKind() {
        XCTAssertEqual(WorkTriggerForm(target: "  ").build(ref: "w_1"),
                       .problem("Write what to watch: an MR or PR address, an ADO work item, or a day."))
        var form = WorkTriggerForm(target: " https://github.com/example/project/pull/9 ")
        form.on = "approved"
        XCTAssertEqual(form.build(ref: "w_1"),
                       .request(WorkTriggerRequest(ref: "w_1", target: "https://github.com/example/project/pull/9")))
        form.kind = "github-pr"
        form.arg = " alice "
        form.effect = "note"
        XCTAssertEqual(form.build(ref: "w_1"),
                       .request(WorkTriggerRequest(ref: "w_1", target: "https://github.com/example/project/pull/9",
                                                   kind: "github-pr", on: "approved", arg: "alice", effect: "note")))
    }

    @MainActor
    func testAnEditSendsNullToClearAndLeavesUntouchedFieldsOut() throws {
        func sent(_ edit: WorkItemEdit) throws -> [String: Any] {
            let params = try LiveWorkSource.editParams(ref: "w_1", edit: edit, project: "Orchard")
            let data = try JSONEncoder().encode(params)
            var object = try XCTUnwrap(JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) as? [String: Any])
            object.removeValue(forKey: "call")
            return object
        }
        let stop = try sent(WorkItemEdit(waitingFor: .clear))
        XCTAssertEqual(Set(stop.keys), ["ref", "waitingFor"])
        XCTAssertTrue(stop["waitingFor"] is NSNull)
        let wait = try sent(WorkItemEdit(waitingFor: .of(" Design "), waitingWhat: "review", waitingLink: .of("")))
        XCTAssertEqual(wait["waitingFor"] as? String, "Design")
        XCTAssertEqual(wait["waitingWhat"] as? String, "review")
        XCTAssertTrue(wait["waitingLink"] is NSNull)
        XCTAssertNil(wait["closeCheck"])
        XCTAssertThrowsError(try sent(WorkItemEdit(waitingWhat: "lunch")))
        let check = try sent(WorkItemEdit(closeCheckCommand: .of("bun run test")))
        XCTAssertEqual(Set(check.keys), ["ref", "closeCheckCommand"])

        XCTAssertEqual(WorkItemEdit(waitingFor: .clear).done, "Stopped waiting")
        XCTAssertEqual(WorkItemEdit(waitingNote: .of("x")).done, "Wait saved")
        XCTAssertEqual(WorkItemEdit(closeCheck: .clear).done, "Close check removed")
        XCTAssertEqual(WorkItemEdit(closeCheckCommand: .clear).done, "Command removed")
        XCTAssertEqual(WorkItemEdit(closeCheck: .of("x")).done, "Close check saved")
        XCTAssertEqual(WorkScreenAction.untrigger(ref: "w_1", id: "r1").done, "Trigger removed")
    }
}

extension WorkWaitsTests {
    /// Every change of a wait or a close check has an Undo that puts the old values back.
    func testTheUndoOfAnEditPutsTheOldWaitAndCloseCheckBack() throws {
        let item = try WorkWaitsFixture.detail().item
        XCTAssertEqual(WorkItemEdit(waitingFor: .clear).undoing(item),
                       WorkItemEdit(waitingFor: .set("Design"), waitingWhat: "review", waitingNote: .set("Asked on the thread"),
                                    waitingLink: .set("https://example.com/mr/17")))
        XCTAssertEqual(WorkItemEdit(closeCheckCommand: .clear).undoing(item),
                       WorkItemEdit(closeCheck: .set("The icon matches the design"), closeCheckCommand: .set("echo checked")))
        var bare = item
        bare.wait = nil
        bare.closeCheck = nil
        XCTAssertEqual(WorkItemEdit(waitingFor: .set("Design")).undoing(bare), WorkItemEdit(waitingFor: .clear))
        XCTAssertEqual(WorkItemEdit(closeCheck: .set("x")).undoing(bare), WorkItemEdit(closeCheck: .clear))
    }

    /// A typed field of another shape stays a text line, and the item still reads.
    func testAFieldOfAnotherShapeStaysTextAndTheItemStillReads() throws {
        let json = WorkWaitsFixture.detailJSON
            .replacingOccurrences(of: #""closeCheck": {"text": "The icon matches the design", "command": "echo checked"},"#,
                                  with: #""closeCheck": "a plain sentence", "remind": [{"at": "2026-12-01T09:00:00Z"}],"#)
        let item = try JSONDecoder().decode(WorkItemDetail.self, from: Data(json.utf8)).item
        XCTAssertNil(item.closeCheck)
        XCTAssertEqual(item.fields?["closeCheck"], "a plain sentence")
        XCTAssertEqual(item.reminders, [WorkReminder(at: "2026-12-01T09:00:00Z")])
        XCTAssertNil(item.fields?["remind"])
        XCTAssertEqual(WorkWords.field("remind"), "Reminders")
        XCTAssertEqual(WorkWords.field("userSees"), "What a user sees")
    }
}

@MainActor
extension WorkWaitsTests {
    /// The three sections drawn off screen and read back: what the user sees, not what the code says.
    func testTheInspectorDrawsTheWaitTriggersAndCloseCheck() async throws {
        let item = try WorkWaitsFixture.detail().item
        let triggers = try WorkWaitsFixture.triggers()
        var reads = 0
        let view = WorkItemWaits(item: item, pending: false, write: { _, _ in true },
                                 readTriggers: { reads += 1; return triggers },
                                 externalLink: { title, _ in AnyView(Text(title)) })
            .padding(16)
            .frame(width: 460, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let size = CGSize(width: 460, height: 900)
        let (window, host) = HostedShot.host(view, size: size)
        defer { window.close() }
        let end = Date().addingTimeInterval(2)
        while reads == 0, Date() < end { RunLoop.main.run(until: Date().addingTimeInterval(0.02)) }
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.layoutSubtreeIfNeeded()
        XCTAssertEqual(reads, 1, "the triggers are read once when the item has some")
        let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-waits.png"))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        for expected in ["Waiting for", "Design", "A review", "Asked on the thread", "Triggers", "is reached",
                         "approved by alice", "Only tells the inbox", "armed by the review wait", "Failed 2 times", "Dec 20",
                         "Add a trigger", "Close check", "The icon matches the design", "echo checked", "Stop waiting"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
    }
}


/// The assignee, the snooze, the outside blockers and the reminders of an item (Work follow-ups, phase 2), with the
/// web's words (src/work/ui/features/grid/EditCell.tsx, GridView.tsx).
enum WorkPhase2Fixture {
    static let detailJSON = #"""
    {
      "item": {
        "id": "w_block0001", "title": "Card icon", "type": "task", "state": "open", "project": "Orchard",
        "fields": {
          "assignee": "owner",
          "waitingFor": {"who": "me", "what": "other", "since": "2026-12-09T23:57:42.962Z", "until": "2026-12-15"},
          "blockers": [
            {"id": "b6", "kind": "gitlab-mr", "target": "https://gitlab.example.com/acme/shop/-/merge_requests/7",
             "label": "acme/shop!7", "note": "The API change lands first", "triggers": ["r6", "r6.2"],
             "addedTs": "2026-12-09T23:57:41.619Z"},
            {"id": "b7", "target": "Design sign-off", "label": "Design sign-off"}
          ]
        }
      },
      "refs": {"out": [], "in": []},
      "pointers": [],
      "log": [
        {"seq": 5, "v": 1, "ts": "2026-12-10T08:00:00.000Z", "item": "w_block0001",
         "actor": {"kind": "agent", "harness": "cli", "sessionTitle": "work-triggers"}, "kind": "reminded",
         "payload": {"reminder": "wait", "key": "2026-12-01T09:00:00.000Z", "text": "has waited 9 days for Design (review)"},
         "origin": {"via": "local"}},
        {"seq": 4, "v": 1, "ts": "2026-12-09T23:58:08.300Z", "item": "w_block0001",
         "actor": {"kind": "agent", "harness": "cli", "sessionTitle": "work-triggers"}, "kind": "reminded",
         "payload": {"reminder": "due", "key": "2026-12-10", "text": "due today, 2026-12-10"}, "origin": {"via": "local"}}
      ]
    }
    """#

    static func detail() throws -> WorkItemDetail {
        try JSONDecoder().decode(WorkItemDetail.self, from: Data(detailJSON.utf8))
    }

    /// A local moment of a day in December 2026.
    static func december(_ day: Int, hour: Int = 12) -> Date {
        Calendar.current.date(from: DateComponents(year: 2026, month: 12, day: day, hour: hour)) ?? Date()
    }
}

extension WorkWaitsTests {
    func testTheDetailDecodesTheAssigneeTheSnoozeTheOutsideBlockersAndTheReminders() throws {
        let detail = try WorkPhase2Fixture.detail()
        let item = detail.item
        XCTAssertEqual(item.assignee, "owner")
        XCTAssertEqual(item.wait?.until, "2026-12-15")
        XCTAssertEqual(item.wait?.isSnooze, true)
        XCTAssertEqual(item.blockers.map(\.id), ["b6", "b7"])
        XCTAssertEqual(item.blockers[0].kindWords, "GitLab MR")
        XCTAssertEqual(item.blockers[0].triggers, ["r6", "r6.2"])
        XCTAssertNil(item.blockers[1].kindWords, "a target no kind reads has no kind words")
        XCTAssertEqual(item.blockers[1].triggers, [])
        XCTAssertNil(item.fields?["assignee"], "the assignee has its own section, not a text line")
        XCTAssertNil(item.fields?["blockers"], "the blockers are rows, not a JSON text line")
        // The activity of a reminder: the verb, and the text the triggers run wrote (payload.text).
        XCTAssertEqual(detail.log.map(\.action), ["nudged about the wait", "sent a due reminder"])
        XCTAssertEqual(detail.log.map(\.summary), ["has waited 9 days for Design (review)", "due today, 2026-12-10"])
    }

    @MainActor
    func testTheAssigneeEditSendsTheNameOrNullAndItsUndoPutsTheOldOneBack() throws {
        let item = try WorkPhase2Fixture.detail().item
        let set = try LiveWorkSource.editParams(ref: "w_1", edit: WorkItemEdit(assignee: .of(" me ")), project: "Orchard")
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(set)) as? [String: Any])
        XCTAssertEqual(sent["assignee"] as? String, "me")
        XCTAssertNil(sent["waitingFor"])
        let clear = try LiveWorkSource.editParams(ref: "w_1", edit: WorkItemEdit(assignee: .clear), project: "Orchard")
        let cleared = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(clear)) as? [String: Any])
        XCTAssertTrue(cleared["assignee"] is NSNull)
        XCTAssertEqual(WorkItemEdit(assignee: .set("alice")).done, "Assignee saved")
        XCTAssertEqual(WorkItemEdit(assignee: .clear).done, "Assignee removed")
        XCTAssertEqual(WorkItemEdit(assignee: .clear).verb, "change the assignee of")
        XCTAssertEqual(WorkItemEdit(assignee: .set("alice")).undoing(item), WorkItemEdit(assignee: .set("owner")))
        var nobody = item
        nobody.assignee = nil
        XCTAssertEqual(WorkItemEdit(assignee: .set("alice")).undoing(nobody), WorkItemEdit(assignee: .clear))
    }

    @MainActor
    func testTheSnoozeAndBlockerWritesHaveTheirWordsAndTheListReadsTheSnoozedItems() throws {
        // A day of another year reads with its year.
        let year = Calendar.current.component(.year, from: Date())
        XCTAssertEqual(WorkScreenAction.snooze(ref: "w_1", until: "\(year)-12-15").done, "Snoozed until Dec 15")
        XCTAssertEqual(WorkScreenAction.unsnooze(ref: "w_1").done, "Unsnoozed")
        XCTAssertEqual(WorkScreenAction.block(ref: "w_1", target: "x").done, "Blocker added")
        XCTAssertEqual(WorkScreenAction.unblock(ref: "w_1", blocker: "b1").done, "Blocker removed")
        XCTAssertEqual(WorkScreenAction.block(ref: "w_1", target: "x").verb, "add a blocker to")
        XCTAssertEqual(WorkScreenAction.unblock(ref: "w_2", blocker: "b1").ref, "w_2")
        func json(_ value: some Encodable) throws -> [String: Any] {
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) as? [String: Any])
        }
        let snoozed = try json(LiveWorkSource.snoozedParams(project: "Orchard"))
        XCTAssertEqual(snoozed["snoozed"] as? String, "only")
        XCTAssertEqual(snoozed["fields"] as? [String], ["ref", "waiting"])
        XCTAssertEqual(snoozed["project"] as? String, "Orchard")
        // The plan tree reads the snoozed items too, so showing them needs no second read.
        let outline = try json(LiveWorkSource.outlineParams(project: "Orchard", root: nil))
        XCTAssertEqual(outline["snoozed"] as? String, "show")
        XCTAssertEqual(outline["depth"] as? Int, 32)
        XCTAssertEqual(WorkWaitWords.day("2026-12-15T09:30", time: true, now: WorkPhase2Fixture.december(10)), "Dec 15, 09:30")
    }

    func testTheSnoozeChoicesAreTomorrowTheNextMondayAndAWeekEachDayOnce() {
        let wednesday = WorkSnooze.choices(now: WorkPhase2Fixture.december(9))
        XCTAssertEqual(wednesday.map(\.day), ["2026-12-10", "2026-12-14", "2026-12-16"])
        XCTAssertEqual(wednesday.map(\.label), ["Tomorrow, Dec 10", "Next Monday, Dec 14", "In a week, Dec 16"])
        // On a Sunday the next Monday is tomorrow; on a Monday it is a week from today.
        XCTAssertEqual(WorkSnooze.choices(now: WorkPhase2Fixture.december(13)).map(\.id), ["tomorrow", "week"])
        XCTAssertEqual(WorkSnooze.choices(now: WorkPhase2Fixture.december(14)).map(\.id), ["tomorrow", "week"])
        XCTAssertEqual(WorkSnooze.day(WorkPhase2Fixture.december(31, hour: 23)), "2026-12-31")
    }

    func testTheNotifyGridHasTheDueAndOldWaitColumnsAfterTheTriggerColumn() {
        let actions = WorkNotifyWords.actions
        XCTAssertEqual(Array(actions.suffix(4)), ["triggered", "due", "wait-nudge", "urgent"])
        XCTAssertEqual(WorkNotifyWords.action("due"), "Due")
        XCTAssertEqual(WorkNotifyWords.action("wait-nudge"), "Old wait")
    }
}

@MainActor
extension WorkWaitsTests {
    /// The snoozed wait, the outside blockers and the assignee drawn off screen and read back.
    func testTheInspectorDrawsTheSnoozeTheOutsideBlockersAndTheAssignee() async throws {
        let item = try WorkPhase2Fixture.detail().item
        var other = item
        other.assignee = "alice"
        let view = VStack(alignment: .leading, spacing: 20) {
            WorkAssigneeBlock(item: item, pending: false, write: { _, _ in true })
            WorkAssigneeBlock(item: other, pending: false, write: { _, _ in true })
            WorkItemWaits(item: item, pending: false, write: { _, _ in true },
                          readTriggers: { WorkTriggers() }, externalLink: { title, _ in AnyView(Text(title)) })
        }
            .font(.system(size: 12))
            .padding(16)
            .frame(width: 460, alignment: .topLeading)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let (window, host) = HostedShot.host(view, size: CGSize(width: 460, height: 760))
        defer { window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.2))
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(HostedShot.bitmap(host))
        if let folder = ProcessInfo.processInfo.environment["WORK_SHOTS"] {
            let png = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
            try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("work-phase2-inspector.png"))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        for expected in ["Owner", "Clear", "alice", "Assign to me", "Snoozed", "Snoozed until Dec 15", "Move the snooze",
                         "Unsnooze now", "Outside blockers", "GitLab MR", "acme/shop", "The API change lands first",
                         "Design sign-off", "Add blocker"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
        XCTAssertFalse(drawn.contains("Waiting for"), "a snooze reads as Snoozed, not as a wait on me")
    }

    /// The add form of a blocker in a window that never becomes key: Return adds it with the Undo that removes it by its
    /// address, and Escape closes the form.
    func testTheBlockerFormAddsOnReturnWithAnUndoAndClosesOnEscape() async throws {
        var written: [(WorkScreenAction, WorkScreenAction?)] = []
        var closed = 0
        let form = WorkBlockerAddForm(ref: "w_block0001", pending: false,
                                      write: { action, undo in written.append((action, undo)); return true },
                                      done: { closed += 1 })
        let window = QuietWindow(AnyView(form.frame(width: 360).environment(\.colorScheme, .dark)),
                                 size: NSSize(width: 360, height: 200))
        defer { window.close() }
        window.claimKey()
        await window.settle(0.3)
        XCTAssertNotNil(window.editingText, "the address field takes the keys when the form opens")
        window.press(.returnKey)
        await window.settle(0.1)
        XCTAssertTrue(written.isEmpty, "an empty address writes nothing")
        await window.settle(0.1)
        let content = try XCTUnwrap(window.window.contentView)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(HostedShot.bitmap(content)?.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(drawn.contains("Write what blocks it"), "the form says what is missing: \(drawn)")
        window.type("https://gitlab.example.com/acme/shop/-/merge_requests/8")
        window.press(.escape)
        await window.settle(0.1)
        XCTAssertEqual(closed, 1, "Escape closes the form")
        XCTAssertTrue(written.isEmpty, "Escape writes nothing")
        window.press(.returnKey)
        let end = Date().addingTimeInterval(2)
        while closed == 1, Date() < end { await window.settle(0.05) }
        let target = "https://gitlab.example.com/acme/shop/-/merge_requests/8"
        XCTAssertEqual(written.map(\.0), [.block(ref: "w_block0001", target: target)])
        XCTAssertEqual(written.map(\.1), [.unblock(ref: "w_block0001", blocker: target)])
        XCTAssertEqual(closed, 2, "a saved blocker closes the form")
    }
}


extension WorkWaitsTests {
    /// The triggers read of no item carries this Mac's settings; a machineSet sends the path and the value, null for the
    /// built-in value, and its reply names the value before.
    @MainActor
    func testTheMachineSettingsDecodeFromTheTriggersReadAndAWriteSendsThePathAndTheValue() throws {
        let json = #"""
        {"rows": [], "kinds": [], "scheduled": false,
         "settings": {"everyMinutes": 10, "onBattery": "slow", "batteryEveryMinutes": 30},
         "reminders": {"due": {"enabled": true, "hour": 9}, "wait": {"enabled": false, "afterDays": 7}}}
        """#
        let machine = try JSONDecoder().decode(WorkMachineSettings.self, from: Data(json.utf8))
        XCTAssertEqual(machine.settings, .init(everyMinutes: 10, onBattery: "slow", batteryEveryMinutes: 30))
        XCTAssertEqual(machine.reminders.due, .init(enabled: true, hour: 9))
        XCTAssertEqual(machine.scheduled, false)
        XCTAssertEqual(machine.value(.waitAfterDays), .number(7))
        XCTAssertEqual(machine.setting(.onBattery, to: .choice("skip")).settings.onBattery, "skip")
        XCTAssertEqual(machine.setting(.dueHour, to: .reset), machine, "a reset waits for the read of the built-in value")

        func sent(_ setting: WorkMachineSetting, _ value: WorkMachineValue) throws -> String {
            let params = try LiveWorkSource.machineParams(setting, to: value)
            var object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any])
            object.removeValue(forKey: "call")
            return String(decoding: try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]), as: UTF8.self)
        }
        XCTAssertEqual(try sent(.dueEnabled, .flag(false)), #"{"path":"reminders.due.enabled","value":false}"#)
        XCTAssertEqual(try sent(.everyMinutes, .number(15)), #"{"path":"triggers.everyMinutes","value":15}"#)
        XCTAssertEqual(try sent(.onBattery, .choice("skip")), #"{"path":"triggers.onBattery","value":"skip"}"#)
        XCTAssertEqual(try sent(.waitAfterDays, .reset), #"{"path":"reminders.wait.afterDays","value":null}"#)
        for setting in WorkMachineSetting.allCases {
            XCTAssertNotNil(WorkMachineSetParamsPath(rawValue: setting.rawValue), "the service knows \(setting.rawValue)")
        }

        let reset = try JSONDecoder().decode(WorkMachineReply.self, from: Data(#"{"path":"reminders.due.hour","from":null,"to":9,"file":"/x"}"#.utf8))
        XCTAssertEqual(reset.from.machine, .reset)
        XCTAssertEqual(reset.to.machine, .number(9))
        let flag = try JSONDecoder().decode(WorkMachineReply.self, from: Data(#"{"path":"reminders.due.enabled","from":true,"to":false,"file":"/x"}"#.utf8))
        XCTAssertEqual(flag.from.machine, .flag(true))
        XCTAssertEqual(flag.to.machine, .flag(false))
    }
}


// MARK: - The session picker, and typed text that survives (work UX round 4, P6)

/// A source that answers the reads a write needs and records every write. Its sessions are invented; no test names a
/// real session.
@MainActor
private final class PickerFixtureSource: WorkSource {
    var performed: [WorkScreenAction] = []

    func projects() async throws -> [String] { ["App"] }
    func snapshot(project: String) async throws -> WorkSnapshotValue {
        WorkSnapshotValue(project: project, containers: [], triage: [])
    }
    func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("No fixture item \(ref)") }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        performed.append(action)
        return WorkActionOutcome(ok: true, message: action.done)
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }
}

private enum PickerFixture {
    static let now = Date()
    static let badge = WorkSessionValue(sessionId: "11111111-aaaa-4bbb-8ccc-000000000001", harness: "claude-code",
                                        harnessLabel: "Claude Code", title: "Wire the badge", project: "App",
                                        lastAt: now.addingTimeInterval(-600), live: true, projects: ["App"])
    static let sync = WorkSessionValue(sessionId: "22222222-aaaa-4bbb-8ccc-000000000002", harness: "codex",
                                       harnessLabel: "Codex", title: "Fix the sync", project: "App",
                                       lastAt: now.addingTimeInterval(-60), live: true, projects: ["App"])
    static let review = WorkSessionValue(sessionId: "33333333-aaaa-4bbb-8ccc-000000000003", harness: "claude-code",
                                         harnessLabel: "Claude Code", title: "Old review", project: "App",
                                         lastAt: now.addingTimeInterval(-3 * 86_400), live: false, projects: ["App"])
    static let elsewhere = WorkSessionValue(sessionId: "44444444-aaaa-4bbb-8ccc-000000000004", harness: "codex",
                                            title: "Another project", project: "Other", live: true, projects: ["Other"])
    static let sessions = [review, badge, sync, elsewhere]
}

/// Holds which item the field shows, as the inspector does with `.id(ref)`.
@MainActor
private final class ShownItem: ObservableObject {
    @Published var ref = "w_draft0001"
}

private struct InlineDraftHost: View {
    @ObservedObject var shown: ShownItem
    let context: WorkEditContext

    var body: some View {
        WorkInlineText(value: "The API lands", empty: "Add what exactly it waits for",
                       label: "What exactly it waits for", identifier: "work.detail.wait.note", ref: shown.ref) { _ in true }
            .id(shown.ref)
            .padding(12)
            .frame(width: 380, alignment: .topLeading)
            .environment(\.workEditContext, context)
            .environment(\.colorScheme, .dark)
    }
}

@MainActor
extension WorkWaitsTests {
    /// Two live sessions (the most recent first), then the old one, then the people, then the roles; a person named
    /// twice in two spellings is one row, a worker label of a known session is that session, and another project's
    /// session is left out. A typed name that is none of them is the last row.
    func testThePickerListsTheLiveSessionsThenTheOldOneThenPeopleAndATypedName() {
        let rows = WorkSessionPicker.choices(sessions: PickerFixture.sessions,
                                             people: ["dana", "Dana", "claude-code 33333333", "me"], current: nil,
                                             project: "App", query: "").rows
        XCTAssertEqual(rows.map(\.group), [.live, .live, .sessions, .people, .roles, .roles, .roles, .roles])
        XCTAssertEqual(rows.prefix(3).map(\.value), [PickerFixture.sync.sessionId, PickerFixture.badge.sessionId,
                                                     PickerFixture.review.sessionId])
        XCTAssertEqual(rows.prefix(4).map(\.face.name), ["Fix the sync", "Wire the badge", "Old review", "dana"])
        XCTAssertEqual(rows.suffix(4).map(\.value), ["owner", "lead", "worker", "poster"])
        XCTAssertFalse(rows.contains { $0.face.sessionId == PickerFixture.elsewhere.sessionId }, "another project's session")

        let typed = WorkSessionPicker.choices(sessions: PickerFixture.sessions, people: ["dana"], current: nil,
                                              project: "App", query: "alice").rows
        XCTAssertEqual(typed.map(\.group), [.typed])
        XCTAssertEqual(typed.map(\.value), ["alice"], "a typed name that is no session and no person stays a pick")
        let found = WorkSessionPicker.choices(sessions: PickerFixture.sessions, people: ["dana"], current: nil,
                                              project: "App", query: "dana").rows
        XCTAssertEqual(found.map(\.group), [.people], "a typed name that is a person offers that person, not a copy")
        let bySync = WorkSessionPicker.choices(sessions: PickerFixture.sessions, people: [], current: nil,
                                               project: "App", query: "sync").rows
        XCTAssertEqual(bySync.first?.value, PickerFixture.sync.sessionId, "typing finds a session by its title")

        let labels = WorkSessionPicker.choices(sessions: PickerFixture.sessions, people: [], current: nil,
                                               project: "App", query: "", stores: .label).rows
        XCTAssertEqual(labels.first?.value, "codex 22222222", "who an item waits for stores the worker label")
        let assigned = WorkSessionPicker.choices(sessions: PickerFixture.sessions, people: [], current: "dana",
                                                 project: "App", query: "").rows
        XCTAssertEqual(assigned.first?.group, .nobody, "Nobody comes first while somebody is picked")
        XCTAssertTrue(assigned.contains { $0.group == .people && $0.value == "dana" }, "the picked name is a row")
        XCTAssertEqual(WorkSessionPicker.people(["dana", "alice", "Dana", "bob", "alice", "dana"]), ["dana", "alice", "bob"])
    }

    /// Two sessions whose ids share their first eight characters are two rows, each picked by its whole id.
    func testThePickerListsTwoSessionsThatShareTheirShortId() {
        let first = WorkSessionValue(sessionId: "55555555-aaaa-4bbb-8ccc-000000000005", harness: "codex",
                                     title: "Plant the beds", project: "App", live: false, projects: ["App"])
        let second = WorkSessionValue(sessionId: "55555555-aaaa-4bbb-8ccc-000000000006", harness: "codex",
                                      title: "Water the beds", project: "App", live: false, projects: ["App"])
        let rows = WorkSessionPicker.choices(sessions: [first, second], people: [], current: nil, project: "App",
                                             query: "").rows.filter { $0.group == .sessions }
        XCTAssertEqual(Set(rows.compactMap(\.value)), [first.sessionId, second.sessionId])
    }

    /// Up, Down and Return in a window that never becomes key: Return with nothing typed picks nothing, typing finds a
    /// session, Return picks it, and the assignee edit it makes sends the whole session id to the source.
    func testThePickerPicksWithTheKeysAndAPickedSessionIsSentAsTheAssignee() async throws {
        let source = PickerFixtureSource()
        let model = WorkScreenModel(source: source)
        model.project = "App"
        var picks: [String?] = []
        var closed = 0
        let picker = WorkSessionPicker(sessions: PickerFixture.sessions, people: ["dana"], current: nil, project: "App",
                                       cancel: { closed += 1 }) { picks.append($0) }
        let window = QuietWindow(AnyView(picker.environment(\.colorScheme, .dark)), size: NSSize(width: 360, height: 480))
        defer { window.close() }
        window.claimKey()
        await window.settle(0.4)
        XCTAssertNotNil(window.editingText, "the find field takes the keys when the picker opens")
        window.press(.returnKey)
        await window.settle(0.1)
        XCTAssertTrue(picks.isEmpty, "Return with nothing typed picks nothing")
        window.type("badge")
        await window.settle(0.2)
        window.press(.down)
        await window.settle(0.1)
        window.press(.returnKey)
        await window.settle(0.1)
        XCTAssertEqual(picks, [PickerFixture.badge.sessionId], "Return picks the highlighted session")
        window.press(.escape)
        await window.settle(0.1)
        XCTAssertEqual(closed, 1, "Esc closes the picker")

        let edit = WorkItemEdit(assignee: WorkAssigneeBlock.assignee(picks.first ?? nil))
        let saved = await model.write(.edit(ref: "w_assign0001", edit: edit), undo: nil)
        XCTAssertTrue(saved)
        XCTAssertEqual(source.performed, [.edit(ref: "w_assign0001",
                                                edit: WorkItemEdit(assignee: .set(PickerFixture.badge.sessionId)))])
        let params = try LiveWorkSource.editParams(ref: "w_assign0001", edit: edit, project: "App")
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any])
        XCTAssertEqual(sent["assignee"] as? String, PickerFixture.badge.sessionId)
        XCTAssertEqual(WorkAssigneeBlock.assignee(nil), .clear, "Nobody clears the assignee")
    }

    /// A half-typed edit waits in the drafts while another item shows, comes back open with a line that says from
    /// when, and Esc throws it away.
    func testAnInlineDraftComesBackAfterAnotherItemWasShownAndEscThrowsItAway() async throws {
        let model = WorkScreenModel(source: PickerFixtureSource())
        let drafts = WorkItemInspectorDrafts()
        let context = WorkEditContext(model: model, drafts: drafts, sessions: [])
        let field = "work.detail.wait.note"
        drafts.setInline("The API lands after the review", "w_draft0001", field, saved: "The API lands")
        let shown = ShownItem()
        let window = QuietWindow(AnyView(InlineDraftHost(shown: shown, context: context)), size: NSSize(width: 380, height: 200))
        defer { window.close() }
        window.claimKey()
        await window.settle(0.4)
        XCTAssertEqual(window.editingText?.string, "The API lands after the review", "the kept edit opens the field")
        window.type(" today")
        await window.settle(0.1)
        XCTAssertEqual(drafts.inline("w_draft0001", field), "The API lands after the review today", "each key is kept")

        shown.ref = "w_draft0002"
        await window.settle(0.3)
        XCTAssertNil(window.editingText, "another item's field is at rest")
        XCTAssertNil(drafts.inline("w_draft0002", field))
        shown.ref = "w_draft0001"
        await window.settle(0.4)
        XCTAssertEqual(window.editingText?.string, "The API lands after the review today", "the edit comes back")
        let content = try XCTUnwrap(window.window.contentView)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(HostedShot.bitmap(content)?.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(drawn.contains("Not saved yet"), "a line says the edit waits: \(drawn)")

        window.press(.escape)
        await window.settle(0.2)
        XCTAssertNil(drafts.inline("w_draft0001", field), "Esc throws the kept edit away")
        XCTAssertNil(window.editingText, "Esc closes the field")
    }

    /// While a save runs the item still holds the old text, so typing that text back is an edit: it stays after
    /// the save and after the field closes.
    func testTheOldTextTypedBackWhileASaveRunsStaysADraft() async throws {
        let model = WorkScreenModel(source: PickerFixtureSource())
        let drafts = WorkItemInspectorDrafts()
        let context = WorkEditContext(model: model, drafts: drafts, sessions: [])
        let field = "work.detail.wait.note"
        drafts.setInline("The API lands later", "w_draft0001", field, saved: "The API lands")
        var finish: CheckedContinuation<Bool, Never>?
        let editor = WorkInlineText(value: "The API lands", empty: "Add what exactly it waits for",
                                    label: "What exactly it waits for", identifier: field, ref: "w_draft0001") { _ in
            await withCheckedContinuation { finish = $0 }
        }
        let window = QuietWindow(AnyView(editor.padding(12).frame(width: 380, alignment: .topLeading)
            .environment(\.workEditContext, context).environment(\.colorScheme, .dark)),
            size: NSSize(width: 380, height: 200))
        defer { window.close() }
        window.claimKey()
        await window.settle(0.4)
        window.press(.returnKey)
        await window.settle(0.2)
        XCTAssertNotNil(finish, "Return starts the save")
        window.editingText?.selectAll(nil)
        window.type("The API lands")
        await window.settle(0.2)
        finish?.resume(returning: true)
        await window.settle(0.2)
        XCTAssertEqual(drafts.inline("w_draft0001", field), "The API lands", "the typed-back text waits")
    }

    /// The create sheet keeps typed words at once, so Esc closes it and the next opening shows them with its line;
    /// Cancel throws them away.
    func testACreateDraftSurvivesACloseAndDiesOnCancel() async throws {
        let model = WorkScreenModel(source: PickerFixtureSource())
        let drafts = WorkItemInspectorDrafts()
        var closed = 0
        let size = NSSize(width: 480, height: 720)
        let first = QuietWindow(AnyView(WorkCreateSheet(model: model, item: WorkNewItem(project: "App"), drafts: drafts) {
            closed += 1
        }.environment(\.colorScheme, .dark)), size: size)
        first.claimKey()
        await first.settle(0.5)
        XCTAssertNotNil(first.editingText, "the title takes the keys when the sheet opens")
        first.type("Fix the login")
        await first.settle(0.2)
        XCTAssertEqual(drafts.createDraft?.item.title, "Fix the login", "typed words are kept at once")
        first.press(.escape)
        await first.settle(0.2)
        XCTAssertEqual(closed, 1, "Esc closes the sheet")
        XCTAssertEqual(drafts.createDraft?.item.title, "Fix the login", "Esc keeps the typed words")
        first.close()
        XCTAssertEqual(WorkCreateSheet.opening(WorkNewItem(project: "App"), kept: drafts.createDraft).item.title,
                       "Fix the login", "the next opening starts from the kept words")
        let kept = WorkCreateDraft(item: WorkNewItem(title: "Fix the login", project: "App", parent: "w_kept0001"),
                                   parentTitle: "Kept parent")
        let elsewhere = WorkCreateSheet.opening(WorkNewItem(project: "Other"), kept: kept)
        XCTAssertEqual(elsewhere.item.title, "Fix the login", "another project keeps the typed words")
        XCTAssertEqual(elsewhere.item.project, "Other", "the sheet's own project wins over the kept one")
        XCTAssertNil(elsewhere.item.parent, "a kept parent never crosses into another project")
        XCTAssertNil(elsewhere.parentTitle)
        let same = WorkCreateSheet.opening(WorkNewItem(project: "App"), kept: kept)
        XCTAssertEqual(same.item.parent, "w_kept0001", "the same project with no parent keeps the kept parent")
        XCTAssertEqual(same.parentTitle, "Kept parent")
        let under = WorkCreateSheet.opening(WorkNewItem(project: "App", parent: "w_page0001"), kept: kept)
        XCTAssertEqual(under.item.parent, "w_page0001", "a sheet opened under a parent keeps that parent")
        XCTAssertNil(under.parentTitle)

        FrameProbe.reset()
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false; FrameProbe.reset() }
        let again = QuietWindow(AnyView(WorkCreateSheet(model: model, item: WorkNewItem(project: "App"), drafts: drafts) {
            closed += 1
        }.environment(\.colorScheme, .dark)), size: size)
        defer { again.close() }
        again.claimKey()
        await again.settle(0.5)
        XCTAssertEqual(again.editingText?.string, "Fix the login", "the title field holds the kept words")
        let content = try XCTUnwrap(again.window.contentView)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: try XCTUnwrap(HostedShot.bitmap(content)?.cgImage), with: request)
        let drawn = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
        XCTAssertTrue(drawn.contains("Not created yet"), "a line says the words were kept: \(drawn)")
        let cancel = try XCTUnwrap(FrameProbe.frames["work.create.cancel"], "the Cancel button")
        await again.click(at: NSPoint(x: cancel.midX, y: size.height - cancel.midY))
        await again.settle(0.2)
        XCTAssertEqual(closed, 2, "Cancel closes the sheet")
        XCTAssertNil(drafts.createDraft, "Cancel throws the typed words away")
    }
}
