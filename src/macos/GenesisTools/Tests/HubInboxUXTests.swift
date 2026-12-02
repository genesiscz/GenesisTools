import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsHost
@testable import GenesisToolsHub

/// The writes a test's `captureWrite` saw, from the queue the model writes on.
private final class WriteLog: @unchecked Sendable {
    private let lock = NSLock()
    private var writes: [[String]] = []

    func append(_ args: [String]) {
        lock.lock()
        defer { lock.unlock() }
        writes.append(args)
    }

    var all: [[String]] {
        lock.lock()
        defer { lock.unlock() }
        return writes
    }
}

/// The hub's decision surfaces as the user reads them (UX audit 2026-10-27): the Decisions pane's words, and the Inbox
/// card's words, keys and states.
final class HubInboxUXTests: XCTestCase {
    @MainActor
    func testSessionTodoDecodesAsATaskWithItsOwnActions() throws {
        let json = #"""
            {"kind":"todo","id":"t_1_fixture","at":"2026-01-01T00:00:00Z","status":"waiting",
             "task":{"id":"t_1_fixture","number":1,"title":"Check draft","summary":"Check draft",
                     "truncated":false,"revision":1,"state":"open","updatedTs":"2026-01-01T00:00:00Z",
                     "blocking":false,"owner":"human","sessionId":"fixture","provider":"codex",
                     "sourceContext":{"sessionId":"fixture"}}}
            """#
        let item = try JSONDecoder().decode(InboxItem.self, from: Data(json.utf8))
        let task = try XCTUnwrap(item.task)
        XCTAssertFalse(item.isDecision)
        XCTAssertEqual(task.addressee, "For you")
        XCTAssertEqual(task.actions, [.acknowledge, .complete, .dismiss, .send])
    }

    @MainActor
    func testFormDraftsSurviveCardRecreationWithoutCrossingForms() {
        let inbox = HubInboxModel()
        let first = inbox.formDraft(for: "form-a")
        first.picked["question"] = ["a"]
        first.texts["question"] = "A draft answer"
        first.fileTagsText["question"] = "@src/example.swift"
        let other = inbox.formDraft(for: "form-b")
        XCTAssertTrue(other.picked.isEmpty)
        XCTAssertTrue(other.texts.isEmpty)
        XCTAssertTrue(other.fileTagsText.isEmpty)
        other.texts["question"] = "Another answer"
        let reopened = inbox.formDraft(for: "form-a")
        XCTAssertTrue(first === reopened)
        XCTAssertEqual(reopened.picked["question"], ["a"])
        XCTAssertEqual(reopened.texts["question"], "A draft answer")
        XCTAssertEqual(reopened.fileTagsText["question"], "@src/example.swift")
        XCTAssertEqual(other.texts["question"], "Another answer")
    }

    @MainActor
    func testHidingAFormDuringAnImageImportKeepsItsDraftAndBlocksEarlySubmission() async throws {
        let inbox = HubInboxModel()
        let form = try Self.decision("""
        {"kind":"form","title":"Pick a sample","questions":[{"itemId":"sample","prompt":"Which sample?",
         "multiple":false,"freeText":true,"required":true,"fileTags":false,"imagePaste":true,"choices":[]}]}
        """)
        let sent = expectation(description: "The staged form reaches its sender")
        sent.assertForOverFulfill = true
        let reloaded = expectation(description: "The confirmed answer releases its draft before reload")
        let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let bytes = Data([1, 2, 3])
        inbox.captureWrite = { args in
            XCTAssertTrue(args.contains("sample=\(file.path)"))
            XCTAssertTrue(args.contains { $0.contains("The small basket") })
            XCTAssertEqual(try Data(contentsOf: file), bytes)
            sent.fulfill()
            return ProcessCapture(status: 0, stdout: Data(#"{"channel":"form","delivered":true}"#.utf8), stderr: Data())
        }
        inbox.reloadAfterWrite = { reloaded.fulfill() }
        let session = Self.session("orchard", items: [form])
        inbox.received(InboxEnvelope(sessions: [session], elapsedMs: nil, pendingFormIDs: [form.id]))
        let draft = inbox.formDraft(for: form.id)
        draft.texts["sample"] = "The small basket"
        XCTAssertTrue(draft.reserveImage(for: "sample"))
        XCTAssertTrue(draft.importingImages)
        inbox.answerForm(form, choices: [:], texts: draft.texts)
        XCTAssertFalse(inbox.sending.contains(form.id), "The image has not finished staging.")
        inbox.received(InboxEnvelope(sessions: [], elapsedMs: nil, pendingFormIDs: [form.id]))
        try bytes.write(to: file)
        let image = QaAttachedImage(path: file.path, thumbnail: NSImage(size: .init(width: 2, height: 2)))
        defer { try? FileManager.default.removeItem(at: file) }
        draft.finishImage(.staged(image), for: "sample")
        inbox.received(InboxEnvelope(sessions: [session], elapsedMs: nil, pendingFormIDs: [form.id]))
        let restored = inbox.formDraft(for: form.id)
        XCTAssertFalse(restored.importingImages)
        XCTAssertEqual(restored.texts["sample"], "The small basket")
        let path = try XCTUnwrap(restored.images["sample"]?.first?.path)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: path)), bytes)
        inbox.answerForm(form, choices: [:], texts: restored.texts, imagePaths: ["sample": [path]])
        await fulfillment(of: [sent, reloaded], timeout: 3)
        XCTAssertFalse(FileManager.default.fileExists(atPath: path))
        XCTAssertTrue(inbox.formDraft(for: form.id).texts.isEmpty)
    }

    @MainActor
    func testConfirmedClosureAndExplicitDiscardCleanUpStagedAndInFlightImages() throws {
        for explicitly in [false, true] {
            let inbox = HubInboxModel()
            let draft = inbox.formDraft(for: "ask_fixture")
            draft.texts["sample"] = "A draft"
            let staged = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            let late = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
            defer {
                try? FileManager.default.removeItem(at: staged)
                try? FileManager.default.removeItem(at: late)
            }
            try Data([1]).write(to: staged)
            try Data([2]).write(to: late)
            let thumbnail = NSImage(size: .init(width: 2, height: 2))
            XCTAssertTrue(draft.reserveImage(for: "sample"))
            draft.finishImage(.staged(QaAttachedImage(path: staged.path, thumbnail: thumbnail)), for: "sample")
            XCTAssertTrue(draft.reserveImage(for: "sample"))
            inbox.received(InboxEnvelope(sessions: [], elapsedMs: nil))
            XCTAssertTrue(inbox.formDraft(for: "ask_fixture") === draft, "An older CLI cannot confirm closure.")
            if explicitly { inbox.discardFormDraft("ask_fixture") }
            else { inbox.received(InboxEnvelope(sessions: [], elapsedMs: nil, pendingFormIDs: [])) }
            draft.finishImage(.staged(QaAttachedImage(path: late.path, thumbnail: thumbnail)), for: "sample")
            XCTAssertFalse(FileManager.default.fileExists(atPath: staged.path))
            XCTAssertFalse(FileManager.default.fileExists(atPath: late.path))
            XCTAssertTrue(inbox.formDraft(for: "ask_fixture").texts.isEmpty)
            XCTAssertFalse(draft.reserveImage(for: "sample"))
        }
    }

    @MainActor
    func testHeldDismissalRejectsAnOptionOrSendUntilUndo() throws {
        let item = try Self.setDecision(draftOption: "a")
        let session = Self.session("orchard", items: [item])
        let inbox = HubInboxModel()
        inbox.dismiss(item, in: session)
        defer { inbox.undoDismiss(item) }
        inbox.choose(item, in: session, letter: "b", note: nil, shift: false, command: false)
        inbox.sendStaged([item.id], in: session)
        XCTAssertTrue(inbox.staging.held.contains(item.id))
        XCTAssertTrue(inbox.staging.writing.isEmpty)
        XCTAssertTrue(inbox.sendingSessions.isEmpty)
        XCTAssertEqual(inbox.letters(item), "a")
        inbox.undoDismiss(item)
        XCTAssertEqual(inbox.sendableIDs(session), [item.id])
    }

    @MainActor
    func testAFormOffersEveryChoiceAtNarrowWidth() throws {
        let form = try Self.decision("""
        {"kind":"form","title":"Pick a sample","questions":[{"itemId":"sample","prompt":"Which sample?",
         "multiple":false,"freeText":false,"required":true,"fileTags":false,"imagePaste":true,
         "choices":[{"id":"a","label":"First basket of apples"},{"id":"b","label":"Second basket of pears"},
                    {"id":"c","label":"Third basket of berries"}]}]}
        """)
        let inbox = HubInboxModel()
        let card = InboxFormCard(inbox: inbox, item: form)
            .frame(width: 300).padding(8).background(Color.black).environment(\.colorScheme, .dark)
        let text = try Self.drawnText(Self.render(view: AnyView(card), name: "narrow-form", folderKey: "HUB_INBOX_SHOTS"))
        for phrase in ["First basket of apples", "Second basket of pears", "Third basket of berries", "Send answer"] {
            XCTAssertTrue(text.contains(phrase), text)
        }
    }

    /// P4: the Decisions pane's caption follows the Decision click setting, and its empty text says what is empty.
    func testTheDecisionsPaneSaysWhatAClickDoesAndWhatIsEmpty() {
        XCTAssertEqual(DecisionsView.caption(stages: true).text, "A click stages an option · Send delivers")
        XCTAssertEqual(DecisionsView.caption(stages: false).text, "A click sends the option at once",
                       "it said \"stages\" while clicks sent")
        XCTAssertEqual(DecisionsView.emptyText(filter: "answered", hasAny: true), "No answered decisions in this session.",
                       "it said \"Nothing here.\"")
        XCTAssertEqual(DecisionsView.emptyText(filter: "open", hasAny: true), "No open decisions in this session.")
        XCTAssertEqual(DecisionsView.emptyText(filter: "all", hasAny: false), "No decisions recorded for this session.")
    }

    /// h_bgj1m68y t7: a dialog item's pick presses its key in the live dialog; every other decision goes the log's way.
    func testAnInboxItemsSourcePicksItsAnswerRoute() {
        XCTAssertEqual(InboxAnswerRoute(source: "dialog"), .dialog)
        XCTAssertEqual(InboxAnswerRoute(source: nil, kind: "dialog"), .dialog)
        XCTAssertEqual(InboxAnswerRoute(source: "store", kind: "decision"), .ledger)
        XCTAssertEqual(InboxAnswerRoute(source: "transcript"), .ledger)
        XCTAssertEqual(InboxAnswerRoute(source: "store"), .ledger)
        XCTAssertEqual(InboxAnswerRoute(source: nil), .ledger)
    }

    func testDialogPromptIsSearchableAlongsideItsTitle() throws {
        let item = try Self.decision(#"{"kind":"dialog","source":"dialog","title":"Question","prompt":"Which path?"}"#)
        XCTAssertTrue(item.findFields.contains { $0.key == "prompt" && $0.text == "Which path?" })
    }

    /// F19: Cancel on a slow send stops its `tools` child at once instead of letting it run out its two minutes.
    func testACancelledCaptureTerminatesItsChildAtOnce() async throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sleep")
        process.arguments = ["30"]
        let started = Date()
        let task = Task {
            try await ToolsBridge.runCancellable { handle in
                try process.runCapturing(timeout: 60, afterStart: { handle.adopt(process) })
            }
        }
        try await Task.sleep(for: .milliseconds(300))
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("a cancelled capture returned instead of throwing")
        } catch is CancellationError {}
        XCTAssertFalse(process.isRunning, "the child still runs after its task was cancelled")
        XCTAssertLessThan(Date().timeIntervalSince(started), 5, "the cancel waited for the child's own end")
    }

    /// F19: a cancelled send reads as cancelled, never as sent, waiting or failed, and keeps the answers staged.
    func testACancelledSendSaysTheAnswersStayStaged() {
        let delivery = InboxDelivery.cancelled
        XCTAssertTrue(delivery.isCancelled)
        XCTAssertFalse(delivery.isQueued, "a cancel is not \"Waiting to send\"")
        XCTAssertFalse(delivery.isError)
        XCTAssertEqual(delivery.summary, "Send cancelled. Nothing more was sent, and the answers stay staged.")
    }

    /// F19: a Cancel that comes after a send started writing waits for the child's own end and returns what it
    /// printed, so the hub reads what the send did instead of "cancelled" while it lands.
    func testAStoppedCaptureReturnsWhatTheChildFinished() async throws {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        // On TERM the child finishes its work and answers, as a widget send past its cancel point does.
        process.arguments = ["-c", "trap 'kill $!; echo finished; exit 0' TERM; sleep 30 & wait"]
        let started = Date()
        let task = Task {
            try await ToolsBridge.runStoppable { handle in
                try process.runCapturing(timeout: 60, afterStart: { handle.adopt(process) })
            }
        }
        try await Task.sleep(for: .milliseconds(300))
        task.cancel()
        let run = try await task.value
        XCTAssertTrue(run.stopped)
        XCTAssertEqual(run.value.status, 0)
        XCTAssertEqual(String(decoding: run.value.stdout, as: UTF8.self).trimmed, "finished")
        XCTAssertLessThan(Date().timeIntervalSince(started), 5, "the stop did not reach the child")
    }

    /// F19: a send the Cancel came too late for reads as delivered, never as cancelled, so nobody sends it twice; one
    /// the Cancel stopped before it wrote reads as cancelled; a failure without a Cancel stays a failure.
    func testASendTheCancelCameTooLateForReadsAsDelivered() {
        let answer = #"{"sent":2,"queued":0,"failed":0,"sessions":[{"session":"s1","numbers":[4,5],"result":{"delivered":true}}]}"#
        let delivered = ProcessCapture(status: 0, stdout: Data(answer.utf8), stderr: Data())
        let late = HubInboxModel.widgetDelivery(delivered, stopped: true, ids: ["d_4_s1", "d_5_s1"], titles: [:], resend: false)
        XCTAssertFalse(late.isCancelled || late.isQueued || late.isError)
        XCTAssertEqual(late.summary, "Too late to cancel: the send had started. 2 decisions delivered.")
        XCTAssertEqual(late.resendIDs, [], "a delivered send offers no Send again")
        let plain = HubInboxModel.widgetDelivery(delivered, stopped: false, ids: ["d_4_s1", "d_5_s1"], titles: [:], resend: false)
        XCTAssertEqual(plain.summary, "2 decisions delivered.")

        let aborted = ProcessCapture(status: 1, stdout: Data(), stderr: Data("The operation was aborted.".utf8))
        XCTAssertTrue(HubInboxModel.widgetDelivery(aborted, stopped: true, ids: ["d_4_s1"], titles: [:], resend: false).isCancelled)
        let failed = HubInboxModel.widgetDelivery(aborted, stopped: false, ids: ["d_4_s1"], titles: [:], resend: false)
        XCTAssertTrue(failed.isError)
        XCTAssertFalse(failed.isCancelled)
    }

    /// F1: an option whose label already starts with its letter shows the letter once, in the badge only.
    func testAnOptionShowsItsLetterOnce() throws {
        let item = try Self.decision(#"{"choices":[{"id":"a","label":"a) Keep the cache"},{"id":"b","label":"Drop it"}]}"#)
        XCTAssertEqual(item.choices?.map(\.shownLabel), ["Keep the cache", "Drop it"])
        XCTAssertTrue(item.findFields.contains { $0.key == "choice:a" && $0.text == "Keep the cache" })
        XCTAssertFalse(item.searchText.contains("a) a)"), item.searchText)
    }

    /// Decision 31: the agent's reasoning left Context for the pick line (`proposal`), and the session filter still finds
    /// a session by words that are only in that reasoning.
    func testTheSessionFilterFindsWordsOnlyInTheAgentsReasoning() throws {
        let reasoning = "One day is enough to notice anything missing."
        let item = try Self.decision(
            #"{"prompt":"When to empty the folder?","proposal":"\#(reasoning)","reasoning":"\#(reasoning)","choices":[{"id":"a","label":"Empty it now"},{"id":"b","label":"Keep it"}]}"#)
        XCTAssertNil(item.context)
        XCTAssertTrue(item.searchText.contains(reasoning), item.searchText)
        let sessions = [Self.session("s1", items: [item]), Self.session("s2", items: [])]
        XCTAssertEqual(InboxSort.recent.apply(sessions, filter: "Enough To Notice").map(\.id), ["s1"])
    }

    func testDialogFindFieldsMatchTheTitlePromptAndChoice() throws {
        let item = try Self.decision(#"{"kind":"dialog","title":"Question","prompt":"Which branch?","choices":[{"id":"a","label":"a) Main"}]}"#)
        XCTAssertTrue(item.findFields.contains { $0.key == "title" && $0.text == "Question" })
        XCTAssertTrue(item.findFields.contains { $0.key == "prompt" && $0.text == "Which branch?" })
        XCTAssertTrue(item.findFields.contains { $0.key == "choice:a" && $0.text == "Main" })
    }

    /// P12: Return in an empty note says what to do, as a hint; a note or a staged letter is enough to act.
    func testReturnInAnEmptyNoteSaysWhatItNeeds() {
        XCTAssertEqual(HubInboxModel.emptyNoteHint(note: " ", stored: nil, letters: "", stages: true), "Write a note first.")
        XCTAssertNil(HubInboxModel.emptyNoteHint(note: "", stored: "old note", letters: "", stages: true),
                     "Return in an emptied note clears the staged one")
        XCTAssertEqual(HubInboxModel.emptyNoteHint(note: "", stored: nil, letters: "", stages: false),
                       "Write your answer or pick an option first.")
        XCTAssertNil(HubInboxModel.emptyNoteHint(note: "", stored: nil, letters: "b", stages: false), "a staged letter sends")
        XCTAssertNil(HubInboxModel.emptyNoteHint(note: "keep it", stored: nil, letters: "", stages: true))
    }

    /// F18: a link to a decision names its session and number, so the notice can offer the way to it.
    func testARevealedDecisionIdNamesItsSessionAndNumber() {
        XCTAssertEqual(HubInboxModel.revealTarget("d_26_0a1b-c2_d"), .init(sessionId: "0a1b-c2_d", number: 26))
        XCTAssertNil(HubInboxModel.revealTarget("ask_17"))
        XCTAssertNil(HubInboxModel.revealTarget("d_x_s1"))
    }

    /// F7: a closed card shows the answer's own words only when they say more than the picked option.
    func testAClosedCardShowsTheAnswerOnlyWhenItAddsSomething() throws {
        let choices = #"[{"id":"a","label":"a) Keep the cache"},{"id":"b","label":"Drop it"}]"#
        let echo = try Self.decision(#"{"status":"sent","option":"a","answer":"a) Keep the cache","choices":\#(choices)}"#)
        XCTAssertNil(echo.answerBeyondPick)
        let letter = try Self.decision(#"{"status":"sent","option":"b","answer":"b","choices":\#(choices)}"#)
        XCTAssertNil(letter.answerBeyondPick)
        let own = try Self.decision(#"{"status":"acknowledged","option":"b","answer":"Drop it, and log why","choices":\#(choices)}"#)
        XCTAssertEqual(own.answerBeyondPick, "Drop it, and log why")
        XCTAssertEqual(LiveWidgetView.statusPhrase("answered", kind: "decision"), "Waiting to send")
    }

    /// F2, P3: the header counts what is staged, and answers no session took yet read "waiting to send".
    func testTheHeaderCountsStagedAndWaitingToSend() {
        let session = InboxSession(sessionId: "s1", provider: "claude", title: "Cart", project: nil, cwd: nil, branch: nil,
                                   account: nil, lastAt: "2026-10-27T00:00:00.000Z", waiting: 3, drafted: 1, queued: 1,
                                   stale: nil, reply: nil, items: [])
        XCTAssertEqual(InboxMain.summary([session], staged: 2), "3 waiting in 1 session · 2 staged · 1 waiting to send")
        XCTAssertEqual(InboxMain.summary([]), "Nothing waiting")
    }

    /// P3: a send no receiver took names the widget's state and the next step, never the decisions hook.
    func testANotDeliveredSendSaysWaitingToSend() throws {
        let queued = try JSONDecoder().decode(InboxDelivery.self, from: Data(
            #"{"text":"DECISION 2: a)","channel":"queued","delivered":false,"detail":"no cmux pane runs this session"}"#.utf8))
        XCTAssertEqual(queued.summary, "Waiting to send: no cmux pane runs this session. Send again once the session runs.")
        let codex = try JSONDecoder().decode(InboxDelivery.self, from: Data(
            #"{"channel":"codex","delivered":true,"target":"Codex worker w1"}"#.utf8))
        XCTAssertEqual(codex.summary, "Sent to Codex worker w1")
    }

    /// F8: the number row picks options by key code too, as on a Czech keyboard where it types letters.
    func testTheNumberRowKeyCodesAreOneToNine() {
        XCTAssertEqual(InboxMain.numberRow.count, 9)
        XCTAssertEqual(Set(InboxMain.numberRow.values), Set(1...9))
        XCTAssertEqual(InboxMain.numberRow[18], 1)
        XCTAssertEqual(InboxMain.numberRow[25], 9)
    }

    /// A dialog takes the number keys like a decision, but its pick goes to the dialog-answer route (`choose` sends it
    /// to `answerDialog`), never to the decision log's staging; a legacy dialog row (kind decision) counts as a dialog.
    /// Two reveal lookups that finish in reverse order: the older one's sentence must not land on the newer notice.
    @MainActor
    func testALateRevealExplanationNeverRewritesANewerNotice() {
        let inbox = HubInboxModel()
        let first = HubInboxModel.RevealTarget(sessionId: "s1", number: 26)
        let second = HubInboxModel.RevealTarget(sessionId: "s2", number: 4)
        inbox.revealMissing = .init(text: "Decision 4 is not waiting any more.", target: second)

        inbox.explain(first, "Decision 26 is not waiting: it was answered (b).")
        XCTAssertEqual(inbox.revealMissing, .init(text: "Decision 4 is not waiting any more.", target: second))

        inbox.explain(second, "Decision 4 is not waiting: its answer was sent.")
        XCTAssertEqual(inbox.revealMissing, .init(text: "Decision 4 is not waiting: its answer was sent.", target: second))
    }

    @MainActor
    func testDialogsTakeNumberKeysThroughTheDialogRoute() throws {
        let inbox = HubInboxModel()
        let dialog = try Self.decision(#"{"id":"dialog-1","kind":"dialog","source":"dialog"}"#)
        let legacy = try Self.decision(#"{"id":"dialog-2","kind":"decision","source":"dialog"}"#)
        let decision = try Self.decision(#"{"id":"d_1_s1"}"#)
        let session = Self.session("s1", items: [dialog, legacy, decision])
        inbox.selectedID = session.id
        XCTAssertTrue(dialog.isDialog)
        XCTAssertTrue(legacy.isDialog)
        XCTAssertFalse(legacy.isDecision)
        XCTAssertEqual(inbox.keyCard(in: [session])?.item.id, dialog.id)
        XCTAssertEqual(inbox.keyCard(in: [session])?.item.answerRoute, .dialog)
        XCTAssertEqual(inbox.moveKeyCard(1, in: [session]), legacy.id)
        XCTAssertEqual(inbox.moveKeyCard(1, in: [session]), decision.id)
        XCTAssertNotEqual(decision.answerRoute, .dialog)
    }

    /// F8: Up and Down walk the open decisions across sessions and stop at the ends; the selected session's first open
    /// decision is the key card until one is picked.
    @MainActor
    func testTheKeyCardWalksOpenDecisionsAcrossSessions() throws {
        let inbox = HubInboxModel()
        let one = try Self.session("s1", items: [Self.decision(#"{"id":"d_1_s1"}"#), Self.decision(#"{"id":"d_2_s1","status":"sent"}"#)])
        let two = try Self.session("s2", items: [Self.decision(#"{"id":"d_3_s2"}"#), Self.decision(#"{"id":"d_4_s2"}"#)])
        let rows = [one, two]
        inbox.selectedID = "s2"
        XCTAssertEqual(inbox.keyCard(in: rows)?.item.id, "d_3_s2")
        XCTAssertEqual(inbox.moveKeyCard(-1, in: rows), "d_1_s1", "a closed decision is skipped")
        XCTAssertEqual(inbox.moveKeyCard(-1, in: rows), "d_1_s1", "Up stops at the first")
        XCTAssertEqual(inbox.moveKeyCard(1, in: rows), "d_3_s2")
        XCTAssertEqual(inbox.moveKeyCard(1, in: rows), "d_4_s2")
        XCTAssertEqual(inbox.moveKeyCard(1, in: rows), "d_4_s2", "Down stops at the last")
    }

    /// F1, F2, F7 as drawn: a staged option reads Staged with its letter once, the card says Staged, and a closed card
    /// says what became of it in the widget's words.
    @MainActor
    func testTheCardDrawsStagedAndClosedStatesInWords() throws {
        let choices = #"[{"id":"a","label":"a) Keep the cache"},{"id":"b","label":"b) Drop it"}]"#
        let staged = try Self.decision(#"{"number":4,"title":"Cache policy","draftOption":"a","choices":\#(choices)}"#)
        let open = try Self.read(card: staged)
        XCTAssertTrue(open.contains("Decision 4"), open)
        XCTAssertTrue(open.contains("Keep the cache"), open)
        XCTAssertTrue(open.contains("Staged"), open)
        XCTAssertTrue(open.contains("Send now"), open)
        XCTAssertFalse(open.contains("a) a)"), "the letter shows once: \(open)")
        let sent = try Self.decision(#"{"number":5,"title":"Port","status":"sent","option":"b","answer":"b) Drop it","choices":\#(choices)}"#)
        let closed = try Self.read(card: sent)
        XCTAssertTrue(closed.contains("Sent"), closed)
        XCTAssertFalse(closed.contains("Already"), closed)
        XCTAssertFalse(closed.contains("Send now"), closed)
    }

    /// F1: an open card at rest draws its empty note as the placeholder text, not as a text field (a platform responder
    /// per card; an off-screen render shows no AppKit field, so the old card read no placeholder at all).
    @MainActor
    func testAnOpenCardAtRestDrawsItsNotePlaceholderWithoutAField() throws {
        let item = try Self.decision(#"{"number":6,"title":"Cache","choices":[{"id":"a","label":"Keep the cache"}]}"#)
        let text = try Self.read(card: item)
        XCTAssertTrue(text.contains("Write my own answer"), text)
    }

    @MainActor
    func testNoteSurvivesRejectedWriteAndCardRecreation() async throws {
        let (inbox, item, session) = try await stagedNote(
            "unsaved note", result: ProcessCapture(status: 1, stdout: Data(#"{"error":"DECISION 4 changed"}"#.utf8), stderr: Data()))
        XCTAssertNotNil(inbox.writeErrors[item.id])
        XCTAssertEqual(inbox.noteForCard(item), "unsaved note", "a recreated card uses the unsaved note")
        XCTAssertEqual(inbox.noteTexts[item.id], "unsaved note", "the note remains dirty for retry")
        XCTAssertEqual(inbox.cardState(for: item, in: session, hubSession: nil).noteAcknowledgement, 0,
                       "a refused write cannot acknowledge the note")
    }

    @MainActor
    func testOlderSuccessfulNoteWriteDoesNotClearANewerEdit() async throws {
        let inbox = HubInboxModel()
        let item = try Self.decision(#"{"id":"d_4_s1","draft":"old","revision":1}"#)
        let session = Self.session("s1", items: [item])
        let started = expectation(description: "write started")
        let settled = expectation(description: "write settled")
        let gate = DispatchSemaphore(value: 0)
        inbox.captureWrite = { _ in
            started.fulfill()
            _ = gate.wait(timeout: .now() + 2)
            return ProcessCapture(status: 0, stdout: Data(), stderr: Data())
        }
        inbox.reloadAfterWrite = { settled.fulfill() }
        inbox.noteTexts[item.id] = "first"
        inbox.stageNote(item, in: session, note: "first")
        await fulfillment(of: [started], timeout: 1)
        inbox.noteTexts[item.id] = "newer"
        gate.signal()
        await fulfillment(of: [settled], timeout: 2)
        XCTAssertEqual(inbox.noteForCard(item), "newer", "the old success cannot acknowledge a later edit")
        XCTAssertEqual(inbox.cardState(for: item, in: session, hubSession: nil).noteAcknowledgement, 0,
                       "a success for an older note cannot acknowledge a newer edit")
    }

    @MainActor
    func testSuccessfulMatchingNoteWriteClearsTheDirtyCopy() async throws {
        let (inbox, item, session) = try await stagedNote("saved", result: ProcessCapture(status: 0, stdout: Data(), stderr: Data()))
        XCTAssertNil(inbox.writeErrors[item.id])
        XCTAssertNil(inbox.noteTexts[item.id], "only a matching successful write acknowledges the note")
        XCTAssertEqual(inbox.cardState(for: item, in: session, hubSession: nil).noteAcknowledgement, 1)
    }

    @MainActor
    func testSavingTheSameStoredNoteAcknowledgesEachSuccessfulWrite() async throws {
        let inbox = HubInboxModel()
        let item = try Self.decision(#"{"id":"d_4_s1","draft":"same","revision":1}"#)
        let session = Self.session("s1", items: [item])
        inbox.captureWrite = { _ in ProcessCapture(status: 0, stdout: Data(), stderr: Data()) }
        for expected in 1...2 {
            let settled = expectation(description: "same note write \(expected) settled")
            inbox.reloadAfterWrite = { settled.fulfill() }
            inbox.stageNote(item, in: session, note: "same")
            await fulfillment(of: [settled], timeout: 2)
            XCTAssertNil(inbox.noteTexts[item.id])
            XCTAssertEqual(item.draft, "same", "the stored draft value did not change")
            XCTAssertEqual(inbox.cardState(for: item, in: session, hubSession: nil).noteAcknowledgement, expected,
                           "the mounted card must observe each success even without a draft change")
        }
    }

    /// The card's Context and Code sections, which the widget's decision card draws with the same views (GenesisKit
    /// DecisionDetailViews.swift): the fold with Show more, the cited path and its lines, the confidence chip and the
    /// Recommended badge. Rendered in a window that is never ordered front, after the code's highlight has landed.
    /// `HUB_INBOX_SHOTS=<folder>` writes the PNGs, the same before and after a change, so a pair can be compared.
    @MainActor
    func testTheCardDrawsItsContextAndCode() throws {
        let open = try Self.decision(Self.contextFixture(status: "waiting"))
        let text = try Self.drawnText(Self.render(card: open, name: "inbox-card-context-open"))
        for expected in ["Context", "Show more", "Code", "src/agents/lib/hooks/tool-rules.ts:9", "High confidence",
                         "Recommended", "RM_USER_VERB", "allow at 1 GB or more"] {
            XCTAssertTrue(text.contains(expected), "\(expected) in: \(text)")
        }
        let sent = try Self.decision(Self.contextFixture(status: "sent"))
        let closed = try Self.drawnText(Self.render(card: sent, name: "inbox-card-context-sent"))
        XCTAssertTrue(closed.contains("Sent 18:31") || closed.contains("Sent "), closed)
        XCTAssertTrue(closed.contains("Your answer"), closed)
    }

    /// The card's Context folds to five lines with Show more by default; a decision quoted inside it (hub UX council,
    /// 2026-11-09: Decision 12's context repeated Decision 11 with its own a) b) c)) is drawn as a blockquote whose
    /// title says Quoted, opened in full here through the Inbox setting.
    @MainActor
    func testTheContextFoldsToFiveLinesAndAQuotedDecisionReadsAsAQuote() throws {
        HubDefaults.isolate()
        defer { HubDefaults.store.removeObject(forKey: HubInboxCards.contextOpenKey) }
        // Both cards are drawn before any text is read, so both PNGs exist even when text recognition fails.
        let foldedRep = try Self.render(card: try Self.decision(Self.contextFixture(status: "waiting")), name: "extra-6-context-folded")
        let quoting = #"""
        {"number": 12, "title": "Comment on the issue with the new evidence?", "prompt": "Post a short comment?",
         "context": "I posted both questions to your widget inbox.\n\n❓ **DECISION 11**: How should T3 show the plan and email?\nClaude Code reports them only for a stored login.\n\n- **a)** A T3 change only you would use.\n- **b)** A GenesisTools change.\n- **c)** Leave it as Authenticated.\n\nPlease answer these, not the earlier ones.",
         "choices": [{"id": "a", "label": "Yes, post it."}, {"id": "b", "label": "No, the existing reports are enough."}]}
        """#
        HubDefaults.store.set(true, forKey: HubInboxCards.contextOpenKey)
        let quotedRep = try Self.render(card: try Self.decision(quoting), name: "extra-6-quoted-decision")
        let folded = try Self.drawnText(foldedRep)
        XCTAssertTrue(folded.contains("Show more"), folded)
        XCTAssertFalse(folded.contains("types the command in a terminal"), "folded: the last line is hidden: \(folded)")
        XCTAssertTrue(folded.contains("is stopped before the dialog opens"), "five lines: the second paragraph shows: \(folded)")
        XCTAssertTrue(folded.contains("Show all 11 lines"), "the excerpt folds to five lines with its own button: \(folded)")
        XCTAssertFalse(folded.contains("severity"), "line 15 of the excerpt is folded away: \(folded)")
        let quoted = try Self.drawnText(quotedRep)
        XCTAssertTrue(quoted.contains("Quoted"), quoted)
        XCTAssertTrue(quoted.contains("Please answer these"), "the prose after the quote is outside it: \(quoted)")
    }

    /// A fenced block inside the Context (a root cause with its code) shows five lines and its own Show all, apart from
    /// the Context's Show more (Martin, 2026-11-10, annotation 2394: "the code 5 lines but expandable").
    @MainActor
    func testACodeBlockInTheContextShowsFiveLinesWithItsOwnButton() throws {
        HubDefaults.isolate()
        defer { HubDefaults.store.removeObject(forKey: HubInboxCards.contextOpenKey) }
        HubDefaults.store.set(true, forKey: HubInboxCards.contextOpenKey)
        let code = (1...12).map { "const step\($0) = run(\($0));" }.joined(separator: "\n")
        let context = "The hook stops the command before the dialog opens.\n\n**Root cause**\n\n```ts\n\(code)\n```\n\nThe rest of the reasoning goes here."
        let rep = try Self.render(card: try Self.decision(Self.contextFixture(status: "waiting", context: context)), name: "extra-6-context-code")
        let text = try Self.drawnText(rep)
        XCTAssertTrue(text.contains("step5"), text)
        XCTAssertFalse(text.contains("step6"), "the block folds after five lines: \(text)")
        XCTAssertTrue(text.contains("Show all 12 lines"), text)
        XCTAssertTrue(text.contains("The rest of the reasoning"), "the prose after the block shows: \(text)")
    }

    /// Decision 31 of 2026-11-01 as the loader sends it now (`fromRecord`): the options carry the words the agent wrote
    /// only in the prompt, the prompt keeps the rest, and the reasoning is the agent's pick line. The card draws the
    /// question under its title, the words on the option rows and the reasoning behind the lightbulb, never as
    /// Context: the widget's card reads the same fields.
    @MainActor
    func testATitledDecisionDrawsItsQuestionAndTheReasoningAsThePickNotAsContext() throws {
        let item = try Self.decision(#"""
        {"number":31,"title":"When to empty the removal folder",
         "prompt":"The folder holds 81.8 GB. A move frees nothing.",
         "context":null,"proposal":"One day is enough to notice anything missing.",
         "reasoning":"One day is enough to notice anything missing.","recommended":"b","confidence":"medium",
         "choices":[{"id":"a","label":"empty it now"},{"id":"b","label":"keep it until tomorrow evening","recommended":true},
                    {"id":"c","label":"let macOS clear it"}]}
        """#)
        XCTAssertEqual(item.shownPrompt, "The folder holds 81.8 GB. A move frees nothing.")
        XCTAssertTrue(item.findFields.contains { $0.key == "prompt" })
        XCTAssertFalse(item.findFields.contains { $0.key == "context" })
        let text = try Self.drawnText(Self.render(card: item, name: "inbox-card-letter-options"))
        for expected in ["81.8 GB", "One day is enough", "empty it now", "keep it until tomorrow evening",
                         "let macOS clear it"] {
            XCTAssertTrue(text.contains(expected), "\(expected) in: \(text)")
        }
        XCTAssertFalse(text.contains("Context"), text)
        // An untitled decision's heading is its prompt: the card does not print it twice.
        let untitled = try Self.decision(#"{"prompt":"Keep the cache?","choices":[{"id":"a","label":"keep"}]}"#)
        XCTAssertNil(untitled.shownPrompt)
    }

    // MARK: - Decisions that take any set of their options (2026-11-07)

    /// DECISION 15 of 2026-11-07 as `tools question inbox --json` sends it: six options, recommended "abc", `multiple`.
    static func setDecision(draftOption: String? = nil, multiple: Bool? = true) throws -> InboxItem {
        let labels = ["prune the build folders", "trim the logs", "empty the trash", "drop the old worktrees",
                      "clear the model cache", "nothing yet"]
        var fields: [String: Any] = [
            "id": "d_15_s1", "number": 15, "title": "Which cleanup steps may run now?", "recommended": "abc",
            "revision": 1,
            "choices": labels.enumerated().map { index, label -> [String: Any] in
                ["id": WidgetOptionText.letter(index), "label": label, "recommended": index < 3]
            },
        ]
        if let multiple { fields["multiple"] = multiple }
        if let draftOption { fields["draftOption"] = draftOption }
        let data = try JSONSerialization.data(withJSONObject: fields)
        return try decision(String(decoding: data, as: UTF8.self))
    }

    /// `multiple` decodes; an older `tools` that leaves it out reads as one option, and a dialog never takes a set.
    func testADecisionThatTakesASetDecodesMultiple() throws {
        XCTAssertTrue(try Self.setDecision().takesSeveral)
        XCTAssertFalse(try Self.setDecision(multiple: nil).takesSeveral, "absent means one option")
        XCTAssertFalse(try Self.setDecision(multiple: false).takesSeveral)
        XCTAssertFalse(try Self.decision(#"{"id":"dialog-1","kind":"dialog","source":"dialog","multiple":true}"#).takesSeveral)
    }

    /// The model's click on a set, two letters in a row: both go into the staged pick ("ac"), and no send starts, whatever
    /// the widget's Decision click setting on this Mac says.
    @MainActor
    func testTheInboxModelTicksASetWithoutSending() async throws {
        let inbox = HubInboxModel()
        let item = try Self.setDecision()
        let session = Self.session("s1", items: [item])
        let writes = WriteLog()
        let settled = expectation(description: "writes settled")
        settled.assertForOverFulfill = false
        inbox.captureWrite = { args in
            writes.append(args)
            return ProcessCapture(status: 0, stdout: Data("{}".utf8), stderr: Data())
        }
        inbox.reloadAfterWrite = { settled.fulfill() }
        inbox.choose(item, in: session, letter: "a", note: nil, shift: false, command: false)
        inbox.choose(item, in: session, letter: "c", note: nil, shift: false, command: false)
        XCTAssertEqual(inbox.letters(item), "ac")
        await fulfillment(of: [settled], timeout: 3)
        XCTAssertTrue(inbox.sendingSessions.isEmpty, "a click on a set never sends")
        let options = writes.all.compactMap { args in args.firstIndex(of: "--option").map { args[$0 + 1] } }
        XCTAssertEqual(options.last, "ac", "\(writes.all)")
        XCTAssertTrue(writes.all.allSatisfy { $0.count > 2 && $0[2] == "draft" }, "\(writes.all)")
    }

    /// DECISION 51 b: each stored row of a load says when it last changed, so a pick made here gives way on the next
    /// load to an answer another client (the phone, the widget) wrote after the pick landed, instead of showing for
    /// the engine's 15 s. A row from before the pick, or one with no time (transcript only), keeps it.
    @MainActor
    func testAnotherClientsNewerAnswerReplacesAPendingPickOnTheNextLoad() async throws {
        let inbox = HubInboxModel()
        let item = try Self.decision(#"{"revision":1}"#)
        let session = Self.session("s1", items: [item])
        let settled = expectation(description: "the write landed")
        settled.assertForOverFulfill = false
        inbox.captureWrite = { _ in ProcessCapture(status: 0, stdout: Data("{}".utf8), stderr: Data()) }
        inbox.reloadAfterWrite = { settled.fulfill() }
        let landed = Date().timeIntervalSince1970 * 1000
        inbox.draft(item, in: session, option: "a", text: nil)
        await fulfillment(of: [settled], timeout: 3)
        XCTAssertEqual(inbox.letters(item), "a", "the pick shows until a load confirms it")

        let load = { (fields: String) throws -> [String: DecisionAnswering.Engine.Row] in
            HubInboxModel.stagingRows([Self.session("s1", items: [try Self.decision(fields)])])
        }
        inbox.staging.reconcile(try load(#"{"draftOption":"b"}"#))
        XCTAssertEqual(inbox.letters(item), "a", "a row with no time cannot say it came after the pick")
        inbox.staging.reconcile(try load(#"{"draftOption":"b","updatedAt":\#(landed - 60_000)}"#))
        XCTAssertEqual(inbox.letters(item), "a", "a row written before the pick landed keeps it")
        let phone = try Self.decision(#"{"draftOption":"b","updatedAt":\#(Date().timeIntervalSince1970 * 1000 + 1_000)}"#)
        XCTAssertNotNil(phone.updatedAt, "the load's updatedAt decodes")
        inbox.staging.reconcile(HubInboxModel.stagingRows([Self.session("s1", items: [phone])]))
        XCTAssertEqual(inbox.letters(phone), "b", "the other client's newer answer shows on the next load")
    }

    /// The set's card with a and c ticked: check boxes, a Send that names the set, and the recommended set one click away.
    @MainActor
    func testASetsCardSendsNamesTheTickedLetters() throws {
        let text = try Self.drawnText(Self.render(card: Self.setDecision(draftOption: "ac"), name: "inbox-card-set"))
            .replacingOccurrences(of: "\n", with: " ")
        XCTAssertTrue(text.contains("Send a + c"), text)
        XCTAssertTrue(text.contains("Pick the recommended a + b + c"), text)
        XCTAssertFalse(text.contains("Send now"), text)
        // Ticked exactly as recommended: the one-click pick has nothing left to do.
        let recommended = try Self.drawnText(Self.render(card: Self.setDecision(draftOption: "abc"), name: "inbox-card-set-abc"))
        XCTAssertTrue(recommended.contains("Send a + b + c"), recommended)
        XCTAssertFalse(recommended.contains("Pick the recommended"), recommended)
    }

    // MARK: - Fixtures

    /// The decision of the 2026-11-01 screenshot with invented paths and answer: a long context, one cited file with
    /// its lines, a proposal, three options with a recommended one. `status` "sent" adds the pick, an answer of its own
    /// and a delivery.
    static func contextFixture(status: String, context override: String? = nil) -> String {
        let excerpt = [
            #"import { commandTokenIndex, commandWord, splitPipeline, tokenize } from "@genesiscz/utils/shell/scan";"#,
            "",
            "/** The `tools rm` verbs that let a request through, trust a folder, or change settings: a person's to run. */",
            #"const RM_USER_VERB ="#,
            #"    /(?:^|[\s;&|(])(?:\S*\/)?tools\s+rm\s+(?:approve|roots\s+add|config\s+set|profile\s+(?:set|remove))\b|[\\/]rm[\\/]index\.ts\s+(?:approve|roots\s+add|config\s+set|profile\s+(?:set|remove))\b/;"#,
            "",
            "export const rmUserVerbs: ShellRule = {",
            #"    id: "rm-user-verbs","#,
            #"    kind: "destructive","#,
            #"    severity: "block","#,
            "};",
        ].joined(separator: "\n")
        let context = "The block protects nothing that the dialog does not already protect, but AGENTS.md is your "
            + "shared policy, so I do not change it without your word. The `--help` false positive of the same rule is "
            + "fixed separately and does not depend on this.\n\n"
            + "Today an agent that runs `tools rm approve <id>` is stopped before the dialog opens, so a large delete "
            + "waits until you type the command yourself.\n\n"
            + "- The dialog asks for Touch ID, so an agent cannot approve its own request.\n"
            + "- A size floor keeps small scratch deletes quiet.\n"
            + "- The rule's message names the command you can run instead.\n"
            + "- A refused approval says which rule refused it and where its setting lives.\n"
            + "- Nothing changes for a person who types the command in a terminal."
        var fields: [String: Any] = [
            "number": 1, "status": status, "title": "May an agent start `tools rm approve <id>` to open the approval dialog?",
            "prompt": "May an agent start `tools rm approve <id>` to open the approval dialog?",
            "context": override ?? context, "confidence": "high", "recommended": "a",
            "proposal": "a): it matches both of your instructions. The dialog stays the only approval path.",
            "choices": [
                ["id": "a", "label": "allow at 1 GB or more", "recommended": true],
                ["id": "b", "label": "allow any size"],
                ["id": "c", "label": "keep the block, fix the message"],
            ],
            "refs": [[
                "path": "src/agents/lib/hooks/tool-rules.ts", "line": 9,
                "absolute": "/Users/alice/Projects/Fixture/src/agents/lib/hooks/tool-rules.ts",
                "excerpt": excerpt, "startLine": 6, "language": "typescript", "missing": false, "matches": 1,
            ]],
        ]
        if status == "sent" {
            fields["option"] = "a"
            fields["answer"] = "a) allow it at the size I set, and have the agent ask before anything under 10 MB."
            fields["delivery"] = ["route": "claude-peer", "target": "original Claude session", "at": "2026-11-01T17:31:00.000Z"]
        }
        let data = (try? JSONSerialization.data(withJSONObject: fields)) ?? Data()
        return String(decoding: data, as: UTF8.self)
    }

    /// The card at the Inbox's width, at rest under `.liveRow()` as the list draws it, hosted in a window that is never
    /// ordered front; written to `HUB_INBOX_SHOTS/<name>.png` when that is set.
    @MainActor
    static func render(card item: InboxItem, name: String) throws -> NSBitmapImageRep {
        _ = NSApplication.shared
        let view = InboxDecisionCard(model: HubModel(wantedSession: nil, tab: .transcript), inbox: HubInboxModel(),
                                     session: session("s1", items: [item]), item: item)
            .liveRow()
            .frame(width: 760)
            .padding(10)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        return try render(view: AnyView(view), name: name, folderKey: "HUB_INBOX_SHOTS")
    }

    /// Any view hosted in a window that is never ordered front, drawn after a second of run loop; written to
    /// `<folderKey>/<name>.png` when that variable is set.
    @MainActor
    static func render(view: AnyView, name: String, folderKey: String) throws -> NSBitmapImageRep {
        _ = NSApplication.shared
        let host = NSHostingView(rootView: view)
        let size = host.fittingSize
        let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: size.width, height: size.height),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.contentView = host
        window.order(.below, relativeTo: 0)
        defer { window.close() }
        // The code's highlight is built off the main thread and lands a moment later.
        RunLoop.main.run(until: Date().addingTimeInterval(1.0))
        host.layoutSubtreeIfNeeded()
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        if let folder = ProcessInfo.processInfo.environment[folderKey] {
            try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
            let url = URL(fileURLWithPath: folder).appendingPathComponent(name + ".png")
            try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: url)
            print("shot \(url.path)")
        }
        return rep
    }

    static func drawnText(_ rep: NSBitmapImageRep) throws -> String {
        let image = try XCTUnwrap(rep.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }

    /// Decision 4 of session s1 (stored draft "old") with `note` typed and staged, its write answering `result`;
    /// returns once the reload after the write ran.
    @MainActor
    /// The card's Send and Unstage go through its staging host: the stage comes from the card's values ("Sending…"
    /// while its session's send runs), and Unstage keeps the note in the field.
    func testTheCardsSendAndUnstageGoThroughItsStagingHost() async throws {
        let (inbox, item, session) = try await stagedNote("keep", result: ProcessCapture(status: 0, stdout: Data(), stderr: Data()))
        let state = inbox.cardState(for: item, in: session, hubSession: nil)
        var unstaged = false
        let host = HubInboxDecisionHost(inbox: inbox, session: session, item: item, state: state, note: { nil },
                                        field: { "keep" }, afterUnstage: { unstaged = true })
        XCTAssertTrue(host.stage.staged, "the stored note is staged")
        XCTAssertEqual(host.stage.phase, .staged(since: nil, unsent: nil))
        XCTAssertFalse(host.stage.busy)
        var sending = state
        sending.sessionSending = true
        let busy = HubInboxDecisionHost(inbox: inbox, session: session, item: item, state: sending, note: { nil })
        XCTAssertEqual(busy.stage.phase.sendTitle(nil, multiple: false), "Sending…")
        XCTAssertTrue(busy.stage.busy)
        let settled = expectation(description: "unstage write settled")
        inbox.reloadAfterWrite = { settled.fulfill() }
        host.unstage()
        XCTAssertEqual(inbox.noteTexts[item.id], "keep", "Unstage keeps the note in the field, unstaged")
        XCTAssertTrue(unstaged)
        await fulfillment(of: [settled], timeout: 2)
    }

    /// The card's Send goes through its staging host to the widget send of its own decision and session; a note changed
    /// since it was staged is written first.
    @MainActor
    func testTheCardsSendSendsItsOwnDecisionAndAChangedNoteFirst() async throws {
        for changed in [nil, "changed"] as [String?] {
            let (inbox, item, session) = try await stagedNote("keep", result: ProcessCapture(status: 0, stdout: Data(), stderr: Data()))
            // One ordered trace: a write is recorded when it returns, a send when it starts.
            let trace = WriteLog()
            inbox.captureWrite = { args in
                trace.append(["write"] + args)
                return ProcessCapture(status: 0, stdout: Data("{}".utf8), stderr: Data())
            }
            inbox.reloadAfterWrite = {}
            let sent = expectation(description: "the send ran")
            inbox.runSend = { request, ids, _, _ in
                guard case .object(let fields) = request, case .string(let action) = fields["action"],
                      case .object(let targets) = fields["targets"] else { return .cancelled }
                trace.append(["send", action] + ids + targets.keys.sorted())
                sent.fulfill()
                return .cancelled
            }
            let host = HubInboxDecisionHost(inbox: inbox, session: session, item: item,
                                            state: inbox.cardState(for: item, in: session, hubSession: nil),
                                            note: { changed })
            host.send()
            await fulfillment(of: [sent], timeout: 3)
            let send = ["send", "send-staged", item.id, "s1"]
            guard let changed else {
                XCTAssertEqual(trace.all, [send], "an unchanged note sends at once, with no write")
                continue
            }
            XCTAssertEqual(trace.all.count, 2, "one write, then the send: \(trace.all)")
            XCTAssertEqual(trace.all.first.map { Array($0.prefix(10)) },
                           ["write", "question", "inbox", "draft", "--session", "s1", "--decision", "4", "--text", changed],
                           "the changed note of this decision is written first")
            XCTAssertEqual(trace.all.last, send, "the send starts after the write returned")
        }
    }

    /// A changed note the decision log refuses is not sent: the send would carry the stored, older note.
    @MainActor
    func testTheCardsSendDoesNotSendWhenTheChangedNoteIsRefused() async throws {
        let (inbox, item, session) = try await stagedNote("keep", result: ProcessCapture(status: 0, stdout: Data(), stderr: Data()))
        let trace = WriteLog()
        inbox.captureWrite = { args in
            trace.append(["write"] + args)
            return ProcessCapture(status: 1, stdout: Data(#"{"error":"DECISION 4 changed"}"#.utf8), stderr: Data())
        }
        let settled = expectation(description: "the refused write settled")
        inbox.reloadAfterWrite = { settled.fulfill() }
        inbox.runSend = { _, ids, _, _ in
            trace.append(["send"] + ids)
            return .cancelled
        }
        HubInboxDecisionHost(inbox: inbox, session: session, item: item,
                             state: inbox.cardState(for: item, in: session, hubSession: nil), note: { "changed" }).send()
        await fulfillment(of: [settled], timeout: 3)
        XCTAssertEqual(trace.all.map(\.first), ["write"], "nothing is sent after the refusal: \(trace.all)")
    }

    @MainActor
    private func stagedNote(_ note: String, result: ProcessCapture) async throws -> (HubInboxModel, InboxItem, InboxSession) {
        let inbox = HubInboxModel()
        let item = try Self.decision(#"{"id":"d_4_s1","draft":"old","revision":1}"#)
        let session = Self.session("s1", items: [item])
        let settled = expectation(description: "note write settled")
        inbox.captureWrite = { _ in result }
        inbox.reloadAfterWrite = { settled.fulfill() }
        inbox.noteTexts[item.id] = note
        inbox.stageNote(item, in: session, note: note)
        await fulfillment(of: [settled], timeout: 2)
        return (inbox, item, session)
    }

    static func decision(_ fields: String) throws -> InboxItem {
        var json = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(fields.utf8)) as? [String: Any])
        let defaults: [String: Any] = ["kind": "decision", "id": "d_4_s1", "number": 4, "status": "waiting",
                                       "at": "2026-10-27T00:00:00.000Z", "source": "store"]
        json.merge(defaults) { mine, _ in mine }
        return try JSONDecoder().decode(InboxItem.self, from: JSONSerialization.data(withJSONObject: json))
    }

    static func session(_ id: String, items: [InboxItem]) -> InboxSession {
        InboxSession(sessionId: id, provider: "claude", title: "Session \(id)", project: "demo", cwd: "/tmp/demo", branch: nil,
                     account: nil, lastAt: "2026-10-27T00:00:00.000Z", waiting: items.filter(\.isOpen).count,
                     drafted: nil, queued: nil, stale: nil, reply: nil, items: items)
    }

    /// The card's text as drawn: rendered off screen and read back with Vision (a SwiftUI view has no accessibility
    /// tree in a test).
    @MainActor
    static func read(card item: InboxItem) throws -> String {
        let model = HubModel(wantedSession: nil, tab: .transcript)
        let inbox = HubInboxModel()
        // As the list draws it: under `.liveRow()`, at rest (no pointer in an off-screen render).
        let view = InboxDecisionCard(model: model, inbox: inbox, session: session("s1", items: [item]), item: item)
            .liveRow()
            .frame(width: 760)
            .padding(10)
            .background(Color.black)
            .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }
}
