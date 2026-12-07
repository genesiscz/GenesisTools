//
//  MarkdownWebKept.swift
//  GenesisKit
//
//  The pages of the notes the reader looked at last, kept whole after they leave the window. A tab switch back to one
//  of them (or ⌘W onto it) puts the same page in the window again: no markdown-it run, no layout, the scroll position
//  and the folds as they were. Measured on 2026-12-07 (24 vault tabs, Mac under load): a switch to a 23 KB note took
//  80 to 110 ms and to a 1.1 MB note 380 ms, nearly all of it the render of a page that had been drawn before. Without
//  this, a page that left the window became the spare (`MarkdownWebSpare`) and lost its article.
//
//  A kept page is the web view together with its coordinator: the coordinator knows what the page shows (the text,
//  the marks, the theme), so `updateNSView` sends only what changed while the page was away. A note that changed on
//  disk meanwhile renders again, as any page does.
//
//  Memory is the price: each kept page is a web process. `GenesisKitMarkdownConfiguration.keptPages` sets how many
//  stay (0 turns this off), the oldest goes first, and a page nobody came back to in ten minutes is let go.
//

import AppKit
import WebKit

@MainActor
final class MarkdownWebKept {
    static let shared = MarkdownWebKept()

    /// Off in tests that count web views or renders.
    nonisolated(unsafe) static var enabled = true

    /// A page nobody came back to is let go after this long. It also bounds how long a closed window's model lives
    /// on through a kept page's callbacks.
    static let maxAge: TimeInterval = 600

    struct Taken {
        let coordinator: MarkdownWebView.Coordinator
        let web: MarkdownDropWebView
    }

    private struct Entry {
        let key: String
        let coordinator: MarkdownWebView.Coordinator
        let web: MarkdownDropWebView
        let since: CFAbsoluteTime
    }

    /// Oldest first.
    private var entries: [Entry] = []
    private var sweepScheduled = false
    private let limit: @MainActor () -> Int
    private let spare: @MainActor () -> MarkdownWebSpare

    init(limit: @escaping @MainActor () -> Int = { GenesisKitMarkdownConfiguration.shared.keptPages },
         spare: @escaping @MainActor () -> MarkdownWebSpare = { .shared }) {
        self.limit = limit
        self.spare = spare
    }

    var count: Int { entries.count }

    /// Keeps a page that leaves the window. False when it cannot be kept (off, not ready, loading, a render still on
    /// its way): the caller hands it to the spare as before.
    func keep(_ key: String, coordinator: MarkdownWebView.Coordinator, web: MarkdownDropWebView) -> Bool {
        let limit = Self.enabled ? limit() : 0
        guard limit > 0, coordinator.ready, !coordinator.rendering, !web.isLoading else { return false }
        release { $0.key == key }
        web.removeFromSuperview()
        coordinator.park()
        entries.append(Entry(key: key, coordinator: coordinator, web: web, since: CFAbsoluteTimeGetCurrent()))
        while entries.count > limit {
            release(entries.removeFirst())
        }
        scheduleSweep()
        return true
    }

    /// The kept page of `key`, out of the store: it belongs to the pane that asked from now on.
    func take(_ key: String) -> Taken? {
        guard Self.enabled, let index = entries.firstIndex(where: { $0.key == key }) else { return nil }
        let entry = entries.remove(at: index)
        spare().touched()
        return Taken(coordinator: entry.coordinator, web: entry.web)
    }

    func has(_ key: String) -> Bool {
        entries.contains { $0.key == key }
    }

    /// No spare page waits and a pane needs one now: the oldest kept page is given up for it. Building a web view on
    /// the click costs more (35 to 180 ms of the main thread, 2026-12-07) than the page nobody came back to longest.
    /// The page's old marks, width and theme are cleared by a script that runs before anything the new pane sends.
    func reuseOldest(for coordinator: MarkdownWebView.Coordinator) -> MarkdownWebSpare.Taken? {
        guard Self.enabled, !entries.isEmpty else { return nil }
        let entry = entries.removeFirst()
        entry.coordinator.unpark()
        entry.coordinator.web = nil
        let web = entry.web
        let controller = web.configuration.userContentController
        controller.removeScriptMessageHandler(forName: "bridge")
        controller.add(coordinator, name: "bridge")
        web.navigationDelegate = coordinator
        web.magnification = 1
        coordinator.media = entry.coordinator.media
        web.evaluateJavaScript(MarkdownWebSpare.resetScript) { _, _ in }
        spare().touched()
        RenderProbe.hit("md.webView.reusedKept")
        return MarkdownWebSpare.Taken(web: web, ready: true)
    }

    /// The note closed, or its tab did: its page is of no use any more.
    func drop(prefix: String) {
        release { $0.key.hasPrefix(prefix) }
    }

    func dropAll() {
        release { _ in true }
    }

    /// A kept page whose web process ended: it has nothing left to show, so it is not offered again.
    func forget(_ coordinator: MarkdownWebView.Coordinator) {
        entries.removeAll { $0.coordinator === coordinator }
        coordinator.web = nil
    }

    private func release(where matches: (Entry) -> Bool) {
        let gone = entries.filter(matches)
        guard !gone.isEmpty else { return }
        entries.removeAll(where: matches)
        gone.forEach(release)
    }

    /// The page becomes the spare when none waits, as any page that leaves a pane.
    private func release(_ entry: Entry) {
        entry.coordinator.unpark()
        entry.coordinator.web = nil
        spare().recycle(entry.web, media: entry.coordinator.media)
    }

    private func scheduleSweep() {
        guard !sweepScheduled else { return }
        sweepScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.maxAge / 4) { [weak self] in
            guard let self else { return }
            self.sweepScheduled = false
            let oldest = CFAbsoluteTimeGetCurrent() - Self.maxAge
            self.release { $0.since < oldest }
            if !self.entries.isEmpty { self.scheduleSweep() }
        }
    }
}
