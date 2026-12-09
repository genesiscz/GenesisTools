import SwiftUI
import WebKit
import XCTest
@testable import GenesisKit

/// Mermaid labels on the real page, in hidden windows that are never ordered front: mermaid sizes each box from the
/// label it measures, so a label drawn wider than it was measured is cut on the right.
@MainActor
final class MarkdownMermaidLabelWebTests: XCTestCase {
    private var window: NSWindow?
    private var coordinator: MarkdownWebView.Coordinator?

    override func tearDown() {
        close()
    }

    private func close() {
        window?.contentView = nil
        window = nil
        coordinator = nil
    }

    private static let extras = MarkdownWebView.PageExtras(headingAnchors: false, codeBlockBar: false, stickySection: false)

    /// Long labels with line breaks, on nodes and on edges: the shape that was cut.
    private static let note = """
    # Flow

    \u{60}\u{60}\u{60}mermaid
    flowchart TD
        A["Start"] -->|"GET /orders/history?sessionId"| B["OrderController → OrderHistoryService.recent<br/>only a customer with a user and a sessionId"]
        B -->|"async, 1 s limit"| C["loadOrderViewData (L1, COMMERCIAL)"]
        C --> D["config areas.l1.commercial =<br/>EXAMPLE_AREA_L1_COMMERCIAL<br/>(empty by default; test value 88)"]
        D -. "empty: no call, no banner" .-> E["Done"]
    \u{60}\u{60}\u{60}
    """

    /// A page driven by the app's own coordinator at a reading size, its diagram drawn.
    private func page(zoom: Double) async throws -> WKWebView {
        let view = MarkdownWebView(markdown: Self.note, scrollTarget: nil, highlightQuery: nil, highlightToken: 0,
                                   onWikilink: { _ in }, onActiveSection: { _ in }, pageExtras: Self.extras)
        let coordinator = MarkdownWebView.Coordinator(view)
        coordinator.lastMarkdown = view.markdown
        _ = coordinator.syncPageExtras()
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 1200, height: 900),
                            configuration: MarkdownWebView.configuration(for: coordinator))
        web.pageZoom = CGFloat(zoom)
        web.navigationDelegate = coordinator
        coordinator.web = web
        let window = NSWindow(contentRect: web.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = web
        web.loadHTMLString(MarkdownWebView.template, baseURL: URL(string: "\(MarkdownWebView.assetScheme)://asset/"))
        for _ in 0..<100 where !coordinator.ready {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertTrue(coordinator.ready)
        for _ in 0..<100 {
            let drawn = try await web.evaluateJavaScript("document.querySelectorAll('.mermaid svg').length") as? Int
            if (drawn ?? 0) > 0 { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        try await Task.sleep(nanoseconds: 300_000_000)
        self.window = window
        self.coordinator = coordinator
        return web
    }

    /// Each label as \`text|box width|drawn width\`, for the labels whose text is wider than their box.
    private func cutLabels(_ web: WKWebView) async throws -> [String] {
        try await web.evaluateJavaScript("""
        Array.from(document.querySelectorAll('.mermaid foreignObject')).filter(function(fo){
          var d = fo.firstElementChild; return d && d.scrollWidth > Number(fo.getAttribute('width')) + 1;
        }).map(function(fo){ return fo.textContent.slice(0, 30) + '|' + fo.getAttribute('width') + '|' + fo.firstElementChild.scrollWidth; })
        """) as? [String] ?? ["no answer"]
    }

    func testNoLabelIsCutAtAnyReadingSize() async throws {
        for zoom in MarkdownZoom.steps {
            let web = try await page(zoom: zoom)
            let labels = try await web.evaluateJavaScript("document.querySelectorAll('.mermaid foreignObject').length") as? Int
            XCTAssertGreaterThan(labels ?? 0, 5, "zoom \(zoom): the diagram was not drawn")
            let cut = try await cutLabels(web)
            XCTAssertEqual(cut, [], "zoom \(zoom): labels cut on the right")
            close()
        }
    }
}
