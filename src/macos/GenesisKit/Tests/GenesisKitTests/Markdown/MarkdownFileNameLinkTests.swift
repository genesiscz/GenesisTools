import AppKit
import WebKit
import XCTest
@testable import GenesisKit

/// A bare file name in prose (`UpgradePlan.md line 72 reads …`) is no web address, although linkify reads `.md`,
/// `.sh` and `.py` as country domains. It links only when the file exists for this note, and then opens it like a
/// relative link (Martin, 2026-11-01: "try if it stats the file in that folder … and if it doesnt then do not link it
/// at all"). Pages run in hidden windows that are never ordered front; files live in a temporary folder.
@MainActor
final class MarkdownFileNameLinkTests: XCTestCase {
    private var folder: URL!
    private var window: NSWindow?
    private var coordinator: MarkdownWebView.Coordinator?

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("genesiskit-filenames-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("# Plan\n".utf8).write(to: folder.appendingPathComponent("UpgradePlan.md"))
        try Data("echo hi\n".utf8).write(to: folder.appendingPathComponent("deploy.sh"))
    }

    override func tearDown() {
        coordinator?.hideNotice()
        window?.contentView = nil
        window = nil
        coordinator = nil
        try? FileManager.default.removeItem(at: folder)
    }

    func testOnlyNamesThatLookLikeDomainsAreCandidates() {
        let names = MarkdownMedia.bareFileNames(in: """
        UpgradePlan.md line 72, run deploy.sh, main.py, lib.rs, a.ts, archive.zip, clip.mov,
        https://example.md/x, notes/Inner.md, ./Rel.md, x@y.md, UpgradePlan.md again
        """)
        XCTAssertEqual(names, ["UpgradePlan.md", "deploy.sh", "main.py", "lib.rs", "archive.zip", "clip.mov"])
    }

    private func namesByPattern(in text: String) -> [String] {
        let ns = text as NSString
        var names: [String] = []
        for match in MarkdownMedia.bareFileNamePattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            let name = ns.substring(with: match.range)
            if !names.contains(name) { names.append(name) }
            if names.count == 200 { break }
        }
        return names
    }

    /// The scan replaced the pattern for speed; the pattern stays the definition of a bare file name.
    func testTheScanFindsWhatThePatternFinds() {
        let text = """
        Plan.md a.md.py Plan.md.bak x.mdx a.md-x -lead.md .hidden.md notes/Inner.md http://site.md/x user@host.md
        ~tilde.md Účet.md 名前.sh a_b-c.d.zip UPPER.MD e.Py end.mov. (paren.rs) "quoted.pl" emoji😀name.md a..md a.-md
        x.md:12 y.md/next tab\tsep.cc 1.tf _u.ps v1.2.so path.to.ml! ａ.md ٣.sh ½.md Ⅳ.md a\u{301}.md md .md a.md. b.md,
        c.md;d.md e.md—f.md [g.md](h.md) <i.md> j.md\\k.md l.md?m n.md#o p.md=q.md r.zipper s.mov2 t.so_ u.tf-
        """
        XCTAssertEqual(MarkdownMedia.bareFileNames(in: text), namesByPattern(in: text))
        XCTAssertEqual(MarkdownMedia.bareFileNames(in: ""), [])
        XCTAssertEqual(MarkdownMedia.bareFileNames(in: "last.md"), ["last.md"])
    }

    /// MARKDOWN_SCAN_CORPUS=<folder>: the scan against the pattern on every note under a real folder (read only).
    /// Two spellings of one letter are two texts to the page, which looks a picture up by its own note's spelling: the
    /// remembered scan of one is not handed to the other.
    func testTheRememberedScanTellsTwoSpellingsOfALetterApart() {
        let composed = "![](caf\u{E9}.png)", decomposed = "![](cafe\u{301}.png)"
        XCTAssertEqual(composed, decomposed, "Swift's == calls them equal")
        XCTAssertEqual(MarkdownMedia.scan(composed).references.map { Array($0.key.utf8) }, [Array("caf\u{E9}.png".utf8)])
        XCTAssertEqual(MarkdownMedia.scan(decomposed).references.map { Array($0.key.utf8) }, [Array("cafe\u{301}.png".utf8)])
    }

    func testTheScanAgreesWithThePatternOnACorpus() throws {
        guard let root = ProcessInfo.processInfo.environment["MARKDOWN_SCAN_CORPUS"] else {
            throw XCTSkip("set MARKDOWN_SCAN_CORPUS to a folder of notes")
        }
        var notes = 0
        var differ: [String] = []
        let walker = FileManager.default.enumerator(at: URL(fileURLWithPath: root), includingPropertiesForKeys: nil)
        while let url = walker?.nextObject() as? URL {
            guard url.pathExtension == "md", let text = try? String(contentsOf: url, encoding: .utf8) else { continue }
            notes += 1
            if MarkdownMedia.bareFileNames(in: text) != namesByPattern(in: text) { differ.append(url.path) }
            let old = Self.splitByLines(text)
            let new = MarkdownFrontmatter.split(text)
            if old.yaml != new.yaml || old.body != new.body { differ.append("frontmatter: \(url.path)") }
        }
        print("scan corpus: \(notes) notes, \(differ.count) differ")
        XCTAssertGreaterThan(notes, 0)
        XCTAssertEqual(differ, [])
    }

    /// `MarkdownFrontmatter.split` as it was written before it stopped splitting the whole text into lines.
    static func splitByLines(_ markdown: String) -> (yaml: String?, body: String) {
        let lines = markdown.components(separatedBy: "\n")
        guard lines.first?.trimmingCharacters(in: .whitespaces) == "---", lines.count > 1 else { return (nil, markdown) }
        guard let end = (1..<lines.count).first(where: { lines[$0].trimmingCharacters(in: .whitespaces) == "---" }) else {
            return (nil, markdown)
        }
        return (lines[1..<end].joined(separator: "\n"), lines[(end + 1)...].joined(separator: "\n"))
    }

    func testTheFrontmatterSplitKeepsItsLineRules() {
        let notes = [
            "---\na: 1\n---\nbody", "---\n---\n", "---\n---", "---\na: 1\n---", " --- \nk: v\n\t---\t\nbody\nmore",
            "---\r\na: 1\r\n---\r\nbody", "---", "---\n", "", "no\n---\nx\n---\n", "---\na\n----\nb\n---\nc",
            "---\n\n---\n\nbody", "\u{00A0}---\nk: v\n---\nb", "---\nk: v\n\u{3000}---\nb", "---\nnever closed\n",
            "---\ntags: [čez]\n---\n# Účet\n\ntext\n", "--- x\na\n---\n", "---\n- item\n-- \n---\nb",
        ]
        for note in notes {
            let old = Self.splitByLines(note)
            let new = MarkdownFrontmatter.split(note)
            XCTAssertEqual(new.yaml, old.yaml, "yaml of \(note.debugDescription)")
            XCTAssertEqual(new.body, old.body, "body of \(note.debugDescription)")
            let offset = old.yaml.map { $0.components(separatedBy: "\n").count + 2 } ?? 0
            XCTAssertEqual(MarkdownFrontmatter.bodyLineOffset(in: note), offset, "offset of \(note.debugDescription)")
        }
    }

    func testTheRegistryMarksOnlyNamesThatOpenSomething() {
        let registry = MarkdownMediaRegistry()
        let map = registry.update(markdown: "UpgradePlan.md, Missing.md and deploy.sh",
                                  context: MarkdownMedia.Context(folder: folder, vaultRoot: nil))
        XCTAssertEqual(map["UpgradePlan.md"]?["kind"], "file")
        XCTAssertEqual(map["deploy.sh"]?["kind"], "file")
        XCTAssertNil(map["Missing.md"])
    }

    // MARK: The page

    private func page(_ markdown: String, onRelativeLink: @escaping (String) -> Void) async throws -> WKWebView {
        let view = MarkdownWebView(markdown: markdown, scrollTarget: nil, highlightQuery: nil, highlightToken: 0,
                                   onWikilink: { _ in }, onActiveSection: { _ in }, onRelativeLink: onRelativeLink,
                                   documentURL: folder.appendingPathComponent("Note.md"))
        let coordinator = MarkdownWebView.Coordinator(view)
        coordinator.lastMarkdown = markdown
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: MarkdownWebView.configuration(for: coordinator))
        web.navigationDelegate = coordinator
        coordinator.web = web
        let window = NSWindow(contentRect: web.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = web
        web.loadHTMLString(MarkdownWebView.template, baseURL: URL(string: "\(MarkdownWebView.assetScheme)://asset/"))
        for _ in 0..<100 where !coordinator.ready {
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        XCTAssertTrue(coordinator.ready)
        try await Task.sleep(nanoseconds: 150_000_000)
        self.window = window
        self.coordinator = coordinator
        return web
    }

    private func links(_ web: WKWebView) async throws -> [String] {
        try await web.evaluateJavaScript(
            "Array.from(document.querySelectorAll('#gn-article a')).map(function(a){return a.textContent+' -> '+a.getAttribute('href')})"
        ) as? [String] ?? []
    }

    func testAnExistingSiblingLinksAndOpensAMissingOneIsTextAndWebLinksStay() async throws {
        var opened: [String] = []
        let markdown = """
        UpgradePlan.md line 72 reads it. Missing.md is gone. Run deploy.sh, not main.py.

        https://example.md/x and www.example.md stay web links. `UpgradePlan.md` stays code.
        """
        let web = try await page(markdown) { opened.append($0) }
        let found = try await links(web)
        XCTAssertEqual(found, [
            "UpgradePlan.md -> UpgradePlan.md",
            "deploy.sh -> deploy.sh",
            "https://example.md/x -> https://example.md/x",
            "www.example.md -> http://www.example.md",
        ])
        let text = try await web.evaluateJavaScript("document.getElementById('gn-article').textContent") as? String ?? ""
        XCTAssertTrue(text.contains("Missing.md is gone."), "a missing name stays as text, word for word")
        XCTAssertTrue(text.contains("not main.py."))
        let code = try await web.evaluateJavaScript("document.querySelector('#gn-article code').textContent") as? String
        XCTAssertEqual(code, "UpgradePlan.md")

        _ = try await web.evaluateJavaScript("document.querySelector('#gn-article a').click();true")
        try await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertEqual(opened, ["UpgradePlan.md"], "opened like a relative link")
    }
}
