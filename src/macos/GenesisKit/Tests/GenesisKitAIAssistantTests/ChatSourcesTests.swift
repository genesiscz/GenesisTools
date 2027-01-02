// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatSourcesTests.swift at 2027-01-02T01:04:36+01:00 at commit hash 07b62469e74d5081749d5ae5179b488246cf2efe
import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIAssistantComponents

final class ChatSourcesTests: XCTestCase {
    func testCitedSourcesComeFirstAndASingleOneIsLarge() {
        func source(_ number: Int, _ isCited: Bool) -> ChatSource {
            ChatSource(number: number, item: SourceItem(ref: SourceRef(SourceKind("page"), UUID()), time: Date(), title: nil, text: ""),
                       isCited: isCited)
        }
        let mixed = [source(1, false), source(2, true), source(3, false), source(4, true)]
        let first = ChatSourcesView.shown(of: mixed, showsAll: false)
        XCTAssertEqual(first.sources.map(\.number), [2, 4])
        XCTAssertFalse(first.large)
        XCTAssertTrue(ChatSourcesView.shown(of: Array(mixed.prefix(2)), showsAll: false).large)
        XCTAssertEqual(ChatSourcesView.shown(of: mixed, showsAll: true).sources.map(\.number), [2, 4, 1, 3])
        let many = (1...9).map { source($0, false) }
        XCTAssertEqual(ChatSourcesView.shown(of: many, showsAll: false).sources.count, 6)
        XCTAssertFalse(ChatSourcesView.shown(of: many, showsAll: false).large)
        XCTAssertEqual(ChatSourcesView.shown(of: (1...9).map { source($0, true) }, showsAll: false).sources.count, 6,
                       "ten cited pictures push the answer out of view")
        XCTAssertFalse(ChatSourcesView.shown(of: Array(mixed.prefix(2)), showsAll: false, isShortAnswer: false).large)
    }

    func testAThingWithoutADateNamesItsPlaceAndNoTime() {
        func label(_ date: Date) -> String {
            let item = SourceItem(ref: SourceRef(SourceKind("note"), "1"), time: date, title: "Goals", text: "", place: "Notes")
            return AssistantWords.standard.sourceLabel(ChatSource(number: 1, item: item, isCited: false))
        }
        XCTAssertEqual(label(.distantPast), "Notes")
        XCTAssertTrue(label(Date()).hasPrefix("Notes, "), "control")
        XCTAssertEqual(AssistantWords.standard.sourceChip(.distantPast, "Notes"), "Notes")
    }

    /// The place of an answer has as many cards as the answer will show, so nothing jumps when it comes.
    func testThePlaceOfAnAnswerHasItsCardsAndItsLines() {
        func outline(characters: Int, sources: Int, cited: Int) -> ChatOutline {
            ChatOutline(id: UUID(), question: nil, characters: characters, sources: sources, cited: cited)
        }
        XCTAssertEqual(ChatGap.cards(of: outline(characters: 10, sources: 3, cited: 2)), 2)
        XCTAssertEqual(ChatGap.cards(of: outline(characters: 10, sources: 3, cited: 0)), 3)
        XCTAssertEqual(ChatGap.cards(of: outline(characters: 10, sources: 9, cited: 9)), ChatSourcesView.shownFirst)
        XCTAssertEqual(ChatGap.lines(for: 0), 1)
        XCTAssertEqual(ChatGap.lines(for: 96), 2)
        XCTAssertEqual(ChatGap.lines(for: 90_000), 12)
    }
}
