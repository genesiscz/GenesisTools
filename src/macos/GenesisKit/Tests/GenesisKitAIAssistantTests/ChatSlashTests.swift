// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravelTests/Ask/ChatSlashTests.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
import AppKit
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatSlashTests: XCTestCase {
    private let own = [ChatShortcut(name: "lanterna", question: "How long did I work on Lanterna this week?")]
    private let ready = [ChatShortcut(name: "tide", question: "When is high tide?"),
                         ChatShortcut(name: "tickets", question: "Where are the boat tickets?"),
                         ChatShortcut(name: "harbour", question: "What are the harbour hours?")]

    private func names(_ items: [ChatSlashItem]) -> [String] { items.map(\.id) }

    func testASlashAtTheStartOpensTheListAndTypingFiltersIt() {
        let menu = ChatSlashMenu()
        XCTAssertEqual(names(menu.items(for: "/", saved: own, ready: ready)), ["tide", "tickets", "harbour", "lanterna", "/"])
        XCTAssertEqual(names(menu.items(for: "/t", saved: own, ready: ready)), ["tide", "tickets", "lanterna", "/"])
        XCTAssertEqual(names(menu.items(for: "/LANT", saved: own, ready: ready)), ["lanterna", "/"])
        XCTAssertEqual(menu.items(for: "/", saved: []), [], "an app without ready questions offers none")
        XCTAssertEqual(menu.items(for: "/nothing", saved: own, ready: ready), [])
        XCTAssertEqual(menu.items(for: "what is /tmp", saved: own, ready: ready), [])
        XCTAssertEqual(menu.items(for: " /t", saved: own, ready: ready), [])
        XCTAssertEqual(menu.items(for: "/t\nmore", saved: own, ready: ready), [])
    }

    func testAnOwnShortcutReplacesTheReadyOneOfItsName() {
        let mine = [ChatShortcut(name: "tide", question: "When was high tide at acme?")]
        let items = ChatSlashMenu().items(for: "/tide", saved: mine, ready: ready)
        XCTAssertEqual(items, [.ask(mine[0]), .edit])
    }

    func testEscapeClosesUntilTheSlashIsGone() {
        var menu = ChatSlashMenu()
        menu.close()
        menu.typed("/to")
        XCTAssertEqual(menu.items(for: "/to", saved: [], ready: ready), [])
        menu.typed("")
        XCTAssertFalse(menu.items(for: "/", saved: [], ready: ready).isEmpty)
    }

    func testTheArrowsGoRoundAndTypingGoesBackToTheTop() {
        var menu = ChatSlashMenu()
        menu.move(-1, among: 3)
        XCTAssertEqual(menu.selected, 2)
        menu.move(1, among: 3)
        XCTAssertEqual(menu.selected, 0)
        menu.move(1, among: 3)
        menu.typed("/y")
        XCTAssertEqual(menu.selected, 0)
    }

    func testTheKeysOfAnOpenList() {
        func action(_ command: Selector, shift: Bool = false, open: Bool) -> ChatKeyAction {
            ChatKeys.action(for: command, shift: shift, isEmpty: false, isListOpen: open)
        }
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:)), open: true), .listTake)
        XCTAssertEqual(action(#selector(NSResponder.insertTab(_:)), open: true), .listTake)
        XCTAssertEqual(action(#selector(NSResponder.moveUp(_:)), open: true), .listUp)
        XCTAssertEqual(action(#selector(NSResponder.moveDown(_:)), open: true), .listDown)
        XCTAssertEqual(action(#selector(NSResponder.cancelOperation(_:)), open: true), .listClose)
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:)), shift: true, open: true), .newline)
        XCTAssertEqual(action(#selector(NSResponder.insertNewline(_:)), open: false), .send)
        XCTAssertEqual(action(#selector(NSResponder.cancelOperation(_:)), open: false), .stopOrClose)
    }

    func testAComposingInputMethodKeepsItsKeys() {
        var performed: [ChatKeyAction] = []
        let field = ChatField(text: .constant("/"), height: .constant(18), focusRequest: 0,
                              perform: { performed.append($0) }, isListOpen: true)
        let view = NSTextView()
        view.setMarkedText("ni", selectedRange: NSRange(location: 2, length: 0),
                           replacementRange: NSRange(location: NSNotFound, length: 0))
        XCTAssertTrue(view.hasMarkedText())
        let handled = field.makeCoordinator().textView(view, doCommandBy: #selector(NSResponder.insertNewline(_:)))
        XCTAssertFalse(handled)
        XCTAssertEqual(performed, [])
    }

    func testSavingAndRenamingShortcuts() {
        var saved = ChatShortcuts.saving("/Orchard week ", question: " What about Orchard? ", into: [])
        XCTAssertEqual(saved, [ChatShortcut(name: "orchard-week", question: "What about Orchard?")])
        saved = ChatShortcuts.saving("orchard week", question: "Orchard again?", into: saved)
        XCTAssertEqual(saved.map(\.question), ["Orchard again?"])
        XCTAssertEqual(ChatShortcuts.saving("  ", question: "x", into: saved), saved)
        XCTAssertEqual(ChatShortcuts.read(ChatShortcuts.data(saved)), saved)
        XCTAssertEqual(ChatShortcuts.read(Data("no json".utf8)), [])

        let before = [ChatShortcut(name: "one", question: "a"), ChatShortcut(name: "two", question: "b")]
        let edited = [ChatShortcut(name: "Same", question: "a"), ChatShortcut(name: "same", question: "b")]
        XCTAssertEqual(ChatShortcuts.tidied(edited, before: before).map(\.name), ["same", "same-2"])
        XCTAssertEqual(ChatShortcuts.tidied([ChatShortcut(name: "", question: "b")], before: before).map(\.name), ["two"])
    }
}
