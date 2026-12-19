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

    private func store(limit: Int, spare: MarkdownWebSpare? = nil,
                       resetPage: MarkdownWebSpare.ResetPage? = { _, completion in completion(nil) }) -> MarkdownWebKept {
        let spare = spare ?? MarkdownWebSpare(resetPage: { _, completion in completion(nil) })
        return MarkdownWebKept(limit: { limit }, spare: { spare }, resetPage: resetPage)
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
    /// the click. It answers to the pane once its old state is cleared, as a recycled spare does.
    func testTheOldestKeptPageIsReusedWhenAPaneNeedsOne() throws {
        var finish: ((Error?) -> Void)?
        let kept = store(limit: 4, resetPage: { _, completion in finish = completion })
        let first = page()
        let second = page()
        let firstOwner = coordinator(for: first)
        XCTAssertTrue(kept.keep("a", coordinator: firstOwner, web: first))
        XCTAssertTrue(kept.keep("b", coordinator: coordinator(for: second), web: second))
        let pane = coordinator(for: page(), ready: false)
        let taken = kept.reuseOldest(for: pane)
        XCTAssertTrue(taken?.web === first)
        XCTAssertEqual(taken?.ready, false, "the pane waits for the reset")
        XCTAssertNil(first.navigationDelegate, "the old page reaches nobody while its state is cleared")
        XCTAssertTrue(pane.media === firstOwner.media, "with the media registry its scheme handler is bound to")
        XCTAssertFalse(firstOwner.parked)
        XCTAssertFalse(kept.has("a"))
        XCTAssertTrue(kept.has("b"))
        try XCTUnwrap(finish)(nil)
        XCTAssertTrue(first.navigationDelegate === pane, "the page answers to its new pane")
        XCTAssertTrue(pane.ready, "and the pane renders into it")
        XCTAssertNil(store(limit: 4).reuseOldest(for: pane), "nothing kept, nothing to reuse")
    }

    /// A reused page whose reset failed still holds the old note's state: it loads the template again, and the pane
    /// renders once the fresh page is ready.
    func testAReusedPageWhoseResetFailsLoadsAgain() throws {
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        var finish: ((Error?) -> Void)?
        let kept = store(limit: 4, resetPage: { _, completion in finish = completion })
        let old = page()
        XCTAssertTrue(kept.keep("a", coordinator: coordinator(for: old), web: old))
        let pane = coordinator(for: page(), ready: false)
        XCTAssertTrue(kept.reuseOldest(for: pane)?.web === old)
        let reloads = RenderProbe.snapshot()["md.webView.reusedKeptReload"] ?? 0
        try XCTUnwrap(finish)(NSError(domain: "reset-fixture", code: 1))
        XCTAssertEqual(RenderProbe.snapshot()["md.webView.reusedKeptReload"] ?? 0, reloads + 1)
        XCTAssertFalse(pane.ready, "nothing renders into the old state")
        XCTAssertTrue(old.navigationDelegate === pane, "the reload reports to the pane")
    }

    /// The setting lowered lets the oldest pages past it go at once, and 0 lets every one go.
    func testLoweringTheSettingLetsKeptPagesGoAtOnce() {
        let configuration = GenesisKitMarkdownConfiguration(defaults: UserDefaults(suiteName: "md-kept-limit-\(UUID().uuidString)")!)
        configuration.keptPages = 4
        let spare = MarkdownWebSpare(resetPage: { _, completion in completion(nil) })
        let kept = MarkdownWebKept(limit: { configuration.keptPages }, spare: { spare })
        kept.follow(configuration.$keptPages)
        let pages = [page(), page(), page()]
        for (index, key) in ["a", "b", "c"].enumerated() {
            XCTAssertTrue(kept.keep(key, coordinator: coordinator(for: pages[index]), web: pages[index]))
        }
        configuration.keptPages = 2
        XCTAssertEqual(kept.count, 2)
        XCTAssertFalse(kept.has("a"), "the oldest goes first")
        configuration.keptPages = 0
        XCTAssertEqual(kept.count, 0)
        XCTAssertNil(kept.take("c"), "0 keeps none, also of the pages kept before")
        XCTAssertNil(kept.reuseOldest(for: coordinator(for: page())))
    }
}
