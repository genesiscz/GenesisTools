// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Tests/AssistantBorderTests/WordRulesTests.swift at 2027-01-02T01:08:48+01:00 at commit hash b7fa52946deb98d340147d0b23c31e83871e1d0d
import XCTest
@testable import GenesisKitAIBorder

final class WordRulesTests: XCTestCase {
    private func words(_ text: String) -> [WordRules.Word] {
        text.split(separator: " ").map { WordRules.Word(String($0)) }
    }

    func testTheSecondReadingCutsEndingsAndDropsQuestionWords() {
        XCTAssertEqual(WordRules.exact(words("faktura elektřina")), #""faktura" "elektřina"*"#)
        XCTAssertEqual(WordRules.loose(words("faktura elektřina")), #""faktu"* "elektři"*"#)
        XCTAssertEqual(WordRules.loose(words("the invoice from Acme")), #""invoi"* "Acme"*"#)
        XCTAssertEqual(WordRules.loose(words("c++")), nil)
        XCTAssertEqual(WordRules.loose([WordRules.Word("blue icon", isPhrase: true)]), nil)
    }

    func testOneEdit() {
        for (typed, term) in [("certifcate", "certificate"), ("bokking", "booking"), ("dentsit", "dentist"),
                              ("colour", "color")] {
            XCTAssertTrue(WordRules.isOneEdit(typed, term), typed)
        }
        XCTAssertFalse(WordRules.isOneEdit("invoice", "invoice"))
        XCTAssertFalse(WordRules.isOneEdit("passport", "password1x"))
    }

    func testAnUnknownWordTakesTheTermsOneLetterAway() {
        let terms = ["certificate", "expired", "certain"]
        let expression = WordRules.corrected(words("certifcate expired"),
                                             hasTerm: { start in terms.contains { $0.hasPrefix(start) } },
                                             terms: { letter, _ in terms.filter { $0.first == letter } })
        XCTAssertEqual(expression, #"("certificate"*) AND "expir"*"#)
    }

    func testJoinedNumbersAndBrokenWords() {
        XCTAssertEqual(WordRules.joined("1 850 Kč and 21,500 and 87 400, version 2.4"), "1850 21500 87400")
        XCTAssertEqual(WordRules.joined("2 340,50"), "2340,50")
        XCTAssertEqual(WordRules.joined("+420 603 111 222"), "420603111222 603111222")
        XCTAssertEqual(WordRules.joined("elektři-\nny, and a well-known word"), "elektřiny")
    }
}
