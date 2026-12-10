import AppKit
@testable import GenesisKit
import WebKit
import XCTest

/// `MarkdownWebKept`: the pages of the tabs the reader left last stay whole, so a switch back shows at once.
@MainActor
final class MarkdownWebKeptTests: XCTestCase {
    private func coordinator(for page: MarkdownDropWebView, ready: Bool = true) -> MarkdownWebView.Coordinator {
        let view = MarkdownWebView(
            markdown: "# Doc", scrollTarget: nil, highlightQuery: nil, highlightToken: 0,
            onWikilink: { _ in }, onActiveSection: { _ in }
        )
        let coordinator = MarkdownWebView.Coordinator(view)
        coordinator.web = page
        coordinator.ready = ready
        return coordinator
    }

    private func page() -> MarkdownDropWebView {
        MarkdownDropWebView(frame: .zero, configuration: WKWebViewConfiguration())
    }

    private func store(limit: Int, spare: MarkdownWebSpare? = nil) -> MarkdownWebKept {
        let spare = spare ?? MarkdownWebSpare(resetPage: { _, completion in completion(nil) })
        return MarkdownWebKept(limit: { limit }, spare: { spare })
    }

    func testAKeptPageComesBackWithTheCoordinatorThatKnowsIt() {
        let kept = store(limit: 2)
        let web = page()
        let owner = coordinator(for: web)
        XCTAssertTrue(kept.keep("a", coordinator: owner, web: web))
        XCTAssertTrue(owner.parked, "its messages are not the reader's while it is away")
        XCTAssertTrue(kept.has("a"))
        let taken = kept.take("a")
        XCTAssertTrue(taken?.coordinator === owner)
        XCTAssertTrue(taken?.web === web)
        XCTAssertFalse(kept.has("a"), "the page belongs to the pane that took it")
        owner.wake()
        XCTAssertFalse(owner.parked)
    }

    func testTheOldestPageLeavesPastTheLimitAndBecomesTheSpare() {
        let spare = MarkdownWebSpare(resetPage: { _, completion in completion(nil) })
        let kept = store(limit: 2, spare: spare)
        let pages = [page(), page(), page()]
        for (index, key) in ["a", "b", "c"].enumerated() {
            XCTAssertTrue(kept.keep(key, coordinator: coordinator(for: pages[index]), web: pages[index]))
        }
        XCTAssertFalse(kept.has("a"))
        XCTAssertTrue(kept.has("b"))
        XCTAssertTrue(kept.has("c"))
        XCTAssertEqual(kept.count, 2)
        XCTAssertEqual(spare.recycled, 1, "the page that left is the next spare")
    }

    func testAPageThatCannotShowItsNoteAtOnceIsNotKept() {
        let web = page()
        XCTAssertFalse(store(limit: 2).keep("a", coordinator: coordinator(for: web, ready: false), web: web), "not ready")
        XCTAssertFalse(store(limit: 0).keep("a", coordinator: coordinator(for: web), web: web), "the setting says none")
        MarkdownWebKept.enabled = false
        defer { MarkdownWebKept.enabled = true }
        XCTAssertFalse(store(limit: 2).keep("a", coordinator: coordinator(for: web), web: web), "switched off")
    }

    func testAClosedTabsPagesAreDropped() {
        let kept = store(limit: 4)
        let pages = [page(), page(), page()]
        for (index, key) in ["w/one/note", "w/one/file", "w/two/note"].enumerated() {
            XCTAssertTrue(kept.keep(key, coordinator: coordinator(for: pages[index]), web: pages[index]))
        }
        kept.drop(prefix: "w/one/")
        XCTAssertFalse(kept.has("w/one/note"))
        XCTAssertFalse(kept.has("w/one/file"))
        XCTAssertTrue(kept.has("w/two/note"))
    }

    /// No spare waits: the page nobody came back to longest is handed to the pane instead of a web view built on
    /// the click.
    func testTheOldestKeptPageIsReusedWhenAPaneNeedsOne() {
        let kept = store(limit: 4)
        let first = page()
        let second = page()
        let firstOwner = coordinator(for: first)
        XCTAssertTrue(kept.keep("a", coordinator: firstOwner, web: first))
        XCTAssertTrue(kept.keep("b", coordinator: coordinator(for: second), web: second))
        let pane = coordinator(for: page())
        let taken = kept.reuseOldest(for: pane)
        XCTAssertTrue(taken?.web === first)
        XCTAssertEqual(taken?.ready, true, "its scripts are loaded")
        XCTAssertTrue(first.navigationDelegate === pane, "the page answers to its new pane")
        XCTAssertTrue(pane.media === firstOwner.media, "with the media registry its scheme handler is bound to")
        XCTAssertFalse(firstOwner.parked)
        XCTAssertFalse(kept.has("a"))
        XCTAssertTrue(kept.has("b"))
        XCTAssertNil(store(limit: 4).reuseOldest(for: pane), "nothing kept, nothing to reuse")
    }
}
