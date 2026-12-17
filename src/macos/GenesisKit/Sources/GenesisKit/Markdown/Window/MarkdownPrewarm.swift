//
//  MarkdownPrewarm.swift
//  GenesisKit
//
//  The tab that ⌘W shows next, rendered before the reader asks for it. A moment after a switch settles, the note
//  that a close of the selected tab would show is drawn into a page nobody sees; when it is done the page goes to
//  `MarkdownWebKept`, and the close (or a click on that tab) takes it from there and shows it at once.
//
//  Measured on 2026-12-07 (24 vault tabs, Mac under load): ⌘W onto a note that was not kept waited 80 to 200 ms for
//  its render (380 ms for a 1.1 MB note); onto a kept page it waits 13 to 40 ms. Without this, only a tab the reader
//  left a moment ago is kept, and the tab ⌘W lands on is usually not one of those.
//
//  A tab the pointer rests on is drawn the same way (`tabHovered`): the click that follows finds its page.
//
//  The hidden page shows the note's text with this window's theme and width and has no verbs: its links, its scroll
//  and its section reach nobody. The real pane gives it its own when it takes the page. Its property controls are
//  drawn editable, as the pane draws them, so the page the pane takes needs no render to edit them.
//

import SwiftUI

@MainActor
final class MarkdownPrewarm: ObservableObject {
    /// The note being drawn out of sight; nil most of the time.
    @Published private(set) var doc: MarkdownDocument?
    private var generation = 0

    /// How long after a switch the next tab is drawn: after the switch's own work, before a reader who reads the
    /// tab's first lines closes it. With 0.6 s, a close 0.6 s after the last one still met a tab that was not drawn.
    static let delay: TimeInterval = 0.3

    /// How long the pointer rests on a tab before its note is drawn: longer than a pass over the tab bar.
    static let hoverDelay: TimeInterval = 0.12

    /// Asks again after every switch and close: `pick` names the note to draw (nil: none), a moment from now.
    func schedule(after delay: TimeInterval = MarkdownPrewarm.delay, _ pick: @escaping @MainActor () -> MarkdownDocument?) {
        generation += 1
        let ticket = generation
        if doc != nil { doc = nil }
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self, self.generation == ticket else { return }
            let next = pick()
            if next != nil { RenderProbe.hit("md.prewarm") }
            self.doc = next
        }
    }

    /// The hidden page has its text: it leaves, and `MarkdownWebKept` holds it.
    func finished(_ id: String) {
        guard doc?.id == id else { return }
        doc = nil
    }

    func cancel() {
        generation += 1
        if doc != nil { doc = nil }
    }
}

extension MarkdownDocumentsModel {
    /// The note a close of the selected tab would show, when drawing it ahead is worth it.
    func prewarmTarget() -> MarkdownDocument? {
        guard let selectedId, let position = docs.firstIndex(where: { $0.id == selectedId }), docs.count > 1 else { return nil }
        // `forceClose` shows the tab that moves into the closed one's place, or the one before the last.
        return prewarmable(position + 1 < docs.count ? docs[position + 1] : docs[position - 1])
    }

    /// `doc` when drawing it ahead is worth it: the setting is on, the web renderer has a page on screen, the tab is
    /// open and not the one showing, a text file of a sane size, and no page is kept for it yet.
    func prewarmable(_ doc: MarkdownDocument) -> MarkdownDocument? {
        guard configuration.prewarmNextTab, configuration.keptPages > 0, MarkdownWebKept.enabled,
              renderer == .web, mode == .preview || mode == .split,
              doc.id != selectedId, docs.contains(where: { $0.id == doc.id }),
              !doc.missing, !doc.binary, doc.byteSize <= 4_000_000
        else { return nil }
        let native = DocumentPreview.presentation(for: doc.url) == .markdown
        guard !MarkdownWebKept.shared.has(keptPageKey(for: doc, native: native)) else { return nil }
        return doc
    }

    /// The pointer came to rest on a tab, or left it. A tab it rests on is usually clicked next, and a click on a
    /// tab that was never drawn waited for its render (75 ms for a 23 KB note, 300 ms for 1.1 MB, 2026-12-07). When
    /// the pointer leaves, the tab that ⌘W shows next has its turn again.
    func tabHovered(_ doc: MarkdownDocument, _ inside: Bool) {
        if inside {
            guard doc.id != selectedId else { return }
            prewarm.schedule(after: MarkdownPrewarm.hoverDelay) { [weak self, weak doc] in doc.flatMap { self?.prewarmable($0) } }
        } else {
            prewarm.schedule { [weak self] in self?.prewarmTarget() }
        }
    }
}

/// The hidden page of `MarkdownPrewarm`, behind the pane and of its size, so the page lays out at the width it
/// will show at.
struct MarkdownPrewarmHost: View {
    @ObservedObject var prewarm: MarkdownPrewarm
    let model: MarkdownDocumentsModel

    var body: some View {
        if let doc = prewarm.doc {
            MarkdownPrewarmPage(doc: doc, model: model)
                .environment(\.genRenderReady, GenRenderReady(token: "prewarm-\(doc.id)") { [weak prewarm] in
                    // One turn later: the signal comes from inside the page's own update.
                    DispatchQueue.main.async { prewarm?.finished(doc.id) }
                })
                .id(doc.id)
                .opacity(0)
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
    }
}

private struct MarkdownPrewarmPage: View {
    let doc: MarkdownDocument
    let model: MarkdownDocumentsModel

    var body: some View {
        let _ = RenderProbe.hit("md.prewarmPage")
        // What decides the page's text and layout is the pane's own (`MarkdownDocumentPane.previewView`): a
        // difference only costs the render this was meant to save, because the pane's update sends what differs.
        let native = DocumentPreview.presentation(for: doc.url) == .markdown
        let text = doc.displayText
        MarkdownWebView(
            markdown: native ? text : DocumentPreview.markdown(for: doc.url, text: text),
            scrollTarget: nil,
            highlightQuery: nil,
            highlightToken: 0,
            onWikilink: { _ in },
            onActiveSection: { _ in },
            zoom: model.zoom,
            cssVariables: model.theme.cssVariables,
            articleWidth: model.mode == .split || model.articleWidth <= 0 ? nil : model.articleWidth,
            columnResizable: model.mode != .split,
            restoreScroll: model.scrollOffset(for: doc.id, pane: .preview),
            lineNumbers: !native && DocumentPreview.presentation(for: doc.url) != .table,
            propertyVocabulary: { MarkdownVaultSuggestions.shared.propertyVocabularyJSON() },
            // Never called: nobody reaches the hidden page. The pane that takes it brings its own.
            onProperties: { _ in },
            keepKey: model.keptPageKeyWhileOpen(for: doc, native: native),
            documentURL: doc.url,
            vaultRoot: GenesisKit.host?.markdownVaultRoot,
            tasks: .preview
        )
    }
}
