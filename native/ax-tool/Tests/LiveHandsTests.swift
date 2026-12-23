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

    func testAReactionPressesOnlyTheControlThatTheCallerChecked() throws {
        let plain = try XCTUnwrap(ReactionRequest(["900", "--when", "Ready", "--label", "OK", "--role", "AXButton"]))
        let marked = try XCTUnwrap(ReactionRequest(["900", "--when", "Ready", "--label", "OK", "--role", "AXButton",
                                                    "--identifier", "keep"]))
        func element(_ role: String, _ identifier: String) -> ReactionElement {
            ReactionElement(label: "OK", text: "", enabled: true, role: role, identifier: identifier)
        }
        let all = [element("AXButton", "deleteAccount"), element("AXLink", ""), element("AXButton", ""), element("AXButton", "keep")]
        XCTAssertEqual(plain.targets(in: all), [2])
        XCTAssertEqual(marked.targets(in: all), [3])
        XCTAssertNil(ReactionRequest(["900", "--when", "Ready", "--label", "OK", "--identifier", "keep"]))
    }

    func testAControlThatWasReplacedDuringTheWaitIsNotPressed() throws {
        let argv = ["900", "--when", "Ready", "--label", "OK", "--role", "AXButton", "--element", "4"]
        let request = try XCTUnwrap(ReactionRequest(argv))
        XCTAssertEqual(request.element, 4)
        func ok(checked: Bool) -> ReactionElement {
            ReactionElement(label: "OK", text: "", enabled: true, role: "AXButton", isChecked: checked)
        }
        let ready = ReactionElement(label: "", text: "Ready", enabled: false, role: "AXStaticText", isChecked: false)
        XCTAssertEqual(request.choose(in: [ok(checked: true)]) { _ in true }, .wait)
        XCTAssertEqual(request.choose(in: [ready, ok(checked: true)]) { _ in true }, .press(1))
        XCTAssertEqual(request.choose(in: [ready, ok(checked: false)]) { _ in true }, .replaced)
        XCTAssertEqual(request.choose(in: [ready, ok(checked: true), ok(checked: false)]) { _ in true }, .several(2))
        XCTAssertEqual(request.choose(in: [ready, ok(checked: true)]) { _ in false }, .wait)
        for bad in ["-1", "x"] {
            XCTAssertNil(ReactionRequest(argv.dropLast() + [bad]), bad)
        }
        XCTAssertNil(ReactionRequest(["900", "--when", "Ready", "--label", "OK", "--element", "4"]), "an element without its role")
    }

    func testAMenuRequestIsAPathAndNothingElse() {
        XCTAssertEqual(MenuRequest(["--path", #"["File","Export…"]"#])?.press, false)
        XCTAssertEqual(MenuRequest(["--path", #"["File"]"#, "--press", "true"])?.press, true)
        for argv in [[], ["--path", "File"], ["--path", "[]"], ["--path", #"["File",""]"#], ["--path", #"["File"]"#, "--press", "yes"],
                     ["--path", #"["a","b","c","d","e","f","g"]"#]] {
            XCTAssertNil(MenuRequest(argv), "\(argv)")
        }
    }

    func testTheExactMenuItemWinsOverOneThatOnlyComparesTheSame() {
        let items = ["Éxport…", "Export", "export..."]
        XCTAssertEqual(exactFirst(items, named: "Export") { $0 }, ["Export"])
        XCTAssertEqual(exactFirst(items, named: "EXPORT") { $0 }, items)
        XCTAssertEqual(exactFirst(["Copy", "Copy"], named: "Copy") { $0 }.count, 2, "two exact items stay ambiguous")
    }

    func testAControlOutsideEveryDisplayIsNotOnView() {
        let displays = [CGRect(x: 0, y: 0, width: 1000, height: 800)]
        XCTAssertFalse(isOnView(CGRect(x: -300, y: 10, width: 100, height: 20), clip: .infinite, displays: displays))
        XCTAssertTrue(isOnView(CGRect(x: -50, y: 10, width: 100, height: 20), clip: .infinite, displays: displays))
    }

    func testALabelCountsOnlyWhenAllOfItIsInView() {
        let area = CGRect(x: 0, y: 0, width: 200, height: 100)
        let displays = [CGRect(x: 0, y: 0, width: 100, height: 800), CGRect(x: 100, y: 0, width: 900, height: 800)]
        let cut = CGRect(x: 10, y: 80, width: 80, height: 40)
        XCTAssertFalse(isReadable(role: "AXStaticText", frame: cut, clip: area, displays: displays), "the second line is scrolled out")
        XCTAssertTrue(isReadable(role: "AXButton", frame: cut, clip: area, displays: displays))
        XCTAssertTrue(isReadable(role: "AXStaticText", frame: CGRect(x: 60, y: 80.4, width: 80, height: 20), clip: area, displays: displays))
        XCTAssertFalse(isReadable(role: "AXStaticText", frame: CGRect(x: -40, y: 10, width: 80, height: 20), clip: .infinite, displays: displays))
    }

    func testAStoppedCaptureIsNotAPictureWithoutTheObject() {
        let frames = LiveFrames(wake: LiveNotifications(pid: getpid(), window: AXUIElementCreateApplication(getpid()), id: 0))
        XCTAssertEqual(frames.recent()?.count, 0)
        frames.captureStopped()
        XCTAssertNil(frames.recent())
    }

    func testAReactionSeesNothingThatIsOffTheView() throws {
        let area = reactionClip(.infinite, role: "AXScrollArea", frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        XCTAssertTrue(isOnView(CGRect(x: 10, y: 90, width: 20, height: 20), clip: area))
        XCTAssertFalse(isOnView(CGRect(x: 10, y: 140, width: 20, height: 20), clip: area), "scrolled out")
        XCTAssertFalse(isOnView(CGRect(x: 10, y: 10, width: 0, height: 20), clip: area))
        XCTAssertFalse(isOnView(nil, clip: .infinite))
        let unknown = reactionClip(reactionClip(.infinite, role: "AXScrollArea", frame: nil), role: "AXScrollArea",
                                   frame: CGRect(x: 0, y: 0, width: 100, height: 100))
        XCTAssertFalse(isOnView(CGRect(x: 10, y: 10, width: 20, height: 20), clip: unknown), "a scroll area without a place")
        XCTAssertTrue(isOnView(CGRect(x: -500, y: 900, width: 20, height: 20), clip: reactionClip(.infinite, role: "AXGroup", frame: .zero)))

        let request = try XCTUnwrap(ReactionRequest(["900", "--when", "Ready", "--label", "Continue"]))
        let hidden = ReactionElement(label: "AXStaticText", text: "Ready", enabled: false, onView: false)
        XCTAssertFalse(request.isTriggered(by: hidden))
        let offscreen = ReactionElement(label: "Continue", text: "", enabled: true, onView: false)
        let shown = ReactionElement(label: "CONTINUE", text: "", enabled: true)
        XCTAssertEqual(request.targets(in: [offscreen, shown]), [1])
    }
}
