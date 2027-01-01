import SwiftUI
import XCTest
@testable import GenesisKit

@MainActor
private final class FakeBrain: BrainSource {
    var asked: [String] = []
    var written = 0
    var rows = [BrainSourceRow(id: "mail", label: "Mail", reads: "your mail", on: false, models: false)]
    var refuses = false
    var made = 0
    var hold = false
    var release: CheckedContinuation<Void, Never>?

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
        return (found(question), BrainWritten(text: "Friday [1].", by: "a model"))
    }
    func notes() async throws -> BrainNotes { BrainNotes(folder: made > 0 ? "/vault/Brain" : nil, notes: []) }
    func sources() async throws -> [BrainSourceRow] { rows }
    func use(_ source: String, on: Bool?, models: Bool?) async throws -> BrainSourceRow {
        var row = rows[0]
        row.on = on ?? row.on
        row.models = models ?? row.models
        rows[0] = row
        return row
    }
    func start() async throws { made += 1 }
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
