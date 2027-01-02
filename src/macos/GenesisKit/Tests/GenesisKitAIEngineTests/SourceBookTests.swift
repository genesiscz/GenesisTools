// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Tests/AnswerKitTests/SourceBookTests.swift at 2027-01-02T01:04:36+01:00 at commit hash 07b62469e74d5081749d5ae5179b488246cf2efe
import GenesisKitAIBorder
import XCTest
@testable import GenesisKitAIEngine

final class SourceBookTests: XCTestCase {
    private func page(_ name: String) -> SourceRef { SourceRef(SourceKind("page"), name) }

    private func used(_ numbered: [(Int, SourceRef)]) -> [UsedSource] {
        numbered.map { UsedSource(number: $0.0, source: $0.1, time: Date(), isCited: true) }
    }

    func testASourceKeepsItsNumberAndANewOneGetsTheNext() {
        var book = SourceBook(used([(1, page("lamps")), (4, page("offer"))]))
        XCTAssertEqual(book.number(of: page("offer")), 4)
        XCTAssertEqual(book.number(of: page("harbour")), 5)
        XCTAssertEqual(book.number(of: page("harbour")), 5)
        XCTAssertEqual(book.source(numbered: 1), page("lamps"))
        XCTAssertNil(book.source(numbered: 2))
    }

    func testTheNumberOfARemovedAnswerIsNotGivenAgain() {
        var book = SourceBook(used([(1, page("lamps"))]), atLeast: 7)
        XCTAssertEqual(book.number(of: page("harbour")), 8)
    }

    func testTwoKindsWithOneIdAreTwoSources() {
        var book = SourceBook([UsedSource]())
        XCTAssertEqual(book.number(of: page("1")), 1)
        XCTAssertEqual(book.number(of: SourceRef(SourceKind("mail"), "1")), 2)
    }
}
