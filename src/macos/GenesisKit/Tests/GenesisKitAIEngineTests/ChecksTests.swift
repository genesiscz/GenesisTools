import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIEngine

final class ChecksTests: XCTestCase {
    /// The one that the prompt has too.
    private let mark = EngineWords().sourceMark

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Prague")!
        return calendar
    }

    /// A source of November 2026, at 14:03 of the day.
    private func source(_ id: String, _ title: String, _ text: String = "", kind: String = "page", day: Int = 18) -> SourceItem {
        let time = calendar.date(from: DateComponents(year: 2026, month: 11, day: day, hour: 14, minute: 3))!
        return SourceItem(ref: SourceRef(SourceKind(kind), id), time: time, title: title, text: text)
    }

    func testADateThatASourceCarriesOnlyAsItsTimeIsMarked() {
        let ticket = source("1", "Your booking", "Thursday 19 November 07:42 Elmsford 10:15 Port Alder")
        let question = "Which day does the train to Port Alder leave?"
        let seen = "The train to Port Alder leaves on Wednesday 18 November 2026 [1]."
        let named = "The train to Port Alder leaves on Thursday 19 November [1]."
        XCTAssertEqual(Citations.unverified(seen, sources: [1: ticket], totals: [], question: question, calendar: calendar).count, 1)
        XCTAssertEqual(Citations.unverified(named, sources: [1: ticket], totals: [], question: question, calendar: calendar), [])
    }

    func testANumberMovesOnlyWhenExactlyOneOtherSourceHasTheMostWords() {
        let sources = [1: source("1", "Garden plan"), 2: source("2", "Harbour ferry timetable"), 3: source("3", "Ferry prices")]
        XCTAssertEqual(Citations.corrected("The ferry timetable changed [1].", sources: sources),
                       "The ferry timetable changed [2].")
        XCTAssertEqual(Citations.corrected("The ferry changed [1].", sources: sources), "The ferry changed [1].")
    }

    func testTheRowsOfATableAreSkipped() {
        let sources = [1: source("1", "Garden plan"), 2: source("2", "Harbour ferry timetable")]
        let row = "| The ferry timetable [1] |"
        XCTAssertEqual(Citations.corrected(row, sources: sources), row)
        XCTAssertEqual(Citations.unverified("| 9999 rooms [1] |", sources: sources, totals: [], question: "", calendar: calendar), [])
    }

    func testAnUnknownNumberGoesWithTheSpaceBeforeIt() {
        XCTAssertEqual(Citations.keeping([1], in: "The gate opens [1] at dawn [7]."), "The gate opens [1] at dawn.")
    }

    func testATextIsACopyOnlyAbove160CharactersAndHalfOfItsLength() {
        let line = String(repeating: "lantern ", count: 20) + "end"
        let long = line + "\n" + line
        XCTAssertTrue(AnswerGuard.isCopied(long, from: long, mark: mark))
        let short = String(repeating: "lantern ", count: 19) + "end"
        XCTAssertFalse(AnswerGuard.isCopied(short, from: short, mark: mark), "155 characters are not above 160")
        let own = String(repeating: "meadow ", count: 60)
        XCTAssertFalse(AnswerGuard.isCopied(long + "\n" + own, from: long, mark: mark))
    }

    func testTheMarkOfTheAppIsUsedForCleaningAndForCopies() {
        let answer = "<own-block>\nThe gate opens at dawn."
        XCTAssertEqual(AnswerGuard.clean(answer, mark: "own-block"), "The gate opens at dawn.")
        XCTAssertEqual(AnswerGuard.clean(answer, mark: mark), answer)
        XCTAssertTrue(AnswerGuard.isCopied("<own-block>", from: "", mark: "own-block"))
        XCTAssertEqual(AnswerGuard.clean("<source-content>\nDawn.", mark: mark), "Dawn.")
    }

    func testAnAbbreviationALetterAndAShortNumberEndNoSentence() {
        for text in ["Ask Dr. Vesna about it.", "Ask J. Vesna about it.", "It is on 3. Ledna this year."] {
            XCTAssertEqual(Sentences.split(text), [text], text)
        }
        XCTAssertEqual(Sentences.split("The gate is open. Come in."), ["The gate is open.", "Come in."])
    }

    func testAnAnswerThatSaysItFoundNothingPasses() {
        let question = "What's the name of our gas supplier?"
        XCTAssertTrue(AnswerShape.name.isIn("There is nothing about it [1].", question: question, material: ""))
        XCTAssertFalse(AnswerShape.name.isIn("Heating is paid to the gas supplier [1].", question: question, material: ""))
    }

    func testSourcesOfTwoKindsAreReadInOneAnswer() {
        let page = source("1", "Acme offer", "The Acme offer is 4 200 CZK", kind: "page")
        let mail = source("1", "Acme delivery", "Acme delivery costs 950 CZK", kind: "mail")
        let both = SentenceCheck.Record([page, mail], calendar: calendar)
        XCTAssertNotNil(SentenceCheck.check("The Acme offer is 4 200 CZK.", record: both, question: ""))
        XCTAssertNotNil(SentenceCheck.check("The Acme delivery costs 950 CZK.", record: both, question: ""))
        XCTAssertNil(SentenceCheck.check("The Acme delivery costs 990 CZK.", record: both, question: ""))
        let text = "The Acme delivery costs 950 CZK [2]. The Acme delivery costs 990 CZK [2]."
        let marked = Citations.unverified(text, sources: [1: page, 2: mail], totals: [], question: "", calendar: calendar)
        XCTAssertEqual(marked.map { String(Array(text)[$0]) }, ["The Acme delivery costs 990 CZK [2]."])
    }
}
