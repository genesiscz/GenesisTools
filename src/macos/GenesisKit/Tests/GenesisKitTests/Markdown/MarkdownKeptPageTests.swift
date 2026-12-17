import AppKit
@testable import GenesisKit
import GenesisKitBase
import WebKit
import XCTest

/// A tab switch in the hosted viewer window: a switch back shows the kept page, and the tab that ⌘W shows next is
/// drawn ahead (`MarkdownWebKept`, `MarkdownPrewarm`). The window is never on screen.
@MainActor
final class MarkdownKeptPageTests: XCTestCase {
    private var window: NSWindow?
    private var folder: URL?

    override func setUp() {
        super.setUp()
        MarkdownWebKept.shared.dropAll()
        RenderProbe.enabled = true
    }

    override func tearDown() {
        window?.orderOut(nil)
        window?.contentView = nil
        window?.close()
        window = nil
        MarkdownWebKept.shared.dropAll()
        RenderProbe.enabled = false
        if let folder { try? FileManager.default.removeItem(at: folder) }
        super.tearDown()
    }

    private func host(_ names: [String], configure: (MarkdownDocumentsModel) -> Void = { _ in }) throws -> MarkdownDocumentsModel {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("md-kept-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        self.folder = folder
        let urls = try names.map { name -> URL in
            let url = folder.appendingPathComponent("\(name).md")
            try "# \(name)\n\nthe text of \(name)\n".write(to: url, atomically: true, encoding: .utf8)
            return url
        }
        let model = MarkdownDocumentsModel(defaults: UserDefaults(suiteName: "md-kept-\(UUID().uuidString)")!)
        model.configuration = GenesisKitMarkdownConfiguration(defaults: UserDefaults(suiteName: "md-kept-config-\(UUID().uuidString)")!)
        model.showFiles = false
        configure(model)
        model.open(urls)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1000, height: 700),
            styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.contentView = MarkdownDocumentWindowController.contentView(model: model)
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.order(.below, relativeTo: 0)
        self.window = window
        settle(2)
        return model
    }

    private func settle(_ seconds: TimeInterval) {
        window?.contentView?.layoutSubtreeIfNeeded()
        window?.displayIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private func count(_ name: String) -> Int { RenderProbe.snapshot()[name] ?? 0 }

    private func wait(_ what: String, seconds: TimeInterval = 20, until done: () -> Bool) {
        let end = Date().addingTimeInterval(seconds)
        while !done(), Date() < end { settle(0.02) }
        XCTAssertTrue(done(), what)
    }

    /// Does `act` and waits until the tab it selected is on screen.
    private func show(_ act: () -> Void) {
        let before = count("md.tab.shown")
        act()
        wait("the selected tab is shown") { count("md.tab.shown") > before }
    }

    private func pageText(_ model: MarkdownDocumentsModel) -> String {
        var text: String?
        model.webProxy.web?.evaluateJavaScript("document.getElementById('gn-article').innerText") { value, _ in
            text = value as? String ?? ""
        }
        wait("the page answers") { text != nil }
        return text ?? ""
    }

    /// The "+ Add property" button: the page draws it only when its pane can edit the note's properties.
    private func addsProperties(_ model: MarkdownDocumentsModel) -> Bool {
        var shown: Bool?
        model.webProxy.web?.evaluateJavaScript("document.querySelector('.gn-props-add') !== null") { value, _ in
            shown = value as? Bool ?? false
        }
        wait("the page answers") { shown != nil }
        return shown ?? false
    }

    private func doc(_ name: String, in model: MarkdownDocumentsModel) throws -> MarkdownDocument {
        try XCTUnwrap(model.docs.first { $0.title == name })
    }

    func testASwitchBackShowsTheKeptPage() throws {
        let model = try host(["Alpha", "Beta", "Gamma"]) { $0.configuration.prewarmNextTab = false }
        let alpha = try doc("Alpha", in: model)
        let beta = try doc("Beta", in: model)
        show { model.select(alpha.id) }
        show { model.select(beta.id) }
        wait("the page that left is kept") { MarkdownWebKept.shared.has(model.keptPageKey(for: alpha, native: true)) }
        let kept = count("md.webView.kept")
        show { model.select(alpha.id) }
        XCTAssertEqual(count("md.webView.kept"), kept + 1, "the pane took the kept page")
        XCTAssertTrue(pageText(model).contains("the text of Alpha"), "and it shows its note")
    }

    func testTheTabThatACloseShowsNextIsDrawnAhead() throws {
        let model = try host(["Alpha", "Beta", "Gamma"])
        let alpha = try doc("Alpha", in: model)
        let beta = try doc("Beta", in: model)
        show { model.select(alpha.id) }
        wait("the next tab is drawn out of sight and kept") {
            MarkdownWebKept.shared.has(model.keptPageKey(for: beta, native: true))
        }
        XCTAssertEqual(model.selectedId, alpha.id, "the reader's tab did not change")
        let kept = count("md.webView.kept")
        show { model.close(alpha) }
        XCTAssertEqual(model.selectedId, beta.id)
        XCTAssertEqual(count("md.webView.kept"), kept + 1, "the close showed the page drawn ahead")
        XCTAssertTrue(pageText(model).contains("the text of Beta"))
        XCTAssertTrue(addsProperties(model), "the page drawn ahead edits properties as the pane's own page does")
    }

    func testATabThePointerRestsOnIsDrawnAhead() throws {
        // The window opens on Gamma, and a close of Gamma would show Beta: nothing but the pointer asks for Alpha.
        let model = try host(["Alpha", "Beta", "Gamma"])
        let alpha = try doc("Alpha", in: model)
        let key = model.keptPageKey(for: alpha, native: true)
        settle(MarkdownPrewarm.delay + 1)
        XCTAssertFalse(MarkdownWebKept.shared.has(key))
        model.tabHovered(alpha, true)
        wait("the tab under the pointer is drawn and kept") { MarkdownWebKept.shared.has(key) }
        let kept = count("md.webView.kept")
        show { model.select(alpha.id) }
        XCTAssertEqual(count("md.webView.kept"), kept + 1, "the click showed the page drawn ahead")
        XCTAssertTrue(pageText(model).contains("the text of Alpha"))
    }

    func testAClosedTabsPageIsNotKept() throws {
        let model = try host(["Alpha", "Beta"]) { $0.configuration.prewarmNextTab = false }
        let alpha = try doc("Alpha", in: model)
        show { model.select(alpha.id) }
        show { model.close(alpha) }
        settle(0.5)
        XCTAssertFalse(MarkdownWebKept.shared.has(model.keptPageKey(for: alpha, native: true)))
    }

    func testNothingIsDrawnAheadWhenTheSettingIsOff() throws {
        // Gamma is the tab the window opens on: Beta was never on screen, so only a page drawn ahead could be kept.
        let model = try host(["Alpha", "Beta", "Gamma"]) { $0.configuration.prewarmNextTab = false }
        let alpha = try doc("Alpha", in: model)
        let beta = try doc("Beta", in: model)
        let drawn = count("md.prewarm")
        show { model.select(alpha.id) }
        settle(MarkdownPrewarm.delay + 1)
        XCTAssertEqual(count("md.prewarm"), drawn)
        XCTAssertFalse(MarkdownWebKept.shared.has(model.keptPageKey(for: beta, native: true)))
    }
}
