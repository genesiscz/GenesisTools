import WebKit
import XCTest
@testable import GenesisKit

/// Obsidian callouts (`> [!warning] Title`) are cut out before markdown-it
/// runs and pasted back over their placeholder paragraph. Runs the real page.
@MainActor
final class MarkdownCalloutRenderTests: XCTestCase {
    private final class Bridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var loaded: XCTestExpectation?
        func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {}
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded?.fulfill() }
    }

    private var web: WKWebView!
    private var bridge: Bridge!
    private var window: NSWindow!

    override func setUp() async throws {
        bridge = Bridge()
        let controller = WKUserContentController()
        controller.add(bridge, name: "bridge")
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.setURLSchemeHandler(MarkdownWebView.AssetSchemeHandler(), forURLScheme: MarkdownWebView.assetScheme)
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 800), configuration: config)
        web.navigationDelegate = bridge
        window = NSWindow(contentRect: web.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = web
        let loaded = expectation(description: "page loaded")
        bridge.loaded = loaded
        web.loadHTMLString(MarkdownWebView.template, baseURL: URL(string: "\(MarkdownWebView.assetScheme)://asset/"))
        await fulfillment(of: [loaded], timeout: 10)
    }

    override func tearDown() {
        window.contentView = nil
        window = nil
        web = nil
    }

    private func eval(_ js: String) async throws -> Any? {
        try await web.evaluateJavaScript(js)
    }

    func testExtractionFixtureRenderedHTML() async throws {
        let note = "# Fixture\n\n> [!warning] Read this\n> A **callout** with [[Other#Heading|a link]].\n\n- [ ] First task\n- [x] Second task\n\n## Repeated\n\n## Repeated\n\n\u{60}\u{60}\u{60}text\ncode <value>\n\u{60}\u{60}\u{60}\n"
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        let rendered = try await eval("document.getElementById('gn-article').innerHTML") as? String
        let html = try XCTUnwrap(rendered)
        // Captured from the inline page before C52; compare the complete rendered article byte for byte.
        let expected = #"""
<h1 data-line="0" data-line-end="1" id="fixture">Fixture<button type="button" class="gn-anchor" aria-label="Copy link to this heading"></button></h1>
<div class="markdown-alert markdown-alert-warning" data-callout="warning" data-line="2" data-line-end="3"><p class="markdown-alert-title"><svg class="markdown-alert-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"></path><path d="M12 9v4M12 17h.01"></path></svg><span>Read this</span></p><div class="markdown-alert-body"><p data-line="3" data-line-end="4">A <strong>callout</strong> with <a href="#" class="dd-wikilink" data-wikilink="Other#Heading">a link</a>.</p>
</div></div>
<ul data-line="5" data-line-end="8">
<li class="gn-task-item" data-line="5" data-line-end="6"><label class="gn-task-hit"><input type="checkbox" class="gn-task" data-task-line="5" data-task-text="First task" disabled="" aria-label="Mark done: First task"></label><span class="gn-task-text">First task</span></li>
<li class="gn-task-item gn-task-done" data-line="6" data-line-end="8"><label class="gn-task-hit"><input type="checkbox" class="gn-task" data-task-line="6" data-task-text="Second task" checked="" disabled="" aria-label="Mark done: Second task"></label><span class="gn-task-text">Second task</span></li>
</ul>
<h2 data-line="8" data-line-end="9" id="repeated">Repeated<button type="button" class="gn-anchor" aria-label="Copy link to this heading"></button></h2>
<h2 data-line="10" data-line-end="11" id="repeated-1">Repeated<button type="button" class="gn-anchor" aria-label="Copy link to this heading"></button></h2>
<pre data-line="12" data-line-end="15"><code class="hljs language-text">code &lt;value&gt;
</code></pre>
"""#
        XCTAssertEqual(Data(html.utf8), Data(expected.utf8))
    }

    /// Observed 2026-09-15 14:15: a note rendered "@@GNCALLOUT0@@" and
    /// "@@GNCALLOUT1@@" as plain text. The source-line sync had started
    /// stamping `data-line` on every paragraph, so the placeholder paragraph
    /// was `<p data-line="2">…</p>` and the literal `<p>` swap never matched.
    func testCalloutsAreRenderedAsAlertsAndTheirPlaceholdersNeverShow() async throws {
        let note = """
        # Title

        > [!warning] Verdict
        > One defect in **three** dialects.
        > Second line.

        > [!info] Ours?
        > No.

        ## After
        """
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        let text = try await eval("document.getElementById('gn-article').textContent") as? String ?? ""
        XCTAssertFalse(text.contains("@@GNCALLOUT"), "placeholder leaked into the page: \(text)")
        let alerts = try await eval("document.querySelectorAll('.markdown-alert').length") as? Int
        XCTAssertEqual(alerts, 2)
        let groups = try await eval(
            "Array.from(document.querySelectorAll('.markdown-alert')).map(function(a){return a.className})"
        ) as? [String]
        XCTAssertEqual(groups, ["markdown-alert markdown-alert-warning", "markdown-alert markdown-alert-info"])
        let titles = try await eval(
            "Array.from(document.querySelectorAll('.markdown-alert-title span')).map(function(s){return s.textContent})"
        ) as? [String]
        XCTAssertEqual(titles, ["Verdict", "Ours?"])
        let body = try await eval("document.querySelector('.markdown-alert-body').innerHTML") as? String ?? ""
        XCTAssertTrue(body.contains("<strong>three</strong>"), "callout body is markdown: \(body)")
    }

    /// Cutting a four-line callout down to a one-line placeholder used to
    /// shift every later `data-line` up by three, so the source ↔ preview
    /// sync drifted after each callout.
    func testCalloutsKeepTheSourceLineNumbersOfWhatFollows() async throws {
        let note = """
        # Title

        > [!note] Three lines
        > a
        > b

        ## After
        """
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        let alertLine = try await eval("document.querySelector('.markdown-alert').getAttribute('data-line')") as? String
        XCTAssertEqual(alertLine, "2", "the callout carries the line of its own header")
        let headingLine = try await eval("document.querySelector('h2').getAttribute('data-line')") as? String
        XCTAssertEqual(headingLine, "6")
    }

    /// Observed 2026-10-13: a one-line callout with a numbered list right under it (no blank line) showed
    /// "@@GNCALLOUT14@@ 4. Is there…" as one paragraph. The placeholder had no blank line after it, so the
    /// list continued its paragraph and the swap never matched.
    func testACalloutRightAboveAListEndsWhereItsQuoteLinesEnd() async throws {
        let note = """
        # Questions

        > [!info] Answered: Q1 to Q3.
        4. Is there a mobile design?
        5. Should other failures stop the spinner?

        ## After
        """
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        let text = try await eval("document.getElementById('gn-article').textContent") as? String ?? ""
        XCTAssertFalse(text.contains("@@GNCALLOUT"), "placeholder leaked into the page: \(text)")
        let alerts = try await eval("document.querySelectorAll('.markdown-alert').length") as? Int
        XCTAssertEqual(alerts, 1)
        let items = try await eval("document.querySelectorAll('ol > li').length") as? Int
        XCTAssertEqual(items, 2, "the numbered lines are a list of their own")
        let start = try await eval("document.querySelector('ol').getAttribute('start')") as? String
        XCTAssertEqual(start, "4")
        let listLine = try await eval("document.querySelector('ol').getAttribute('data-line')") as? String
        XCTAssertEqual(listLine, "3", "the added blank line does not shift the source sync")
        let headingLine = try await eval("document.querySelector('h2').getAttribute('data-line')") as? String
        XCTAssertEqual(headingLine, "6")
    }

    /// Observed 2026-12-19: a note with a callout indented under each item of a numbered list showed
    /// "…text. @@GNCALLOUT1@@" in every item. Only callouts at the start of a line were cut out right: the indented
    /// placeholder continued the item's text, and the swap matched only a paragraph of its own.
    func testACalloutIndentedUnderAListItemRendersInsideThatItem() async throws {
        let note = """
        # Answers

        1. **First.** The question.
           > [!failure] Not answered
           > Nothing about it.
        2. **Second.** Another question.
           > [!success] Answered
           > - point a
           > - point b
        3. **Third.** No callout.
        Text right above a callout.
        > [!tip] Under a paragraph
        > tip body
        """
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        let text = try await eval("document.getElementById('gn-article').textContent") as? String ?? ""
        XCTAssertFalse(text.contains("@@GNCALLOUT"), "placeholder leaked into the page: \(text)")
        let inItems = try await eval("document.querySelectorAll('ol > li > .markdown-alert').length") as? Int
        XCTAssertEqual(inItems, 2, "each indented callout sits inside its list item")
        let items = try await eval("document.querySelectorAll('ol > li').length") as? Int
        XCTAssertEqual(items, 3)
        let loose = try await eval("document.querySelectorAll('ol > li > p').length") as? Int
        XCTAssertEqual(loose, 0, "the list stays tight")
        let alerts = try await eval("document.querySelectorAll('.markdown-alert').length") as? Int
        XCTAssertEqual(alerts, 3)
        let lines = try await eval(
            "Array.from(document.querySelectorAll('.markdown-alert')).map(function(a){return a.getAttribute('data-line')})"
        ) as? [String]
        XCTAssertEqual(lines, ["3", "6", "11"], "each callout names the line of its head")
        let bodyLine = try await eval(
            "document.querySelector('.markdown-alert-success .markdown-alert-body ul').getAttribute('data-line')"
        ) as? String
        XCTAssertEqual(bodyLine, "7", "a block in a callout names its own line in the note")
    }
}

/// `[[#Heading]]` (this note) and `[[Note#Heading]]` are links, not text.
@MainActor
final class MarkdownHeadingWikilinkRenderTests: XCTestCase {
    private final class Bridge: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        var loaded: XCTestExpectation?
        var posted: [[String: Any]] = []
        func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
            if let body = message.body as? [String: Any] { posted.append(body) }
        }
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { loaded?.fulfill() }
    }

    private var web: WKWebView!
    private var bridge: Bridge!
    private var window: NSWindow!

    override func setUp() async throws {
        bridge = Bridge()
        let controller = WKUserContentController()
        controller.add(bridge, name: "bridge")
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.setURLSchemeHandler(MarkdownWebView.AssetSchemeHandler(), forURLScheme: MarkdownWebView.assetScheme)
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 300), configuration: config)
        web.navigationDelegate = bridge
        window = NSWindow(contentRect: web.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = web
        let loaded = expectation(description: "page loaded")
        bridge.loaded = loaded
        web.loadHTMLString(MarkdownWebView.template, baseURL: URL(string: "\(MarkdownWebView.assetScheme)://asset/"))
        await fulfillment(of: [loaded], timeout: 10)
    }

    override func tearDown() {
        window.contentView = nil
        window = nil
        web = nil
    }

    private func eval(_ js: String) async throws -> Any? {
        try await web.evaluateJavaScript(js)
    }

    /// Observed 2026-09-15 14:21: "See [[#Not the auth cluster]]" rendered as
    /// the literal brackets, in a callout and in plain text alike, because
    /// the wikilink rule required a note name before the `#`.
    func testHeadingOnlyWikilinkIsALinkLabelledWithTheHeading() async throws {
        let note = "See [[#Not the auth cluster]] and [[Other#Part two|two]] and [[Plain]].\n\n> [!info] Q\n> Also [[#Not the auth cluster]].\n\n## Not the auth cluster\n\nbody"
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        let text = try await eval("document.getElementById('gn-article').textContent") as? String ?? ""
        XCTAssertFalse(text.contains("[["), "brackets leaked: \(text)")
        let links = try await eval(
            "Array.from(document.querySelectorAll('a.dd-wikilink')).map(function(a){return a.getAttribute('data-wikilink')+'|'+a.textContent})"
        ) as? [String]
        XCTAssertEqual(links, [
            "#Not the auth cluster|Not the auth cluster",
            "Other#Part two|two",
            "Plain|Plain",
            "#Not the auth cluster|Not the auth cluster",
        ])
        // The heading it points at exists under the slug the click will use.
        let target = try await eval("document.getElementById('not-the-auth-cluster') !== null") as? Bool
        XCTAssertEqual(target, true)
    }

    func testHeadingOnlyClickScrollsThePageInsteadOfAskingSwift() async throws {
        let filler = String(repeating: "line\n\n", count: 80)
        let note = "[[#Deep]]\n\n\(filler)## Deep\n\nend"
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString(note)))")
        // Smooth scrolling never settles in an off-screen view, so spy on the
        // jump the click must route to instead of measuring the offset.
        _ = try await eval("window.__jumped=null; window.gnScrollToSlug=function(s){window.__jumped=s}; true")
        _ = try await eval("document.querySelector('a.dd-wikilink').click(); true")
        let jumped = try await eval("window.__jumped") as? String
        XCTAssertEqual(jumped, "deep", "the click scrolls to the heading slug in-page")
        // Script messages arrive on a later main-queue turn; give them the
        // same window the positive case below needs.
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(bridge.posted.filter { $0["type"] as? String == "wikilink" }.isEmpty, "no wikilink message reached Swift")
        // A cross-note click still goes to Swift.
        _ = try await eval("window.gnRender(\(MarkdownWebView.jsString("[[Other#Part]]")))")
        _ = try await eval("document.querySelector('a.dd-wikilink').click(); true")
        for _ in 0..<20 where bridge.posted.last?["target"] as? String != "Other#Part" {
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertEqual(bridge.posted.last?["target"] as? String, "Other#Part")
    }
}
