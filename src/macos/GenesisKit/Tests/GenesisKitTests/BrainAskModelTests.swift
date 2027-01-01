import SwiftUI
import XCTest
@testable import GenesisKit
@testable import GenesisKitBase

extension FakeRPCPeer {
    /// Answers the client's handshake and then each call in order with its value, and gives back the parameters
    /// that went out.
    func serve(_ calls: [(method: String, value: [String: Any])]) -> Task<[[String: Any]], Error> {
        let calls = calls.map { (method: $0.method, value: try! JSONSerialization.data(withJSONObject: $0.value)) }
        return Task.detached { [self] in
            var seen = 0
            var answered: [[String: Any]] = []
            while answered.count < calls.count {
                let deadline = Date().addingTimeInterval(5)
                while received.count <= seen {
                    guard Date() < deadline else { throw BrainError("the client sent no further call") }
                    try await Task.sleep(for: .milliseconds(5))
                }
                let request = received[seen]
                seen += 1
                guard request["id"] != nil else { continue }
                let id = try XCTUnwrap(request["id"])
                let method = request["method"] as? String
                if method == "hello" || method == "subscribe" {
                    send(["jsonrpc": "2.0", "id": id, "result": [:]])
                    continue
                }
                let next = calls[answered.count]
                XCTAssertEqual(method, next.method)
                let value = try JSONSerialization.jsonObject(with: next.value)
                send(["jsonrpc": "2.0", "id": id,
                      "result": ["status": "ran", "via": "service", "skipped": [], "value": value]])
                answered.append(request["params"] as? [String: Any] ?? [:])
            }
            return answered
        }
    }
}

@MainActor
private final class FakeBrain: BrainSource {
    var asked: [String] = []
    var written = 0
    var rows = [BrainSourceRow(id: "mail", label: "Mail", reads: "your mail", on: false, models: false)]
    var refuses = false
    var made = 0
    var hold = false
    var release: CheckedContinuation<Void, Never>?
    var answerFails = false
    var uses: [(source: String, on: Bool?, models: Bool?)] = []
    var holdUse = false
    var releaseUse: CheckedContinuation<Void, Never>?
    var notesReads = 0
    var notesOff = false
    var closedLine: String?
    var enough = true
    var useFails = false
    var startFails = false

    private func found(_ question: String) -> BrainAnswers {
        BrainAnswers(question: question,
                     passages: [BrainPassage(n: 1, source: "work", title: question, text: "the crate ships Friday")])
    }

    func ask(_ question: String) async throws -> BrainAnswers {
        asked.append(question)
        if refuses { throw BrainError("No source is on.", fix: "Turn one on.") }
        if hold { hold = false; await withCheckedContinuation { release = $0 } }
        return found(question)
    }
    func answer(_ question: String) async throws -> (found: BrainAnswers, written: BrainWritten) {
        written += 1
        if hold { hold = false; await withCheckedContinuation { release = $0 } }
        if answerFails { throw BrainError("No subscription account can answer.") }
        return (found(question), BrainWritten(text: "Friday [1].", enough: enough, by: "a model", closed: closedLine))
    }
    func notes() async throws -> BrainNotes {
        notesReads += 1
        return BrainNotes(folder: made > 0 ? "/vault/Brain" : nil, notes: [], off: notesOff ? true : nil)
    }
    func sources() async throws -> [BrainSourceRow] { rows }
    func use(_ source: String, on: Bool?, models: Bool?) async throws -> BrainSourceRow {
        uses.append((source, on, models))
        if holdUse { holdUse = false; await withCheckedContinuation { releaseUse = $0 } }
        if useFails { throw BrainError("The switch did not move.") }
        var row = rows[0]
        row.on = on ?? row.on
        row.models = models ?? row.models
        rows[0] = row
        return row
    }
    func start() async throws {
        if startFails { throw BrainError("The folder could not be made.") }
        made += 1
    }
}

@MainActor
final class BrainAskModelTests: XCTestCase {
    func testThePageShowsThePassagesTheNotesAndTheSources() async throws {
        let source = FakeBrain()
        let model = BrainAskModel(source: source)
        model.question = "when does the crate ship"
        await model.ask()
        await model.writeAnswer()
        await model.loadSidebar()
        let page = HStack(alignment: .top, spacing: 0) {
            BrainSidebarView(model: model).frame(width: 260)
            BrainAskView(model: model)
        }
        let drawn = try WidgetInboxRender.draw(page, size: CGSize(width: 900, height: 520), name: "p18-ask")
            .joined(separator: "\n")
        for words in ["the crate ships Friday", "Friday [1].", "Make the notes", "Mail"] {
            XCTAssertTrue(drawn.contains(words), "\(words) is not on the page:\n\(drawn)")
        }
    }

    func testAskingReadsAndNothingIsWrittenUntilAClick() async {
        let source = FakeBrain()
        let model = BrainAskModel(source: source)
        model.question = "  when does the crate ship  "
        await model.ask()
        XCTAssertEqual(source.asked, ["when does the crate ship"])
        XCTAssertEqual(model.answers?.passages.count, 1)
        XCTAssertEqual(source.written, 0)
        XCTAssertNil(model.written)
        await model.writeAnswer()
        XCTAssertEqual(model.written?.text, "Friday [1].")
    }

    func testARefusalSaysWhatHelps() async {
        let source = FakeBrain()
        source.refuses = true
        let model = BrainAskModel(source: source)
        model.question = "crate"
        await model.ask()
        XCTAssertEqual(model.failure, "No source is on. Turn one on.")
        XCTAssertNil(model.answers)
        XCTAssertFalse(model.asking)
    }

    func testAClearedQuestionDropsItsLateAnswer() async {
        let source = FakeBrain()
        source.hold = true
        let model = BrainAskModel(source: source)
        model.question = "crate"
        let late = Task { await model.ask() }
        while source.release == nil { await Task.yield() }
        model.clear()
        source.release?.resume()
        await late.value
        XCTAssertNil(model.answers)
        XCTAssertFalse(model.asking)
    }

    func testAQuestionTypedOverARunningRequestDropsItAndItsWait() async {
        for writes in [false, true] {
            let source = FakeBrain()
            source.hold = true
            let model = BrainAskModel(source: source)
            model.question = "crate"
            let late = Task { if writes { await model.writeAnswer() } else { await model.ask() } }
            while source.release == nil { await Task.yield() }
            model.question = "crate "
            XCTAssertTrue(writes ? model.writing : model.asking, "the same words keep the request")
            model.question = "invoice"
            XCTAssertFalse(model.asking)
            XCTAssertFalse(model.writing)
            source.release?.resume()
            await late.value
            XCTAssertNil(model.answers)
            XCTAssertNil(model.written)
            XCTAssertTrue(model.canAsk)
        }
    }

    func testTryAgainRepeatsWhatFailed() async {
        let source = FakeBrain()
        source.answerFails = true
        let model = BrainAskModel(source: source)
        model.question = "crate"
        await model.writeAnswer()
        source.answerFails = false
        await model.retry()
        XCTAssertEqual(source.written, 2)
        XCTAssertTrue(source.asked.isEmpty)
        XCTAssertEqual(model.written?.text, "Friday [1].")

        source.refuses = true
        await model.ask()
        source.refuses = false
        await model.retry()
        XCTAssertEqual(source.asked.count, 2)
        XCTAssertEqual(source.written, 2)
    }

    func testTryAgainRepeatsTheSwitchAndTheNotesThatFailed() async {
        let source = FakeBrain()
        let model = BrainAskModel(source: source)
        await model.loadSidebar()
        source.useFails = true
        await model.set("mail", on: true)
        source.useFails = false
        await model.retrySources()
        XCTAssertEqual(source.uses.map(\.on), [true, true])
        XCTAssertNil(model.sourcesFailure)
        XCTAssertEqual(model.sources?.first?.on, true)

        source.startFails = true
        await model.makeNotes()
        XCTAssertNotNil(model.notesFailure)
        source.startFails = false
        await model.retryNotes()
        XCTAssertEqual(source.made, 1)
        XCTAssertNil(model.notesFailure)
    }

    func testAnAnswerThatIsNotCompleteSaysSo() async throws {
        let source = FakeBrain()
        source.enough = false
        let model = BrainAskModel(source: source)
        model.question = "crate"
        await model.writeAnswer()
        let drawn = try WidgetInboxRender.draw(BrainAskView(model: model), size: CGSize(width: 640, height: 420),
                                               name: "p18-partial").joined(separator: "\n")
        XCTAssertTrue(drawn.contains("do not answer the question in full"), drawn)
    }

    func testASwitchTakesWhatTheToolSaysAndTheNotesAreMade() async {
        let source = FakeBrain()
        let model = BrainAskModel(source: source)
        await model.loadSidebar()
        XCTAssertEqual(model.sources?.first?.on, false)
        await model.set("mail", on: true)
        XCTAssertEqual(model.sources?.first?.on, true)
        XCTAssertNil(model.notes?.folder)
        await model.makeNotes()
        XCTAssertEqual(model.notes?.folder, "/vault/Brain")
        XCTAssertFalse(model.makingNotes)
    }

    func testANewAnswerClearsTheOldOneAndAFailureLeavesNone() async {
        let source = FakeBrain()
        let model = BrainAskModel(source: source)
        model.question = "crate"
        await model.writeAnswer()
        XCTAssertEqual(model.written?.text, "Friday [1].")
        source.hold = true
        source.answerFails = true
        let next = Task { await model.writeAnswer() }
        while source.release == nil { await Task.yield() }
        XCTAssertNil(model.written, "the old answer stays while a new one is written")
        source.release?.resume()
        await next.value
        XCTAssertNil(model.written)
        XCTAssertEqual(model.answers?.question, "crate", "the passages of the same question stay")
        model.question = "another question"
        await model.writeAnswer()
        XCTAssertNil(model.written)
        XCTAssertNil(model.answers, "nothing of an older question stays beside the failure")
    }

    func testTheAnswerSaysWhatNoModelMayRead() async throws {
        let source = FakeBrain()
        source.closedLine = "No model may read 3 sources."
        let model = BrainAskModel(source: source)
        model.question = "crate"
        await model.writeAnswer()
        let drawn = try WidgetInboxRender.draw(BrainAskView(model: model), size: CGSize(width: 640, height: 420),
                                               name: "p18-closed").joined(separator: "\n")
        for words in ["No model may read 3 sources", "the crate ships Friday"] {
            XCTAssertTrue(drawn.contains(words), "\(words) is not on the page:\n\(drawn)")
        }
    }

    func testNotesThatAreOffAreAPlainLineWithASwitchAndNoFailure() async throws {
        let source = FakeBrain()
        source.notesOff = true
        let model = BrainAskModel(source: source)
        await model.loadSidebar()
        XCTAssertNil(model.notesFailure)
        let drawn = try WidgetInboxRender.draw(BrainSidebarView(model: model), size: CGSize(width: 280, height: 320),
                                               name: "p18-notes-off").joined(separator: "\n")
        XCTAssertTrue(drawn.contains("Your notes are off"), drawn)
        XCTAssertFalse(drawn.contains("Could not read"), drawn)
        XCTAssertFalse(drawn.contains("Make the notes"), drawn)
    }

    func testASecondClickOnASourceSwitchWaitsForTheFirst() async {
        let source = FakeBrain()
        source.holdUse = true
        let model = BrainAskModel(source: source)
        let first = Task { await model.set("mail", on: true) }
        while source.releaseUse == nil { await Task.yield() }
        XCTAssertEqual(model.pendingSources, ["mail"])
        await model.set("mail", on: false)
        source.releaseUse?.resume()
        await first.value
        XCTAssertEqual(source.uses.map(\.on), [true])
        XCTAssertTrue(model.pendingSources.isEmpty)
    }

    func testTheNotesAreReadAgainAfterTheirSwitchOnly() async {
        let source = FakeBrain()
        source.rows = [BrainSourceRow(id: "notes", label: "Your notes", reads: "four notes", on: true, models: true)]
        let model = BrainAskModel(source: source)
        await model.loadSidebar()
        let read = source.notesReads
        source.notesOff = true
        await model.set("notes", on: false)
        XCTAssertEqual(source.notesReads, read + 1)
        XCTAssertEqual(model.notes?.off, true)
        await model.set("mail", on: true)
        XCTAssertEqual(source.notesReads, read + 1)
    }

    func testEachSwitchOfASourceSendsItsOwnChange() async throws {
        let source = FakeBrain()
        let row = BrainSourceRow(id: "mail", label: "Mail", reads: "your mail", on: true, models: false)
        source.rows = [row]
        let page = BrainSidebarView(model: BrainAskModel(source: source))
        func sent(_ count: Int) async throws {
            for _ in 0..<100 where source.uses.count < count { try await Task.sleep(for: .milliseconds(10)) }
        }
        XCTAssertTrue(page.switchOn(row).wrappedValue)
        XCTAssertFalse(page.switchModels(row).wrappedValue)
        page.switchOn(row).wrappedValue = false
        try await sent(1)
        page.switchModels(row).wrappedValue = true
        try await sent(2)
        XCTAssertEqual(source.uses.map(\.on), [false, nil])
        XCTAssertEqual(source.uses.map(\.models), [nil, true])
    }

    func testTheLiveSourceSendsEachSwitchAsItself() async throws {
        let peer = FakeRPCPeer()
        try peer.start()
        defer { peer.stop() }
        let rpc = GenesisToolsRPC(path: peer.path, startService: {})
        defer { rpc.close() }
        let row: [String: Any] = ["id": "mail", "label": "Mail", "reads": "your mail", "on": true, "models": false,
                                  "said": NSNull()]
        let reply: [String: Any] = ["ok": true, "data": row]
        let sent = peer.serve([("brain.use", reply), ("brain.use", reply)])
        let source = LiveBrainSource(rpc: rpc)
        _ = try await source.use("mail", on: true, models: nil)
        _ = try await source.use("mail", on: nil, models: false)
        let params = try await sent.value
        XCTAssertEqual(params.map { $0["source"] as? String }, ["mail", "mail"])
        XCTAssertEqual(params[0]["on"] as? Bool, true)
        XCTAssertNil(params[0]["models"])
        XCTAssertEqual(params[1]["models"] as? Bool, false)
        XCTAssertNil(params[1]["on"])
    }

    func testAReplyIsReadOutOfTheActionOutcome() throws {
        struct Reply: Encodable { var ok: Bool; var data: [String]?; var error: String?; var fix: String? }
        struct Outcome: Encodable { var value: Reply }
        let good: [String] = try LiveBrainSource.read(Outcome(value: Reply(ok: true, data: ["a"])))
        XCTAssertEqual(good, ["a"])
        XCTAssertThrowsError(try LiveBrainSource.read(
            Outcome(value: Reply(ok: false, error: "Closed.", fix: "Open it."))) as [String]) {
            XCTAssertEqual($0 as? BrainError, BrainError("Closed.", fix: "Open it."))
        }
    }
}
