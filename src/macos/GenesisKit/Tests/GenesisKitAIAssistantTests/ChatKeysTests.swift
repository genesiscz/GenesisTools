import AppKit
@testable import GenesisKitAIAssistantComponents
import XCTest

@MainActor
final class ChatKeysTests: XCTestCase {
    private func action(_ command: Selector, shift: Bool = false, isEmpty: Bool = false, isListOpen: Bool = false,
                        hasNext: Bool = false) -> ChatKeyAction {
        ChatKeys.action(for: command, shift: shift, isEmpty: isEmpty, isListOpen: isListOpen, hasNext: hasNext)
    }

    func testReturnSendsAndShiftReturnIsANewLine() {
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:))), .send)
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:)), shift: true), .newline)
    }

    func testTheUpArrowRecallsOnlyInAnEmptyField() {
        XCTAssertEqual(action(#selector(NSResponder.moveUp(_:)), isEmpty: true), .recall)
        XCTAssertEqual(action(#selector(NSResponder.moveUp(_:))), .standard)
    }

    func testTabTakesTheNextQuestionOnlyFromAnEmptyField() {
        XCTAssertEqual(action(#selector(NSResponder.insertTab(_:)), isEmpty: true, hasNext: true), .takeNext)
        XCTAssertEqual(action(#selector(NSResponder.insertTab(_:)), hasNext: true), .nextControl)
        XCTAssertEqual(action(#selector(NSResponder.insertBacktab(_:))), .previousControl)
    }

    func testAnOpenListTakesTheKeysAndEscapeClosesItOnly() {
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:)), isListOpen: true), .listTake)
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:)), shift: true, isListOpen: true), .newline)
        XCTAssertEqual(action(#selector(NSResponder.moveUp(_:)), isListOpen: true), .listUp)
        XCTAssertEqual(action(#selector(NSResponder.moveDown(_:)), isListOpen: true), .listDown)
        XCTAssertEqual(action(#selector(NSResponder.cancelOperation(_:)), isListOpen: true), .listClose)
        XCTAssertEqual(action(#selector(NSResponder.cancelOperation(_:))), .stopOrClose)
    }
}
