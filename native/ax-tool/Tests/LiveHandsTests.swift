import ApplicationServices
import SnapshotSupport
import XCTest
@testable import ax_tool

final class LiveHandsTests: XCTestCase {
    func testAMenuTitleIsFoundByItsWordsAndNeverGuessed() {
        let titles = ["New", "Export…", "Export as PDF…", "", "Uložit jako…"]
        XCTAssertEqual(matchTitle("Export…", in: titles), .found(1))
        XCTAssertEqual(matchTitle("export...", in: titles), .found(1))
        XCTAssertEqual(matchTitle("ulozit jako", in: titles), .found(4))
        XCTAssertEqual(matchTitle("Exp", in: titles), .missing)
        XCTAssertEqual(matchTitle("", in: titles), .missing)
        XCTAssertEqual(matchTitle("copy", in: ["Copy", "COPY"]), .several(2))
        XCTAssertEqual(matchTitle("Copy", in: ["Copy", "COPY"]), .found(0), "the same spelling wins")
    }

    func testAPressThatReturnsKeepsItsOwnAnswer() {
        var looks = 0
        XCTAssertEqual(pressWatching(perform: { .success }, opened: { looks += 1; return true }), .returned(.success))
        XCTAssertEqual(pressWatching(perform: { .invalidUIElement }, opened: { looks += 1; return true }), .returned(.invalidUIElement))
        XCTAssertEqual(looks, 0, "a new window says nothing about a press that answered")
    }

    func testADialogEndsTheWaitForAPressThatDoesNotReturn() {
        let closed = DispatchSemaphore(value: 0)
        let start = Date()
        let outcome = pressWatching(perform: { _ = closed.wait(timeout: .now() + 10); return .success }, patience: 0.02, slice: 0.01, limit: 5, opened: { true })
        XCTAssertEqual(outcome, .opened)
        XCTAssertLessThan(Date().timeIntervalSince(start), 2)
        closed.signal()
    }

    func testAPressThatNeitherReturnsNorOpensAWindowIsUncertain() {
        let closed = DispatchSemaphore(value: 0)
        XCTAssertEqual(pressWatching(perform: { _ = closed.wait(timeout: .now() + 10); return .success }, patience: 0.01, slice: 0.01, limit: 0.05,
                                     opened: { false }), .returned(.cannotComplete))
        closed.signal()
        XCTAssertEqual(pressWatching(perform: { .cannotComplete }, opened: { true }), .opened, "the AX timeout ran out inside a dialog")
    }

    func testAReactionNamesItsTextItsControlAndItsTime() throws {
        let request = try XCTUnwrap(ReactionRequest(["900", "--when", "Build failed", "--label", "Retry"]))
        XCTAssertEqual(request.milliseconds, 900)
        for argv in [[], ["0", "--when", "a", "--label", "b"], ["5001", "--when", "a", "--label", "b"], ["10", "--when", "a"],
                     ["10", "--when", " ", "--label", "b"], ["10", "--when", "a", "--role", "b"], ["10", "--when", "--label", "b", "c"]] {
            XCTAssertNil(ReactionRequest(argv), "\(argv)")
        }
    }

    func testAReactionWaitsForItsTextAndTakesTheExactName() throws {
        let request = try XCTUnwrap(ReactionRequest(["900", "--when", "failed", "--label", "Retry"]))
        func element(_ label: String, _ text: String = "") -> ReactionElement { ReactionElement(label: label, text: text, enabled: true) }
        XCTAssertFalse(request.isTriggered(by: element("Retry")))
        XCTAssertTrue(request.isTriggered(by: element("AXStaticText", "The build FAILED.")))
        XCTAssertEqual(request.targets(in: [element("Retry all"), element("retry"), element("Retry")]), [2])
        XCTAssertEqual(request.targets(in: [element("Retry all"), element("RETRY…")]), [1])
    }

    func testAMenuRequestIsAPathAndNothingElse() {
        XCTAssertEqual(MenuRequest(["--path", #"["File","Export…"]"#])?.press, false)
        XCTAssertEqual(MenuRequest(["--path", #"["File"]"#, "--press", "true"])?.press, true)
        for argv in [[], ["--path", "File"], ["--path", "[]"], ["--path", #"["File",""]"#], ["--path", #"["File"]"#, "--press", "yes"],
                     ["--path", #"["a","b","c","d","e","f","g"]"#]] {
            XCTAssertNil(MenuRequest(argv), "\(argv)")
        }
    }
}
