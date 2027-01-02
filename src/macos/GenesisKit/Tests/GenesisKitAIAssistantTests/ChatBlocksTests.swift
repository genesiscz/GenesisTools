// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatAnswerTests.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatBlocksTests.swift
//
//  The parts of the app's tests of answers and of the frame that need no desk and no app.
//

import Foundation
import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatBlocksTests: XCTestCase {
    private func text(_ spans: [ChatSpan]) -> String { spans.map(\.text).joined() }

    /// Every span says where it stands in the answer, so the check of the sentences can be laid over it.
    private func assertOffsets(_ spans: [ChatSpan], in answer: String, file: StaticString = #filePath,
                               line: UInt = #line) {
        let characters = Array(answer)
        for span in spans where span.citation == nil && span.text != "\n" {
            let end = span.offset + span.text.count
            XCTAssertTrue(end <= characters.count && String(characters[span.offset..<end]) == span.text,
                          "\(span.text) at \(span.offset)", file: file, line: line)
        }
    }

    func testATableHasAHeaderRowsAndNumbersAtTheRight() throws {
        let answer = """
        Totals:
        | Item | Due | Total |
        |---|:-:|---|
        | Paper | Friday | 4,200 Kč |
        | Ink `a|b` | Monday | 310 [1] |

        After.
        """
        let blocks = ChatMarkup.blocks(answer, sources: [1])
        XCTAssertEqual(blocks.count, 3)
        guard case .table(let table) = blocks[1] else { return XCTFail("\(blocks)") }
        XCTAssertEqual(table.header.map(text), ["Item", "Due", "Total"])
        XCTAssertEqual(table.rows.map { $0.map(text) },
                       [["Paper", "Friday", "4,200 Kč"], ["Ink a|b", "Monday", "310 [1]"]])
        XCTAssertEqual(table.alignments, [.leading, .center, .trailing])
        XCTAssertEqual(table.rows[1][2].compactMap(\.citation), [1])
        assertOffsets(table.header.flatMap { $0 } + table.rows.flatMap { $0.flatMap { $0 } }, in: answer)
    }

    func testALineWithAPipeAndNoRuleUnderItIsNoTable() {
        let blocks = ChatMarkup.blocks("ls | grep x\nsecond", sources: [])
        guard blocks.count == 1, case .paragraph = blocks[0] else { return XCTFail("\(blocks)") }
    }

    func testAShortRowIsFilled() throws {
        guard case .table(let table) = ChatMarkup.blocks("| a | b |\n|--|--|\n| 1 |", sources: []).first
        else { return XCTFail("no table") }
        XCTAssertEqual(table.rows.first?.map(text), ["1", ""])
    }

    func testListsNestByTheirIndent() {
        let answer = "- one\n  - two\n      - three\n  - four\n- five\n  its second line\n\n1. six"
        let items: [(String, Int, String)] = ChatMarkup.blocks(answer, sources: []).compactMap {
            if case .item(let marker, let level, let spans) = $0 { (marker, level, text(spans)) } else { nil }
        }
        XCTAssertEqual(items.map(\.1), [0, 1, 2, 1, 0, 0])
        XCTAssertEqual(items.map(\.0), ["•", "•", "•", "•", "•", "1."])
        XCTAssertEqual(items[4].2, "five\nits second line")
    }

    func testItalicBoldQuoteRuleAndLanguage() {
        let answer = "*slow* and **very _slow_** but file_name_2 and 2 * 3 * 4\n> said\n> more\n---\n```sql\nSELECT 1\n```"
        let blocks = ChatMarkup.blocks(answer, sources: [])
        XCTAssertEqual(blocks.count, 4)
        guard case .paragraph(let spans) = blocks[0], case .quote(let quote) = blocks[1], case .rule = blocks[2],
              case .code(let language, let code) = blocks[3] else { return XCTFail("\(blocks)") }
        XCTAssertEqual(spans.filter(\.isItalic).map(\.text), ["slow", "slow"])
        XCTAssertEqual(spans.filter { $0.isBold && $0.isItalic }.map(\.text), ["slow"])
        XCTAssertEqual(text(spans), "slow and very slow but file_name_2 and 2 * 3 * 4")
        XCTAssertEqual(text(quote), "said\nmore")
        XCTAssertEqual(language, "sql")
        XCTAssertEqual(text(code), "SELECT 1")
        assertOffsets(spans + quote + code, in: answer)
    }

    func testAnOpenFenceAndAHalfTableAreShownWhileTheyGrow() {
        guard case .code = ChatMarkup.blocks("```\nhalf", sources: []).first else { return XCTFail("code") }
        guard case .paragraph = ChatMarkup.blocks("| a | b |", sources: []).first else { return XCTFail("line") }
    }

    /// The decimal mark is the one of the Mac.
    private func number(_ value: Double) -> String { value.formatted(.number.precision(.fractionLength(1))) }

    func testDurations() {
        XCTAssertEqual(ChatWords.duration(0.42), "\(number(0.4)) s")
        XCTAssertEqual(ChatWords.duration(65), "1 min 5 s")
    }

    private func step(_ kind: ChatStep.Kind, found: [Int] = [], state: ChatStep.State = .done,
                      seconds: TimeInterval? = 0.4) -> ChatStep {
        ChatStep(id: "0", kind: kind, title: "Searched for invoice", found: found, state: state, began: Date(),
                 seconds: seconds)
    }

    func testTheWordsOfAStep() {
        let search = step(.lookup("search"), found: [1, 2, 3, 4])
        let time = "\(number(0.4)) s"
        XCTAssertEqual(ChatWords.stepMeta(search), "4 found · \(time)")
        XCTAssertEqual(ChatWords.stepSentence(search),
                       "Searched for invoice, 4 found, \(ChatWords.spokenDuration(0.4))")
        XCTAssertTrue(ChatWords.spokenDuration(0.4).hasSuffix("seconds"), ChatWords.spokenDuration(0.4))
        XCTAssertEqual(ChatWords.stepMeta(step(.lookup("day"))), "none found · \(time)")
        XCTAssertEqual(ChatWords.stepMeta(step(.thinking)), time)
        XCTAssertEqual(ChatWords.stepMeta(step(.lookup("search"), state: .working, seconds: nil)), "")
        XCTAssertTrue(ChatWords.stepSentence(step(.check, state: .failed)).contains("failed"))
    }

    func testWhichStepsAreOpen() {
        let done = step(.lookup("search")), failed = step(.check, state: .failed)
        XCTAssertTrue(ChatDetail.everything.isOpen(done, chosen: nil))
        XCTAssertFalse(ChatDetail.everything.isOpen(done, chosen: false))
        XCTAssertFalse(ChatDetail.steps.isOpen(done, chosen: nil))
        XCTAssertTrue(ChatDetail.steps.isOpen(done, chosen: true))
        XCTAssertTrue(ChatDetail.steps.isOpen(failed, chosen: nil))
        XCTAssertFalse(ChatDetail.answers.showsSteps)
        XCTAssertEqual(ChatDetail.allCases.map(\.title), ["Everything", "Steps", "Answers"])
    }

    func testLongTextIsCutAt200Lines() {
        let long = (1...300).map(String.init).joined(separator: "\n")
        XCTAssertEqual(ChatLongText.cut(long, showsAll: false).lines, 300)
        XCTAssertTrue(ChatLongText.cut(long, showsAll: false).shown.hasSuffix("\n200"))
        XCTAssertNil(ChatLongText.cut(long, showsAll: true).lines)
    }
}
