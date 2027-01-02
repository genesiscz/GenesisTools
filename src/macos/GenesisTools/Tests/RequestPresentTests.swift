import AppKit
import Foundation
import GenesisKitBase
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsHost

@MainActor
final class RequestPresentTests: XCTestCase {
    static var fixtureURL: URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("../../../utils/genesis-tools/service/__fixtures__/wire.json").standardizedFileURL
    }
    static func request() throws -> RequestPresentParams {
        let rows = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtureURL)) as? [[String: Any]] ?? []
        let row = try XCTUnwrap(rows.first { $0["method"] as? String == "request.present" })
        let params = try XCTUnwrap(row["params"], "request.present: the fixture has no params")
        var request = try JSONDecoder().decode(RequestPresentParams.self, from: JSONSerialization.data(withJSONObject: params))
        // The fixture fills every field; a plain request says nothing about its own look.
        request.footnote = nil
        request.textFile = nil
        request.picture = nil
        request.pictureAccent = nil
        return request
    }
    func testAllGeneratedWireFixturesDecode() throws {
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: Self.fixtureURL)) as? [[String: Any]])
        XCTAssertGreaterThan(rows.count, 20)
        for row in rows {
            let method = try XCTUnwrap(row["method"] as? String)
            let params = try JSONSerialization.data(withJSONObject: XCTUnwrap(row["params"], "\(method): the fixture has no params"), options: [.fragmentsAllowed])
            let result = try JSONSerialization.data(withJSONObject: XCTUnwrap(row["result"], "\(method): the fixture has no result"), options: [.fragmentsAllowed])
            XCTAssertNoThrow(try GenesisToolsRPC.validateFixture(method: method, params: params, result: result), method)
        }
    }
    func testGeneratedLiteralRejectsTheOppositeBoolean() throws {
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: Self.fixtureURL)) as? [[String: Any]])
        let row = try XCTUnwrap(rows.first { $0["method"] as? String == "config.set" })
        let params = try JSONSerialization.data(withJSONObject: XCTUnwrap(row["params"], "config.set: the fixture has no params"))
        XCTAssertThrowsError(try GenesisToolsRPC.validateFixture(method: "config.set", params: params, result: Data("{\"changed\":false}".utf8)))
    }

    func testRequiredNullableReasonSurvivesSwiftEncoding() throws {
        let result = RequestPresentResult(id: "fixture", status: .value0, reason: nil)
        let data = try JSONEncoder().encode(result)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertTrue(object["reason"] is NSNull, "required nullable fields must encode an explicit null")
        XCTAssertThrowsError(try JSONDecoder().decode(RequestPresentResult.self, from: Data("{\"id\":\"fixture\",\"status\":\"done\"}".utf8)))
    }

    func testNoticeWordsAndAnswersUseTheSharedApprovalModel() throws {
        // A caller from before the declared fields sends text only, and gets the plain notice it always got.
        var request = try Self.request()
        request.fields = nil
        request.actions = nil
        request.buttons = nil
        request.rows = nil
        let model = RequestWindowContent.build(request)
        XCTAssertEqual(model.title, request.title)
        XCTAssertEqual(model.purpose, request.reason)
        XCTAssertEqual(model.allowTitle, "Acknowledge")
        XCTAssertEqual(model.denyTitle, "Not now", "a notice runs nothing, so it is put off, never denied")
        XCTAssertEqual(model.footnote, RequestWindowContent.plainNoticeFootnote)
        XCTAssertTrue(model.facts.isEmpty)
        XCTAssertEqual(model.details.map(\.value), [request.id], "the request id folds under Details")
        XCTAssertTrue(model.links.isEmpty)
        XCTAssertNil(model.verifier)
        XCTAssertEqual(model.deadlineLabel, "Stops waiting in ")
        var allows = 0
        model.onAllow = { _ in allows += 1 }
        model.allow(); model.allow(); model.deny()
        XCTAssertEqual(allows, 1)
    }

    /// The fixture's request with the words of `notice`, a question as the CLI sends it.
    static func question(_ notice: [String: Any]) throws -> RequestPresentParams {
        let rows = try JSONSerialization.jsonObject(with: Data(contentsOf: fixtureURL)) as? [[String: Any]] ?? []
        var params = try XCTUnwrap(rows.first { $0["method"] as? String == "request.present" }?["params"] as? [String: Any])
        for key in ["actions", "footnote", "textFile", "picture", "pictureAccent"] { params[key] = nil }
        params.merge(notice) { _, new in new }
        let fixtureKind = (rows.first { $0["method"] as? String == "request.present" }?["params"] as? [String: Any])?["kind"]
        params["kind"] = fixtureKind
        return try JSONDecoder().decode(RequestPresentParams.self, from: JSONSerialization.data(withJSONObject: params))
    }

    private static let accountQuestion: [String: Any] = [
        "id": "q1", "title": "Clips wants to use your Claude account", "reason": "It writes a script.",
        "buttons": ["confirm": "Use it", "decline": "Not now"],
        "rows": [["id": "acc_work", "title": "work", "ticked": true], ["id": "acc_side", "title": "personal", "ticked": false]],
        "remember": [["id": "once", "title": "Just this once"], ["id": "2h", "title": "For 2 hours"]],
    ]

    func testAnAccountQuestionStartsWithItsTicksAndAnswersWithTheChosenTime() throws {
        let panel = FakeRequestPanel()
        let presenter = RequestPresenter(panel: panel, clock: ManualClock().clock, activate: {}, actionContext: FakeActions().context)
        var results: [RequestPresentResult] = []
        presenter.enqueue(try Self.question(Self.accountQuestion)) { results.append($0) }
        let model = try XCTUnwrap(panel.shown.last)
        XCTAssertEqual(model.selected, ["acc_work"], "a row with ticked false starts empty")
        XCTAssertEqual(model.rememberChoices.map(\.title), ["Just this once", "For 2 hours"])
        XCTAssertNil(model.summary)

        model.setSelected(id: "acc_work", false)
        XCTAssertEqual(model.summary, "Choose an account")
        model.allow()
        XCTAssertTrue(results.isEmpty, "with no tick there is nothing to use")

        // The button was never pressed, so the model did not latch for real use; a fresh question answers.
        presenter.end("q1", reason: "test")
        results = []
        presenter.enqueue(try Self.question(Self.accountQuestion)) { results.append($0) }
        let again = try XCTUnwrap(panel.shown.last)
        again.setSelected(id: "acc_side", true)
        again.rememberIndex = 1
        again.allow()
        XCTAssertEqual(results.first?.picked, ["acc_work", "acc_side"])
        XCTAssertEqual(results.first?.remember, "2h")
    }

    private static let modelQuestion: [String: Any] = [
        "id": "q-models", "title": "Notes wants to use your AI account", "reason": "It writes a text.",
        "buttons": ["confirm": "Use it", "decline": "Not now"],
        "rows": [
            ["id": "acc_work", "title": "work", "ticked": true,
             "choice": ["label": "Model",
                        "options": [["id": "sonnet", "title": "Claude Sonnet 5.6"], ["id": "opus", "title": "Claude Opus 5.5"]]]],
            ["id": "acc_side", "title": "personal", "ticked": false],
        ],
        "remember": [["id": "once", "title": "Just this once"], ["id": "2h", "title": "For 2 hours"]],
    ]

    func testARowWithAModelMenuStartsOnTheFirstModelAndAnswersWithThePickedOne() throws {
        let panel = FakeRequestPanel()
        let presenter = RequestPresenter(panel: panel, clock: ManualClock().clock, activate: {}, actionContext: FakeActions().context)
        var results: [RequestPresentResult] = []
        presenter.enqueue(try Self.question(Self.modelQuestion)) { results.append($0) }
        let model = try XCTUnwrap(panel.shown.last)
        XCTAssertEqual(model.checks.map(\.choices.count), [2, 0])
        XCTAssertEqual(model.choices, ["acc_work": "sonnet"], "today's model is chosen at first")

        model.choices["acc_work"] = "opus"
        model.allow()
        XCTAssertEqual(results.first?.picked, ["acc_work"])
        XCTAssertEqual(results.first?.chosen, ["acc_work": "opus"])
    }

    func testAnUntickedRowSendsNoModel() throws {
        let panel = FakeRequestPanel()
        let presenter = RequestPresenter(panel: panel, clock: ManualClock().clock, activate: {}, actionContext: FakeActions().context)
        var results: [RequestPresentResult] = []
        presenter.enqueue(try Self.question(Self.modelQuestion)) { results.append($0) }
        let model = try XCTUnwrap(panel.shown.last)
        model.setSelected(id: "acc_work", false)
        model.setSelected(id: "acc_side", true)
        model.allow()
        XCTAssertEqual(results.first?.picked, ["acc_side"])
        XCTAssertNil(results.first?.chosen)
    }

    func testARequestThatSaysNothingAboutItsLookKeepsTheWindowAsItWas() throws {
        let check = ApprovalCheck(id: "a", title: "A")
        XCTAssertNil(check.dimmed)
        XCTAssertTrue(check.isDimmed(selected: false), "an unticked row is dimmed, as before")
        XCTAssertFalse(check.isDimmed(selected: true))

        let model = RequestWindowContent.build(try Self.question(Self.accountQuestion))
        XCTAssertEqual(model.checks.map(\.dimmed), [nil, nil])
        XCTAssertEqual(model.footnote, "Use it answers for the ticked rows and Not now for none; the window itself saves and runs nothing else.")
        XCTAssertNil(model.picture, "the app's own icon")
        XCTAssertNil(model.pictureAccent)
    }

    func testARequestSaysWhichRowsCanBeUsedWhatTheTicksMeanAndItsPicture() throws {
        var notice = Self.accountQuestion
        notice["rows"] = [["id": "acc_work", "title": "work", "ticked": false, "available": false],
                          ["id": "acc_side", "title": "personal", "ticked": false, "available": true]]
        notice["footnote"] = ""
        notice["picture"] = "person.crop.circle"
        notice["pictureAccent"] = "sparkles"
        let model = RequestWindowContent.build(try Self.question(notice))
        XCTAssertEqual(model.checks.map { $0.isDimmed(selected: false) }, [true, false])
        XCTAssertEqual(model.footnote, "")
        XCTAssertEqual(model.picture, "person.crop.circle")
        XCTAssertEqual(model.pictureAccent, "sparkles")

        notice["footnote"] = "The ticked accounts are used in turn."
        XCTAssertEqual(RequestWindowContent.build(try Self.question(notice)).footnote, "The ticked accounts are used in turn.")
    }

    func testAnAccountQuestionShowsItsFactsInTheCallersOrder() throws {
        let labels = ["Asked by", "Yes is for", "Not for", "Sends", "Cost"]
        let request = try Self.question(Self.accountQuestion.merging(
            ["fields": labels.map { ["label": $0, "value": "Invented \($0)"] }]) { _, new in new })
        let model = RequestWindowContent.build(request)
        XCTAssertEqual(model.purpose, "It writes a script.")
        XCTAssertEqual(model.facts.map(\.label), labels)
        XCTAssertNil(model.text)
    }

    func testTheTextThatIsSentIsReadOnlyWhenItsPartOpens() throws {
        let home = try Self.temporaryHome()
        let file = try Self.sendsFile(in: home, "one.txt", "Invented mail: lunch is at noon.")
        setenv(GenesisToolsHome.variable, home.path, 1)
        defer { unsetenv(GenesisToolsHome.variable) }
        let request = try Self.question(Self.accountQuestion.merging(
            ["textFile": ["title": "The text that is sent", "file": file.path, "bytes": 3800, "words": 702]]) { _, new in new })
        let model = RequestWindowContent.build(request)
        XCTAssertEqual(model.text?.title, "The text that is sent")
        XCTAssertEqual(model.text?.size, "\(ByteFormat.file(3800)), about 700 words")
        XCTAssertEqual(SendsFile.size(bytes: 137, words: 23), "about 20 words")
        XCTAssertEqual(SendsFile.size(bytes: 5, words: 1), "1 word")
        XCTAssertEqual(SendsFile.size(bytes: 61_000, words: 10_420), "\(ByteFormat.file(61_000)), about 10,000 words")
        XCTAssertNil(model.openedText)
        model.setShowsText(true)
        XCTAssertEqual(model.openedText, "Invented mail: lunch is at noon.")
        model.setShowsText(false)
        XCTAssertNil(model.openedText)
        try FileManager.default.removeItem(at: file)
        model.setShowsText(true)
        XCTAssertEqual(model.openedText, "The text is no longer there: the question ended.")
    }

    func testOnlyAFileOfTheSendsFolderIsRead() throws {
        let home = try Self.temporaryHome()
        let inside = try Self.sendsFile(in: home, "inside.txt", "inside")
        let outside = home.appendingPathComponent("outside.txt")
        try "a file of the person".write(to: outside, atomically: true, encoding: .utf8)
        let folder = inside.deletingLastPathComponent()
        let link = folder.appendingPathComponent("link.txt")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: outside)

        XCTAssertEqual(SendsFile.read(inside.path, home: home.path), "inside")
        XCTAssertNil(SendsFile.read(outside.path, home: home.path))
        XCTAssertNil(SendsFile.read(link.path, home: home.path))
        XCTAssertNil(SendsFile.read(folder.path + "/../../../outside.txt", home: home.path))
        XCTAssertNil(SendsFile.read(folder.path + "/gone.txt", home: home.path))
    }

    func testTheModelMenuSaysWhichModelIsRecommended() throws {
        let options = [["id": "sonnet", "title": "Claude Sonnet 5.6, recommended"], ["id": "opus", "title": "Claude Opus 5.5"]]
        let request = try Self.question(Self.accountQuestion.merging(
            ["rows": [["id": "acc_work", "title": "work", "ticked": true, "choice": ["label": "Model", "options": options]]]]
        ) { _, new in new })
        let model = RequestWindowContent.build(request)
        XCTAssertEqual(model.checks.first?.choices.map(\.title), options.compactMap { $0["title"] })
        XCTAssertEqual(model.choices["acc_work"], "sonnet")
    }

    private static func temporaryHome() throws -> URL {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sends-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        return home
    }

    private static func sendsFile(in home: URL, _ name: String, _ text: String) throws -> URL {
        let folder = GenesisToolsHome.url("ai/sends", isDirectory: true, in: home.path)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let file = folder.appendingPathComponent(name)
        try text.write(to: file, atomically: true, encoding: .utf8)
        return file
    }

    func testAQuestionWithNoTickAtAllSaysSoAtOnceAndNotNowSendsNoTime() throws {
        var notice = Self.accountQuestion
        notice["rows"] = [["id": "acc_paid", "title": "paid key", "ticked": false]]
        let panel = FakeRequestPanel()
        let presenter = RequestPresenter(panel: panel, clock: ManualClock().clock, activate: {}, actionContext: FakeActions().context)
        var results: [RequestPresentResult] = []
        presenter.enqueue(try Self.question(notice)) { results.append($0) }
        let model = try XCTUnwrap(panel.shown.last)
        XCTAssertTrue(model.selected.isEmpty)
        XCTAssertEqual(model.summary, "Choose an account")
        model.deny()
        XCTAssertEqual(results.map(\.status), [.value2])
        XCTAssertNil(results.first?.remember)
    }

    func testARowThatCannotBeUsedCannotBeTicked() throws {
        var notice = Self.accountQuestion
        notice["rows"] = [["id": "acc_work", "title": "work", "ticked": true, "available": false, "selectable": false],
                          ["id": "acc_side", "title": "personal", "ticked": false, "available": false]]
        let model = RequestWindowContent.build(try Self.question(notice))
        XCTAssertEqual(model.checks.map(\.selectable), [false, true], "one that is only unavailable can still be ticked")
        XCTAssertTrue(model.selected.isEmpty)
    }

    func testGeneratedNullArmTakesOnlyNull() throws {
        XCTAssertNoThrow(try JSONDecoder().decode(GenesisToolsNull.self, from: Data("null".utf8)))
        for other in ["1", "\"text\"", "false", "{}", "[]"] {
            XCTAssertThrowsError(try JSONDecoder().decode(GenesisToolsNull.self, from: Data(other.utf8)), other)
        }
        XCTAssertEqual(String(decoding: try JSONEncoder().encode(GenesisToolsNull()), as: UTF8.self), "null")
    }

    // MARK: - The presenter's queue, deadlines and answers, with a fake panel and a hand-moved clock

    func testRequestsShowOneAtATimeAndEachAnswerResolvesOnce() throws {
        let harness = try PresenterHarness()
        harness.enqueue("a")
        harness.enqueue("b")
        XCTAssertEqual(harness.panel.shown.map(\.title), ["a"], "the second waits behind the first")
        harness.panel.shown[0].allow()
        harness.panel.shown[0].allow()
        harness.panel.shown[0].deny()
        XCTAssertEqual(harness.results.map(\.id), ["a"], "one answer per request")
        XCTAssertEqual(harness.results.first?.status, .value0)
        XCTAssertEqual(harness.panel.shown.map(\.title), ["a", "b"])
        harness.panel.shown[1].denyNote = "not now"
        harness.panel.shown[1].deny()
        XCTAssertEqual(harness.results.map(\.status), [.value0, .value2])
        XCTAssertEqual(harness.results.last?.reason, "not now")
        XCTAssertEqual(harness.panel.closes, 2)
        XCTAssertEqual(harness.idles, 1, "idle only once the queue is empty")
    }

    func testTimeoutEndsTheOpenRequestAndAnOldTimeoutNeverClosesTheNext() throws {
        let harness = try PresenterHarness()
        harness.enqueue("a", seconds: 10)
        harness.enqueue("b", seconds: 100)
        harness.clock.advance(by: 1)
        harness.panel.shown[0].allow()
        harness.clock.advance(by: 20)
        XCTAssertEqual(harness.results.map(\.id), ["a"], "a's cancelled timeout must not end b")
        harness.clock.advance(by: 80)
        XCTAssertEqual(harness.results.map(\.id), ["a", "b"])
        XCTAssertEqual(harness.results.last?.status, .value4)
        harness.panel.shown[1].allow()
        XCTAssertEqual(harness.results.count, 2, "a click after the timeout answers nothing")
        XCTAssertEqual(harness.idles, 1)
    }

    func testQueueTimeCountsAgainstTheDeadline() throws {
        let harness = try PresenterHarness()
        let start = harness.clock.current
        harness.enqueue("a", seconds: 100)
        harness.enqueue("b", seconds: 60)
        harness.enqueue("c", seconds: 5)
        harness.clock.advance(by: 30)
        harness.panel.shown[0].allow()
        XCTAssertEqual(harness.panel.shown.map(\.title), ["a", "b"])
        XCTAssertEqual(harness.panel.shown[1].deadline, start.addingTimeInterval(60), "b shows the time its caller has left")
        harness.clock.advance(by: 29)
        XCTAssertEqual(harness.results.map(\.id), ["a"])
        harness.clock.advance(by: 1)
        XCTAssertEqual(harness.results.map(\.id), ["a", "b", "c"], "b ends when its caller stops waiting, not 60 s after it showed")
        XCTAssertEqual(harness.results.map(\.status), [.value0, .value4, .value4])
        XCTAssertEqual(harness.panel.shown.count, 2, "c expired in the queue and never showed")
        harness.enqueue("d", seconds: 10)
        harness.enqueue("e", seconds: 10)
        harness.clock.advance(by: 10)
        harness.panel.shown[2].allow()
        XCTAssertEqual(harness.results.map(\.id), ["a", "b", "c", "d", "e"])
        XCTAssertEqual(harness.panel.shown.count, 3, "e expired while d stayed open")
        XCTAssertEqual(harness.idles, 2)
    }

    func testAFullQueueAnswersAtOnce() throws {
        let harness = try PresenterHarness(capacity: 2)
        for id in ["a", "b", "c", "d"] { harness.enqueue(id) }
        XCTAssertEqual(harness.results.map(\.id), ["d"])
        XCTAssertEqual(harness.results.first?.status, .value5)
        for index in 0..<3 { harness.panel.shown[index].allow() }
        XCTAssertEqual(harness.results.map(\.id), ["d", "a", "b", "c"])
        XCTAssertEqual(harness.busies, 3, "a refused request does not count as busy")
    }

    // MARK: Declared rows, extra buttons and answer words (D443)

    /// Answers each fake call by hand: the test decides when `tools` returns and when a player exits.
    private final class FakeActions {
        var runs: [[String]] = []
        var replies: [@MainActor (Int32, String, String) -> Void] = []
        var exits: [Int32: @MainActor () -> Void] = [:]
        var stopped: [Int32] = []
        var opened: [URL] = []

        var context: RequestActionContext {
            RequestActionContext(
                tools: { argv, done in self.runs.append(argv); self.replies.append(done) },
                whenExits: { pid, done in self.exits[pid] = done },
                stop: { pid in self.stopped.append(pid) },
                open: { url in self.opened.append(url) })
        }
    }

    private static func declared(actions: String = "") throws -> RequestPresentParams {
        let json = """
        {"kind":"notice","id":"voice-sample:fixture","title":"Confirm a voice sample of Alice Example",
         "reason":"An agent asks whether only Alice Example speaks here.","createdAt":"2026-11-24T21:00:00.000Z",
         "fields":[{"label":"Meeting","value":"Planning","help":"2026-01-12_10-00-planning"},{"label":"Time","value":"01:15 to 01:30"}],
         "actions":[\(actions.isEmpty ? #"{"kind":"play-meeting","label":"Play clip","meeting":"2026-01-12_10-00-planning","fromSec":75.4,"toSec":89.2},{"kind":"open-link","label":"Open page","url":"https://example.com/x"}"# : actions)],
         "buttons":{"confirm":"Confirm sample","decline":"Not now"}}
        """
        return try JSONDecoder().decode(RequestPresentParams.self, from: Data(json.utf8))
    }

    func testTheCallerDeclaresRowsButtonsAndAnswerWords() throws {
        let fake = FakeActions()
        let params = try Self.declared()
        let actions = RequestActions.buttons(for: params, context: fake.context)
        let model = RequestWindowContent.build(params, actions: actions)
        XCTAssertEqual(model.purpose, params.reason, "the body keeps only what the decision means")
        XCTAssertEqual(model.facts.map(\.label), ["Meeting", "Time"])
        XCTAssertEqual(model.facts.map(\.value), ["Planning", "01:15 to 01:30"])
        XCTAssertEqual(model.facts.first?.help, "2026-01-12_10-00-planning")
        XCTAssertEqual(model.details.map(\.value), ["voice-sample:fixture"])
        XCTAssertEqual(model.allowTitle, "Confirm sample")
        XCTAssertEqual(model.denyTitle, "Not now")
        XCTAssertEqual(model.links.map(\.title), ["Play clip", "Open page"])
        XCTAssertEqual(
            model.footnote,
            "Play clip only plays the clip. Open page only opens the page. Confirm sample and Not now answer the request; the window itself saves and runs nothing else.")
        XCTAssertTrue(fake.runs.isEmpty, "building the window runs nothing")
    }

    func testPlayClipPlaysTheCLICutTogglesToStopAndStopsWithTheWindow() throws {
        let fake = FakeActions()
        let params = try Self.declared(actions: #"{"kind":"play-meeting","label":"Play clip","meeting":"2026-01-12_10-00-planning","fromSec":75.4,"toSec":89.2}"#)
        let play = try XCTUnwrap(RequestActions.buttons(for: params, context: fake.context).first as? PlayMeetingButton)
        var changes = 0
        play.changed = { changes += 1 }

        play.link.action()
        XCTAssertEqual(fake.runs, [["meetings", "play", "2026-01-12_10-00-planning", "--at", "75", "--to", "90", "--json"]])
        play.link.action()
        XCTAssertEqual(fake.runs.count, 1, "a click while the player starts starts no second one")
        fake.replies.removeFirst()(0, #"{"pid":4242,"player":"afplay"}"#, "")
        XCTAssertEqual(play.link.title, "Stop")
        play.link.action()
        XCTAssertEqual(fake.stopped, [4242])
        XCTAssertEqual(play.link.title, "Play clip")

        // The clip ends by itself: the button turns back to Play.
        play.link.action()
        fake.replies.removeFirst()(0, #"{"pid":4343}"#, "")
        XCTAssertEqual(play.link.title, "Stop")
        fake.exits[4343]?()
        XCTAssertEqual(play.link.title, "Play clip")

        // The window closes while the clip plays: the player stops with it.
        play.link.action()
        fake.replies.removeFirst()(0, #"{"pid":4444}"#, "")
        play.close()
        XCTAssertEqual(fake.stopped, [4242, 4444])
        XCTAssertGreaterThan(changes, 0)

        // A play the CLI refuses: one plain sentence, the CLI's words for Details, and a dimmed button.
        let failing = try XCTUnwrap(RequestActions.buttons(for: params, context: fake.context).first)
        failing.link.action()
        fake.replies.removeFirst()(1, "", "error: ffmpeg is missing")
        XCTAssertEqual(failing.problem, RequestActionProblem(sentence: "The clip could not play.", detail: "error: ffmpeg is missing"))
        XCTAssertFalse(failing.link.enabled)
        XCTAssertEqual(failing.link.help, "The clip could not play.")
    }

    func testARangeWithNoSoundShowsADimmedPlayBeforeAnyClick() throws {
        let fake = FakeActions()
        let params = try Self.declared(actions: #"{"kind":"play-meeting","label":"Play clip","meeting":"m","fromSec":1,"toSec":2,"track":"mic-raw"}"#)
        let play = try XCTUnwrap(RequestActions.buttons(for: params, context: fake.context).first)
        play.prepare {}
        XCTAssertEqual(fake.runs, [["meetings", "play", "m", "--at", "1", "--to", "2", "--track", "mic-raw", "--json", "--no-start"]],
                       "the check plans the same play and starts no player")
        let refusal = #"{"error":{"code":-32000,"data":{"code":"no-transcript-source"},"message":"[no-transcript-source] m has no source with a transcript. Link one: tools meetings link m 'wisprflow:<id>'"}}"#
        fake.replies.removeFirst()(1, "", refusal + "\n✗ [no-transcript-source] m has no source with a transcript.\n")
        XCTAssertEqual(play.problem?.sentence, "This meeting has no sound to play yet.")
        XCTAssertEqual(play.problem?.detail, "[no-transcript-source] m has no source with a transcript. Link one: tools meetings link m 'wisprflow:<id>'")
        XCTAssertFalse(play.link.enabled)
        XCTAssertEqual(play.link.help, "This meeting has no sound to play yet.")
        play.link.action()
        XCTAssertEqual(fake.runs.count, 1, "a dimmed Play runs nothing")
        XCTAssertEqual(PlayMeetingButton.problem(status: 1, stderr: "✗ boom\n").detail, "boom", "the CLI glyph never reaches Details")
        // The CLI's own JSON line names the code only as the message's lead when it wraps the refusal.
        let wrapped = #"{"error":{"code":-32000,"message":"[no-transcript-source] m has no source with a transcript."}}"#
        XCTAssertEqual(PlayMeetingButton.problem(status: 1, stderr: wrapped).sentence, "This meeting has no sound to play yet.")
        // play --no-start refuses a Moment that cannot play here with the plan's code as the lead.
        let noFfmpeg = #"{"error":{"code":-32603,"message":"[no-ffmpeg] ffmpeg is not installed (brew install ffmpeg)."}}"#
        XCTAssertEqual(PlayMeetingButton.problem(status: 1, stderr: noFfmpeg).sentence, "ffmpeg is not installed, so the clip cannot be cut.")
    }

    func testOpenLinkOpensOnlyAWebPage() throws {
        let fake = FakeActions()
        let params = try Self.declared(actions: #"{"kind":"open-link","label":"Open page","url":"https://example.com/x"},{"kind":"open-link","label":"Local file","url":"file:///etc/hosts"}"#)
        let buttons = RequestActions.buttons(for: params, context: fake.context)
        XCTAssertEqual(buttons.map(\.link.title), ["Open page"], "a file URL never becomes a button")
        buttons.first?.link.action()
        XCTAssertEqual(fake.opened, [URL(string: "https://example.com/x")!])
    }

    func testAPresentedRequestShowsItsButtonsAndStopsThemWhenAnswered() throws {
        let fake = FakeActions()
        let panel = FakeRequestPanel()
        let clock = ManualClock()
        let presenter = RequestPresenter(panel: panel, clock: clock.clock, activate: {}, actionContext: fake.context)
        let params = try Self.declared(actions: #"{"kind":"play-meeting","label":"Play clip","meeting":"m","fromSec":1,"toSec":2}"#)
        var results: [RequestPresentResult] = []
        presenter.enqueue(params) { results.append($0) }
        let model = try XCTUnwrap(panel.shown.last)
        XCTAssertEqual(model.links.map(\.title), ["Play clip"])
        XCTAssertEqual(fake.runs.last?.last, "--no-start", "the window checks the play when it opens")
        fake.replies.removeFirst()(0, "{}", "")
        model.links.first?.action()
        fake.replies.removeFirst()(0, #"{"pid":5151}"#, "")
        XCTAssertEqual(model.links.map(\.title), ["Stop"], "the window shows the button's new words")
        XCTAssertTrue(results.isEmpty, "a play answers nothing")
        model.allow()
        XCTAssertEqual(results.map(\.status), [.value0])
        XCTAssertEqual(fake.stopped, [5151], "the answer stops the clip")
    }

    func testAPlayThatCannotRunPutsItsSentenceUnderTheRowsAndItsDetailUnderDetails() throws {
        let fake = FakeActions()
        let panel = FakeRequestPanel()
        let clock = ManualClock()
        let presenter = RequestPresenter(panel: panel, clock: clock.clock, activate: {}, actionContext: fake.context)
        let params = try Self.declared(actions: #"{"kind":"play-meeting","label":"Play clip","meeting":"m","fromSec":1,"toSec":2}"#)
        presenter.enqueue(params) { _ in }
        let model = try XCTUnwrap(panel.shown.last)
        fake.replies.removeFirst()(1, "", #"{"error":{"data":{"code":"no-transcript-source"},"message":"m has no source with a transcript."}}"#)
        XCTAssertEqual(model.summary, "This meeting has no sound to play yet.")
        XCTAssertEqual(model.details.map(\.label), ["Request", "Play clip"])
        XCTAssertEqual(model.details.last?.value, "m has no source with a transcript.")
        XCTAssertEqual(model.links.first?.enabled, false)
    }

    // MARK: Rows ticked on their own (relayed answers, one window for several)

    private static func relayed() throws -> RequestPresentParams {
        let json = """
        {"kind":"notice","id":"relayed:fixture","title":"Confirm 2 answers you gave in chat",
         "reason":"An agent relayed these answers from your chat.","createdAt":"2026-11-24T21:00:00.000Z",
         "buttons":{"confirm":"Confirm as mine","decline":"Not now"},
         "rows":[
          {"id":"m1:i3","title":"Q1 · Alice Example","quote":"that was Alice","detail":"Planning · 00:10",
           "action":{"kind":"play-meeting","label":"Play clip","meeting":"m1","fromSec":10,"toSec":14}},
          {"id":"m2:i7","title":"Q2 · Bob Example","quote":"Bob, yes",
           "action":{"kind":"play-meeting","label":"Play clip","meeting":"m2","fromSec":20,"toSec":25}}]}
        """
        return try JSONDecoder().decode(RequestPresentParams.self, from: Data(json.utf8))
    }

    func testChecksThatAnswerAtOnceRunInALoopAndNeverNestOneCallPerRow() {
        let depth = CheckDepth()
        let buttons = (0..<1_000).map { _ in InlineCheck(depth) }
        _ = RequestActions.prepare(buttons)
        XCTAssertEqual(buttons.filter(\.checked).count, 1_000, "every row is checked")
        XCTAssertEqual(depth.deepest, 1, "no check starts inside another check's call")
    }

    func testAWindowWithManyClipRowsChecksTwoClipsAtATimeAndDropsTheRestWhenItCloses() throws {
        let fake = FakeActions()
        let rows = (0..<6).map { i in
            #"{"id":"r\#(i)","title":"Row \#(i)","action":{"kind":"play-meeting","label":"Play clip","meeting":"m","fromSec":\#(i * 10),"toSec":\#(i * 10 + 5)}}"#
        }.joined(separator: ",")
        let json = #"{"kind":"notice","id":"many","title":"Many rows","reason":"Check the clips.","createdAt":"2026-11-24T21:00:00.000Z","rows":[\#(rows)]}"#
        let params = try JSONDecoder().decode(RequestPresentParams.self, from: Data(json.utf8))
        let buttons = (params.rows ?? []).compactMap { RequestActions.rowButtons(for: params, context: fake.context)[$0.id] }
        XCTAssertEqual(buttons.count, 6)
        let stop = RequestActions.prepare(buttons)
        XCTAssertEqual(fake.runs.count, 2, "two checks run at once, not six")
        fake.replies.removeFirst()(0, "{}", "")
        XCTAssertEqual(fake.runs.count, 3, "an answered check starts the next one")
        stop()
        fake.replies.removeFirst()(0, "{}", "")
        fake.replies.removeFirst()(0, "{}", "")
        XCTAssertEqual(fake.runs.count, 3, "after the window closed, no waiting check starts")
    }

    func testRelayedRowsAreTickedOnTheirOwnAndConfirmAnswersOnlyTheTickedOnes() throws {
        let fake = FakeActions()
        let panel = FakeRequestPanel()
        let clock = ManualClock()
        let presenter = RequestPresenter(panel: panel, clock: clock.clock, activate: {}, actionContext: fake.context)
        var results: [RequestPresentResult] = []
        presenter.enqueue(try Self.relayed()) { results.append($0) }
        let model = try XCTUnwrap(panel.shown.last)
        XCTAssertEqual(model.checks.map(\.id), ["m1:i3", "m2:i7"])
        XCTAssertEqual(model.checks.map(\.quote), ["that was Alice", "Bob, yes"])
        XCTAssertEqual(model.selected, ["m1:i3", "m2:i7"], "every row starts ticked")
        XCTAssertTrue(model.selectable)
        XCTAssertEqual(model.checks.compactMap(\.link?.title), ["Play clip", "Play clip"])
        XCTAssertEqual(fake.runs.filter { $0.last == "--no-start" }.count, 2, "each row checks its own clip")
        XCTAssertTrue(model.footnote.contains("Confirm as mine answers for the ticked rows"))
        fake.replies.removeFirst()(0, "{}", "")
        fake.replies.removeFirst()(0, "{}", "")

        // The second row plays its own range, and its button turns to Stop.
        model.checks[1].link?.action()
        XCTAssertEqual(fake.runs.last, ["meetings", "play", "m2", "--at", "20", "--to", "25", "--json"])
        fake.replies.removeFirst()(0, #"{"pid":6161}"#, "")
        XCTAssertEqual(model.checks.map { $0.link?.title }, ["Play clip", "Stop"])

        model.setSelected(id: "m1:i3", false)
        model.allow()
        XCTAssertEqual(results.map(\.status), [.value0])
        XCTAssertEqual(results.first?.picked, ["m2:i7"], "only the ticked row is confirmed")
        XCTAssertEqual(fake.stopped, [6161], "the answer stops the row's clip")
    }

    func testAWindowPlaysOneClipAtATime() throws {
        let fake = FakeActions()
        let panel = FakeRequestPanel()
        let clock = ManualClock()
        let presenter = RequestPresenter(panel: panel, clock: clock.clock, activate: {}, actionContext: fake.context)
        presenter.enqueue(try Self.relayed()) { _ in }
        let model = try XCTUnwrap(panel.shown.last)
        fake.replies.removeFirst()(0, "{}", "")
        fake.replies.removeFirst()(0, "{}", "")

        // The second row's Play stops the clip of the first row before its own starts.
        model.checks[0].link?.action()
        fake.replies.removeFirst()(0, #"{"pid":7171}"#, "")
        XCTAssertEqual(model.checks.map { $0.link?.title }, ["Stop", "Play clip"])
        model.checks[1].link?.action()
        XCTAssertEqual(fake.stopped, [7171], "the first row's clip stops at the second row's Play")
        XCTAssertEqual(fake.runs.last, ["meetings", "play", "m2", "--at", "20", "--to", "25", "--json"])
        fake.replies.removeFirst()(0, #"{"pid":7272}"#, "")
        XCTAssertEqual(model.checks.map { $0.link?.title }, ["Play clip", "Stop"])

        // A Play that comes while another row's player still starts: that player stops the moment it starts.
        model.checks[1].link?.action()
        model.checks[0].link?.action()
        model.checks[1].link?.action()
        fake.replies.removeFirst()(0, #"{"pid":7373}"#, "")
        fake.replies.removeFirst()(0, #"{"pid":7474}"#, "")
        XCTAssertEqual(fake.stopped, [7171, 7272, 7373], "the overtaken start never plays beside the newer one")
        XCTAssertEqual(model.checks.map { $0.link?.title }, ["Play clip", "Stop"])

        // A window that closes while a clip starts stops that clip as it starts.
        model.checks[0].link?.action()
        XCTAssertEqual(fake.stopped, [7171, 7272, 7373, 7474])
        model.deny()
        fake.replies.removeFirst()(0, #"{"pid":7575}"#, "")
        XCTAssertEqual(fake.stopped, [7171, 7272, 7373, 7474, 7575], "the clip that started after the close stops too")
    }

    private static func relayedForPicture() throws -> RequestPresentParams {
        let json = """
        {"kind":"notice","id":"relayed:picture","title":"Confirm 3 answers you gave in chat",
         "reason":"An agent relayed these answers from your chat.","createdAt":"2026-11-24T21:00:00.000Z",
         "buttons":{"confirm":"Confirm as mine","decline":"Not now"},
         "rows":[
          {"id":"m1:i3","title":"Q1 · Alice Example","quote":"that was Alice","detail":"Planning · 00:10",
           "action":{"kind":"play-meeting","label":"Play clip","meeting":"m1","fromSec":10,"toSec":14}},
          {"id":"m1:i9","title":"Q2 · Bob Example","quote":"Bob, yes","detail":"Planning · 03:25",
           "action":{"kind":"play-meeting","label":"Play clip","meeting":"m1","fromSec":205,"toSec":212}},
          {"id":"m2:i4","title":"Q3 · Carol Example",
           "quote":"Carol from the second minute on, and the voice after her is Dan Example, not Bob",
           "detail":"Retro · 41:02",
           "action":{"kind":"play-meeting","label":"Play clip","meeting":"m2","fromSec":2462,"toSec":2470}}]}
        """
        return try JSONDecoder().decode(RequestPresentParams.self, from: Data(json.utf8))
    }

    /// The window as the panel lays it out (`ApprovalPanelPresenter.present`), drawn in a window nobody sees: alpha 0,
    /// off the desktop, never ordered front or activated.
    private static func picture(of model: ApprovalDialogModel, appearance: NSAppearance.Name) throws -> CGImage {
        _ = NSApplication.shared
        let controller = NSHostingController(rootView: ApprovalDialogView(model: model)
            .background(Color(nsColor: .windowBackgroundColor)))
        controller.safeAreaRegions = []
        controller.sizingOptions = [.preferredContentSize]
        let size = controller.view.fittingSize
        let window = NSWindow(contentRect: CGRect(x: -10_000, y: -10_000, width: size.width, height: size.height),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.appearance = NSAppearance(named: appearance)
        window.contentViewController = controller
        window.order(.below, relativeTo: 0)
        defer {
            window.orderOut(nil)
            window.close()
        }
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        let view = controller.view
        view.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
        view.cacheDisplay(in: view.bounds, to: bitmap)
        return try XCTUnwrap(bitmap.cgImage)
    }

    /// Every row shows its who, its quote and its Play clip, and the answer words show, read back from the picture,
    /// so a layout defect of the check list fails here and not only in the live window. With
    /// REQUEST_PRESENT_SCREENSHOT_DIR set, the light and dark pictures are written there too.
    func testTheRelayedAnswersWindowShowsEveryRowWithItsPlayButton() throws {
        let fake = FakeActions()
        let panel = FakeRequestPanel()
        // The real time, so the picture counts down from the request's two minutes; the timeout never fires here.
        let clock = RequestClock(now: Date.init, after: { _, _ in {} })
        let presenter = RequestPresenter(panel: panel, clock: clock, activate: {}, actionContext: fake.context)
        presenter.enqueue(try Self.relayedForPicture()) { _ in }
        let model = try XCTUnwrap(panel.shown.last)
        while !fake.replies.isEmpty {
            fake.replies.removeFirst()(0, "{}", "")
        }
        XCTAssertEqual(model.checks.compactMap { $0.link?.enabled == true ? $0.link?.title : nil }, Array(repeating: "Play clip", count: 3))

        let folder = ProcessInfo.processInfo.environment["REQUEST_PRESENT_SCREENSHOT_DIR"]
        var text = ""
        for (name, appearance) in [("light", NSAppearance.Name.aqua), ("dark", .darkAqua)] where name == "light" || folder != nil {
            let image = try Self.picture(of: model, appearance: appearance)
            if name == "light" {
                let request = VNRecognizeTextRequest()
                request.recognitionLevel = .accurate
                request.usesLanguageCorrection = false
                try recognizeText(in: image, with: request)
                text = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: " ")
            }
            if let folder {
                let url = URL(fileURLWithPath: folder).appendingPathComponent("relayed-answers-\(name).png")
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try XCTUnwrap(NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])).write(to: url)
                print("shot \(url.path) \(image.width)x\(image.height)")
            }
        }
        for words in ["Alice Example", "Bob Example", "Carol Example", "Dan Example", "that was Alice", "Bob, yes",
                      "Carol from the second minute on", "Confirm as mine", "Not now"] {
            XCTAssertTrue(text.contains(words), "the picture shows \(words): \(text)")
        }
        XCTAssertGreaterThanOrEqual(text.components(separatedBy: "Play clip").count - 1, 3, "every row shows its Play clip: \(text)")
    }

    // MARK: A request that ends elsewhere (withdrawn by its caller, answered in another surface)

    func testARequestThatEndsElsewhereClosesItsWindowOrLeavesTheQueue() throws {
        let harness = try PresenterHarness()
        harness.enqueue("a")
        harness.enqueue("b")
        harness.enqueue("c")
        harness.presenter.end("b", reason: "withdrawn")
        XCTAssertEqual(harness.results.map(\.id), ["b"], "a queued request leaves the queue at once")
        XCTAssertEqual(harness.results.first?.status, .value3)
        XCTAssertEqual(harness.results.first?.reason, "withdrawn")
        harness.presenter.end("unknown", reason: "another request")
        XCTAssertEqual(harness.results.count, 1, "an id that is not here changes nothing")
        XCTAssertEqual(harness.panel.closes, 0)

        harness.presenter.end("a", reason: "withdrawn")
        XCTAssertEqual(harness.results.map(\.id), ["b", "a"])
        XCTAssertEqual(harness.results.map(\.status), [.value3, .value3])
        XCTAssertEqual(harness.panel.closes, 1, "the open window closes")
        XCTAssertEqual(harness.panel.shown.map(\.title), ["a", "c"], "the next one shows, and b never showed")
        harness.panel.shown[0].allow()
        XCTAssertEqual(harness.results.count, 2, "a click on the closed window answers nothing")
        harness.clock.advance(by: 200)
        XCTAssertEqual(harness.results.map(\.status), [.value3, .value3, .value4], "the next one keeps its own deadline")
        harness.presenter.end("c", reason: "late")
        XCTAssertEqual(harness.results.count, 3, "a request that already ended here is not answered twice")
        XCTAssertEqual(harness.idles, 1)
    }

    func testOnlyARequestThatNoLongerWaitsClosesItsWindow() throws {
        func change(state: String, status: String, reason: String?) throws -> RequestChangedEvent {
            let request = #"{"kind":"notice","id":"relayed:fixture","title":"Confirm the answer you gave","reason":"An agent relayed it.","createdAt":"2026-11-25T00:00:00.000Z"}"#
            let posted = #"{"type":"posted","at":"2026-11-25T00:00:00.000Z","request":"# + request + #","asker":null}"#
            let why = reason.map { "\"\($0)\"" } ?? "null"
            let json = #"{"id":"relayed:fixture","request":"# + request + #","state":""# + state + #"","events":["# + posted
                + #"],"outcome":{"id":"relayed:fixture","status":""# + status + #"","reason":"# + why + "}}"
            return try JSONDecoder().decode(RequestChangedEvent.self, from: Data(json.utf8))
        }
        XCTAssertNil(RequestPresenter.endedElsewhere(try change(state: "waiting", status: "pending", reason: nil)))
        XCTAssertEqual(
            RequestPresenter.endedElsewhere(try change(state: "withdrawn", status: "obsolete", reason: "Withdrawn by its caller.")),
            "This window closed without an answer, because the request ended elsewhere (withdrawn). Withdrawn by its caller.")
        XCTAssertEqual(
            RequestPresenter.endedElsewhere(try change(state: "done", status: "done", reason: nil)),
            "This window closed without an answer, because the request ended elsewhere (done).")
    }
}

@MainActor
private final class FakeRequestPanel: RequestPanel {
    var shown: [ApprovalDialogModel] = []
    var closes = 0
    func present(_ model: ApprovalDialogModel, reminders: Bool) { shown.append(model) }
    func close() { closes += 1 }
}

@MainActor
private final class ManualClock {
    var current = Date(timeIntervalSinceReferenceDate: 1_000_000)
    private var timers: [(at: Date, work: @MainActor () -> Void, id: Int)] = []
    private var cancelled: Set<Int> = []
    private var nextID = 0

    var clock: RequestClock {
        RequestClock(now: { MainActor.assumeIsolated { self.current } }, after: { seconds, work in
            MainActor.assumeIsolated {
                self.nextID += 1
                let id = self.nextID
                self.timers.append((self.current.addingTimeInterval(seconds), work, id))
                return { MainActor.assumeIsolated { _ = self.cancelled.insert(id) } }
            }
        })
    }

    func advance(by seconds: TimeInterval) {
        current = current.addingTimeInterval(seconds)
        while let index = timers.firstIndex(where: { $0.at <= current }) {
            let timer = timers.remove(at: index)
            if !cancelled.contains(timer.id) { timer.work() }
        }
    }
}

@MainActor
private final class PresenterHarness {
    let panel = FakeRequestPanel()
    let clock = ManualClock()
    let presenter: RequestPresenter
    var results: [RequestPresentResult] = []
    var idles = 0
    var busies = 0
    private let template: RequestPresentParams

    init(capacity: Int? = nil) throws {
        template = try RequestPresentTests.request()
        presenter = RequestPresenter(panel: panel, clock: clock.clock, capacity: capacity, activate: {})
        presenter.onIdle = { [unowned self] in idles += 1 }
        presenter.onBusy = { [unowned self] in busies += 1 }
    }

    func enqueue(_ id: String, seconds: Double = 120) {
        var params = template
        params.id = id
        params.title = id
        params.deadlineSeconds = seconds
        presenter.enqueue(params) { [unowned self] in results.append($0) }
    }
}

/// How deep checks nest: `InlineCheck` counts the calls on the stack while its own check runs.
@MainActor
private final class CheckDepth {
    var now = 0
    var deepest = 0
}

/// A button whose check answers inside its own `prepare` call, as an open-link button does.
@MainActor
private final class InlineCheck: RequestActionButton {
    let depth: CheckDepth
    var checked = false
    var changed: (() -> Void)?
    var willPlay: (() -> Void)?
    var link: ApprovalLink { ApprovalLink(title: "Open", symbol: "arrow.up.forward.square") {} }
    var footnote: String { "" }
    var problem: RequestActionProblem? { nil }

    init(_ depth: CheckDepth) {
        self.depth = depth
    }

    func prepare(_ done: @escaping @MainActor () -> Void) {
        depth.now += 1
        depth.deepest = max(depth.deepest, depth.now)
        checked = true
        done()
        depth.now -= 1
    }

    func close() {}
}
