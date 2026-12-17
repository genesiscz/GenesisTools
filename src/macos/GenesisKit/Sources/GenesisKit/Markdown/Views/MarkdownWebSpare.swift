//
//  MarkdownWebSpare.swift
//  GenesisKit
//
//  One markdown page made in a quiet moment, so a pane that opens (a tab switch, Read or Source → Split) takes a page
//  whose scripts (markdown-it, highlight.js, mermaid) are already loaded instead of creating a web view on the click.
//  Creating one runs on the main thread (140 ms median, up to 1.2 s measured in the hub) and the new page stays blank
//  until the template has loaded. A page that leaves a pane can become the spare again (`recycle`): the pane's own
//  state (marks, line highlight, column width, scroll, magnification, drop handler) is cleared first, because a page
//  keeps that state until something clears it. The next spare is made once tab switching has been quiet for 1.5 s,
//  when none is waiting.
//

import AppKit
import WebKit

@MainActor
final class MarkdownWebSpare: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    static let shared = MarkdownWebSpare()

    struct Taken {
        let web: MarkdownDropWebView
        /// The page already said it is ready (or finished loading) before a pane took it.
        let ready: Bool
    }

    private var web: MarkdownDropWebView?
    private var media: MarkdownMediaRegistry?
    private var ready = false
    private var scheduled = false
    private var resetting: MarkdownDropWebView?
    /// Resets a page and reports when its JavaScript state is safe to reuse.
    typealias ResetPage = (MarkdownDropWebView, @escaping (Error?) -> Void) -> Void
    private let resetPage: ResetPage

    /// The reset completion is injectable so tests can hold it across a take or another recycle.
    /// Takes a pane's own state off a page: marks, the line highlight, the column width, the scroll, the theme.
    static let resetScript = "window.gnDiff([]);window.gnGitMarks([]);window.gnHighlightLines(null);window.gnWidth(null);window.scrollTo(0,0);"
        + "document.documentElement.removeAttribute('style');"

    /// The clock and the timer of `prepareSoon`, injectable so a test can step through a burst of tab switches.
    typealias Clock = () -> CFAbsoluteTime
    typealias After = (TimeInterval, @escaping @MainActor () -> Void) -> Void
    private let now: Clock
    private let after: After

    init(resetPage: @escaping ResetPage = { page, completion in
        page.evaluateJavaScript(MarkdownWebSpare.resetScript) { _, error in completion(error) }
    }, now: @escaping Clock = CFAbsoluteTimeGetCurrent, after: @escaping After = { delay, work in
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { MainActor.assumeIsolated { work() } }
    }) {
        self.resetPage = resetPage
        self.now = now
        self.after = after
        super.init()
    }

    /// Off in tests that count web views, and wherever a host does not want a page kept in memory.
    nonisolated(unsafe) static var enabled = true

    /// The spare, handed to `coordinator`: the page's messages and navigation go to it from now on, and it adopts the
    /// media registry the page's scheme handler was bound to. nil when no spare is ready to hand out.
    func take(for coordinator: MarkdownWebView.Coordinator) -> Taken? {
        guard Self.enabled, let web, let media, !web.isLoading || ready else {
            prepareSoon()
            return nil
        }
        self.web = nil
        self.media = nil
        touched()
        let controller = web.configuration.userContentController
        controller.removeScriptMessageHandler(forName: "bridge")
        controller.add(coordinator, name: "bridge")
        web.navigationDelegate = coordinator
        coordinator.media = media
        let taken = Taken(web: web, ready: ready)
        ready = false
        prepareSoon()
        return taken
    }

    /// A page that left the window becomes the spare when none is waiting: its scripts are loaded, so the next tab
    /// switch renders into it at once. Building a web view on the click was 8 of the 38 stalls over 500 ms on
    /// 2026-10-15 (580 to 1799 ms each, a burst of opened tabs). Its marks, line highlight and scroll go first; the
    /// next pane's render replaces the article before the window shows it (`GenRenderSwap` waits for that render).
    func recycle(_ page: MarkdownDropWebView, media: MarkdownMediaRegistry) {
        guard Self.enabled, web == nil, resetting == nil, !page.isLoading else { return }
        resetting = page
        page.removeFromSuperview()
        let controller = page.configuration.userContentController
        controller.removeScriptMessageHandler(forName: "bridge")
        page.navigationDelegate = nil
        page.onDropFiles = nil
        page.magnification = 1
        // What a pane sets only when it has one (a column width, marks, a line highlight, theme variables) must not
        // carry over. `gnTheme` only sets properties, and a host with no theme of its own never replaces them.
        resetPage(page) { [weak self] error in
            guard let self, self.resetting === page else { return }
            self.resetting = nil
            guard error == nil, Self.enabled else {
                self.prepareSoon()
                return
            }
            controller.add(self, name: "bridge")
            page.navigationDelegate = self
            self.web = page
            self.media = media
            self.ready = true
            self.recycled += 1
        }
    }

    /// Pages taken back by `recycle` (tests and the log read it).
    private(set) var recycled = 0

    /// Makes the next spare a moment from now, once.
    func prepareSoon(after delay: TimeInterval = 1.5) {
        prepareSoon(after: delay, quiet: delay)
    }

    /// The reader is still switching tabs: a web view made now runs on the main thread (35 ms and more) in the middle
    /// of the next switch. It waits until the switching has been quiet for `quiet`, the whole interval each time: a
    /// timer that fired early waits out the rest, and a switch meanwhile starts the interval again.
    private func prepareSoon(after wait: TimeInterval, quiet: TimeInterval) {
        guard Self.enabled, web == nil, resetting == nil, !scheduled else { return }
        scheduled = true
        after(wait) { [weak self] in
            guard let self else { return }
            self.scheduled = false
            let still = self.now() - self.lastUse
            if still < quiet {
                self.prepareSoon(after: quiet - still + 0.05, quiet: quiet)
                return
            }
            self.prepare()
        }
    }

    /// A pane took a page (the spare or a kept one) just now.
    func touched() {
        lastUse = now()
    }

    private var lastUse: CFAbsoluteTime = 0

    /// Pages made by `prepare` (tests read it).
    private(set) var made = 0

    private func prepare() {
        guard Self.enabled, web == nil, resetting == nil else { return }
        made += 1
        let media = MarkdownMediaRegistry()
        let controller = WKUserContentController()
        controller.add(self, name: "bridge")
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.setURLSchemeHandler(MarkdownWebView.AssetSchemeHandler(), forURLScheme: MarkdownWebView.assetScheme)
        config.setURLSchemeHandler(MarkdownMedia.SchemeHandler(registry: media), forURLScheme: MarkdownMedia.scheme)
        let web = MarkdownDropWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.registerForDraggedTypes(MarkdownDrop.draggedTypes)
        MarkdownWebView.prepare(web)
        ready = false
        self.web = web
        self.media = media
        web.loadHTMLString(MarkdownWebView.template, baseURL: URL(string: "\(MarkdownWebView.assetScheme)://asset/"))
    }

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let body = message.body as? [String: Any], body["type"] as? String == "ready" else { return }
        guard message.webView === web else { return }
        ready = true
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === web else { return }
        ready = true
    }

    /// A spare whose web process died is dropped; the next take builds a page the usual way and makes a new spare.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard webView === web else { return }
        web = nil
        media = nil
        ready = false
    }
}
