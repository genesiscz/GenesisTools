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
                         "approved by alice", "Only tells the inbox", "armed by the review wait", "Failed 2 times",
                         "Add a trigger", "Close check", "The icon matches the design", "echo checked", "Stop waiting"] {
            XCTAssertTrue(drawn.contains(expected), "missing \(expected) in:\n\(drawn)")
        }
    }
}
