import XCTest
@testable import ax_tool

final class LiveStatusTests: XCTestCase {
    private let visible = CGRect(x: 100, y: 50, width: 1000, height: 700)

    func testTheWindowSitsInTheMiddleOfItsEdge() {
        let top = StatusLayout.frame(place: .top, visible: visible, taken: [])
        XCTAssertEqual(top.midX, visible.midX)
        XCTAssertEqual(top.maxY, visible.maxY - 8)
        XCTAssertEqual(StatusLayout.frame(place: .bottom, visible: visible, taken: []).minY, visible.minY + 8)
    }

    func testAWindowKeepsLookingForTheOnesThatMovedIntoItsPlace() {
        var looks = 0
        let timer = keepSettled(every: 0.01) { looks += 1 }
        defer { timer.invalidate() }
        let end = Date().addingTimeInterval(2)
        while looks < 5, Date() < end { RunLoop.current.run(until: Date().addingTimeInterval(0.01)) }
        XCTAssertGreaterThanOrEqual(looks, 5)
    }

    func testASecondRunDoesNotCoverTheStopButtonOfTheFirst() {
        for place in [StatusLayout.Place.top, .bottom] {
            let first = StatusLayout.frame(place: place, visible: visible, taken: [])
            let second = StatusLayout.frame(place: place, visible: visible, taken: [first])
            let third = StatusLayout.frame(place: place, visible: visible, taken: [first, second])
            XCTAssertFalse(first.intersects(second))
            XCTAssertFalse(third.intersects(first) || third.intersects(second))
            XCTAssertTrue(visible.contains(third))
        }
    }

    func testMoreRunsThanFitStayOnTheScreen() {
        let low = CGRect(x: 0, y: 0, width: 400, height: 60)
        let first = StatusLayout.frame(place: .top, visible: low, taken: [])
        XCTAssertEqual(StatusLayout.frame(place: .top, visible: low, taken: [first]), first)
    }

    func testALineIsOneShortLineOfText() {
        let long = String(repeating: "a", count: 400)
        let data = Data(#"{"title":"type \#(long)","detail":"one\n  two","mark":"busy"}"#.utf8)
        let line = StatusLine.read(data)
        XCTAssertEqual(line?.title.count, StatusLine.longest)
        XCTAssertEqual(line?.detail, "one two")
        XCTAssertNil(line?.lingerMs)
        XCTAssertNil(StatusLine.read(Data(#"{"title":"x","detail":"","mark":"shiny"}"#.utf8)))
    }

    func testTheYoungerOfTwoRunsThatStartedTogetherMovesAway() {
        for place in [StatusLayout.Place.top, .bottom] {
            let slot = StatusLayout.frame(place: place, visible: visible, taken: [])
            let second = StatusLayout.settle(slot, place: place, visible: visible, older: [slot])
            XCTAssertFalse(second.intersects(slot))
            XCTAssertTrue(visible.contains(second))
            XCTAssertEqual(StatusLayout.settle(second, place: place, visible: visible, older: [slot]), second)
            XCTAssertEqual(StatusLayout.settle(slot, place: place, visible: visible, older: []), slot)
        }
    }
}
