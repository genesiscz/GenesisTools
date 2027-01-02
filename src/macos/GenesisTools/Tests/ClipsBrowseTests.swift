import XCTest
@testable import GenesisToolsClips

/// Choosing on a wall of clips the way files are chosen in the Finder, and the numbers of a site in words.
final class ClipsBrowseTests: XCTestCase {
    private let order = ["a", "b", "c", "d", "e", "f"]

    func testClickShiftAndCommandChoose() {
        var choice = BrowseChoice()
        choice.click("b", in: order, shift: false, command: false)
        choice.click("d", in: order, shift: true, command: false)
        XCTAssertEqual(choice.chosen, ["b", "c", "d"])
        choice.click("f", in: order, shift: false, command: true)
        choice.click("c", in: order, shift: false, command: true)
        XCTAssertEqual(choice.chosen, ["b", "d", "f"], "⌘ adds one and takes one away")
        choice.click("a", in: order, shift: false, command: false)
        XCTAssertEqual(choice.chosen, ["a"])
    }

    func testTheArrowsGoOverTheRowsAndShiftGrows() {
        var choice = BrowseChoice()
        choice.move(across: 1, down: 0, columns: 3, in: order, shift: false)
        XCTAssertEqual(choice.chosen, ["a"], "the first arrow takes the first")
        choice.move(across: 0, down: 1, columns: 3, in: order, shift: false)
        XCTAssertEqual(choice.chosen, ["d"])
        choice.move(across: 1, down: 0, columns: 3, in: order, shift: true)
        choice.move(across: 1, down: 0, columns: 3, in: order, shift: true)
        XCTAssertEqual(choice.chosen, ["d", "e", "f"])
        choice.selectAll(order)
        XCTAssertEqual(choice.chosen.count, 6)
        choice.clear()
        XCTAssertTrue(choice.chosen.isEmpty)
    }

    func testTheNumbersOfASite() {
        XCTAssertEqual(BrowseWords.length(72), "1:12")
        XCTAssertEqual(BrowseWords.length(3723), "1:02:03")
        XCTAssertEqual(BrowseWords.total(192), "3 min 12 s")
        XCTAssertEqual(BrowseWords.count(828_145), "828 k")
        XCTAssertEqual(BrowseWords.count(4200), "4,200", "as on every other page")
        XCTAssertTrue(BrowseWords.day("2026-12-28T12:07:00Z").hasSuffix(":07"), BrowseWords.day("2026-12-28T12:07:00Z"))
        XCTAssertEqual(BrowseWords.seconds("1:02:30"), 3750)
        XCTAssertNil(BrowseWords.seconds("1::2"))
        XCTAssertNil(BrowseWords.seconds("soon"))
    }
}
