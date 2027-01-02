//
//  ChatCardsTests.swift
//
//  The rules of the cards and of the messages that must survive, with invented data. Parts of the app's tests of the
//  words of a card, the steps of commands and the finds in a text.
//

import Foundation
import GenesisKitAIBorder
import SwiftUI
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatCardsTests: XCTestCase {
    private let page = URL(string: "https://example.com/lantern")!

    private func target(_ action: CommandAction? = nil, warning: String? = nil,
                        state: CommandTarget.State = .offered) -> CommandTarget {
        CommandTarget(title: "Lantern", detail: "https://example.com/lantern",
                      action: action ?? .openPage(page, browser: nil), warning: warning, state: state)
    }

    private func mail(to: String) -> ChatOrder {
        ChatOrder(command: "mail.draft", targets: [target(.draft(Draft(kind: .mail, to: to, subject: "Lanterns")))])
    }

    // MARK: - The keys

    func testAKeyRunsNothingOfAnOrderThatTheAppDidNotAllow() {
        let order = ChatOrder(command: "page.open", targets: [target()])
        XCTAssertEqual(ChatTicks().ticked(order), [0], "one card that stands alone")
        XCTAssertEqual(ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false }).ticked(order), [])
    }

    func testAKeyRunsNoDraftWithAProblem() {
        XCTAssertEqual(ChatTicks().ticked(mail(to: "not an address")), [])
        XCTAssertEqual(ChatTicks().ticked(mail(to: "alice@example.com")), [0])
    }

    func testACardOfAPlugInGetsNoKeyWithoutTheTicksOfTheApp() {
        let order = ChatOrder(command: "lantern.light", targets: [target()])
        let screen = CardScreen()
        draw(ChatOrderCard(order: order, about: nil, screens: PluginScreens([screen])))
        XCTAssertFalse(screen.ran.isEmpty)
        let alone = screen.ran.count
        draw(ChatAnswerView(id: UUID(), text: "Done.", orders: [order], screens: PluginScreens([screen])))
        XCTAssertGreaterThan(screen.ran.count, alone)
        XCTAssertEqual(screen.ran.flatMap { $0 }, [])
        draw(ChatOrderCard(order: order, about: nil, screens: PluginScreens([screen]), ticks: ChatTicks()))
        XCTAssertEqual(screen.ran.last, [0], "the app gave ticks that say yes")
    }

    // MARK: - What a card always shows and never offers

    func testAWarningOfATargetIsShown() {
        let plain = ChatOrder(command: "page.open", targets: [target()])
        let flagged = ChatOrder(command: "page.open", targets: [target(warning: "This address signs you in.")])
        // A flagged target starts ticked in neither, so only the words differ.
        let ticks = ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false })
        XCTAssertNotEqual(draw(ChatOrderCard(order: plain, about: nil, ticks: ticks)),
                          draw(ChatOrderCard(order: flagged, about: nil, ticks: ticks)))
    }

    /// The lines under the fields of a draft come from the draft alone. A card that forgets them sends a mail to an address
    /// that a page planted.
    func testACardOfAMailShowsAnAddressThatWasReadAndOneThatIsWrong() {
        func height(_ draft: Draft) -> CGFloat {
            let order = ChatOrder(command: "mail.draft", targets: [target(.draft(draft))])
            let host = NSHostingView(rootView: ChatOrderCard(order: order, about: nil).frame(width: 420))
            host.layoutSubtreeIfNeeded()
            return host.fittingSize.height
        }
        var draft = Draft(kind: .mail, to: "alice@example.com", subject: "Lanterns")
        let typed = height(draft)
        draft.readFrom = ["alice@example.com": "Read from source [1]."]
        XCTAssertEqual(draft.readWarnings.count, 1)
        XCTAssertGreaterThan(height(draft), typed + 10, "the address that nobody typed has a line of its own")
        XCTAssertGreaterThan(height(Draft(kind: .mail, to: "not an address", subject: "Lanterns")), typed + 10, "the reason has a line")
        let event = Draft(kind: .event, subject: "Lanterns")
        var timed = event
        timed.start = Date(timeIntervalSince1970: 1_767_265_200)
        XCTAssertGreaterThan(height(event), height(timed), "an event without a time says so")
    }

    private func about(ceiling: CommandLevel) -> CommandAbout {
        CommandAbout(id: "page.open", preset: "pages", title: "Open a page", words: "Opens it.", model: "Opens a page.",
                     symbol: "globe", ceiling: ceiling)
    }

    func testOnlyACommandThatMayRunAloneOffersAlways() {
        let order = ChatOrder(command: "page.open", targets: [target()])
        let catalog = CommandCatalog([])
        XCTAssertEqual(ChatOrderCard.permissions(for: order, about: about(ceiling: .always), catalog: catalog),
                       [.chat, .always])
        XCTAssertEqual(ChatOrderCard.permissions(for: order, about: about(ceiling: .ask), catalog: catalog), [])
        XCTAssertEqual(ChatOrderCard.permissions(for: order, about: nil, catalog: catalog), [],
                       "a command without an entry")
        let flagged = ChatOrder(command: "page.open", targets: [target(warning: "Carries a key.")])
        XCTAssertEqual(ChatOrderCard.permissions(for: flagged, about: about(ceiling: .always), catalog: catalog), [])
    }

    // MARK: - The words of a card

    func testTheHeadOfACardIsTheOrdersOwnOrSaysWhatItDoes() {
        var order = ChatOrder(command: "page.openSeveral", targets: ["Safari", "Safari"].map {
            target(.openPage(page, browser: $0))
        })
        XCTAssertEqual(ChatOrderWords.title(of: order), "Open 2 pages in Safari")
        order.targets[1].action = .openPage(page, browser: nil)
        XCTAssertEqual(ChatOrderWords.title(of: order), "Open 2 pages")
        order.title = "Continue with the orchard"
        XCTAssertEqual(ChatOrderWords.title(of: order), "Continue with the orchard")
    }

    func testTheRowsOfACardHaveTheSymbolAndTheStartOfTheirAction() {
        XCTAssertEqual(ChatOrderWords.symbol(.save("a", name: "Orchard.csv")), "tablecells")
        XCTAssertEqual(ChatOrderWords.symbol(.save("a", name: "Orchard.md")), "doc.text")
        XCTAssertEqual(ChatOrderWords.preview("a,b\n1,2\n3,4\n5,6\n7,8"), ["a,b", "1,2", "3,4", "and 2 more lines"])
        XCTAssertEqual(ChatOrderWords.preview("a\nb"), ["a", "b"])
    }

    // MARK: - Steps

    private let orderID = UUID()

    private func step(place: Int?) -> ChatStep {
        ChatStep(id: "1", kind: .command("app.open"), title: "Offered to open an application", began: Date(),
                 command: ChatStep.Command(order: orderID, place: place, offered: "Offered to open an application",
                                           done: "Opened an application"))
    }

    private func shown(_ state: CommandTarget.State) -> ChatStep {
        let one = target(.openApp("Mail"), state: state)
        return ChatCommandSteps.shown([step(place: 0)], orders: [ChatOrder(id: orderID, command: "app.open", targets: [one])],
                                      own: { _ in nil })[0]
    }

    func testAStepSaysWhatBecameOfItsThing() {
        XCTAssertEqual(shown(.offered).command?.result, "Waits for you")
        XCTAssertEqual(shown(.done(Date(), .once, undo: nil)).command?.result, "Opened")
        XCTAssertEqual(shown(.refused).command?.result, "Not done")
        XCTAssertEqual(shown(.failed("Mail is not installed on this Mac.")).command?.result, "Not installed")
        XCTAssertEqual(shown(.failed("x")).state, .failed)
    }

    func testCopiedStepsLeaveOutWhatAnOwnActionWrote() {
        var one = target(.own("lantern list"), state: .done(Date(), .once, undo: nil))
        one.said = CommandSaid(text: "water the Lanterna lamps")
        let orders = [ChatOrder(id: orderID, command: "tools.run", targets: [one])]
        let words = ChatOrderWords.Own(symbol: "bolt", verb: "Run", again: "Run Again", past: "Ran", title: "Run")
        func result(copying: Bool, _ own: ChatOrderWords.Own?) -> String {
            ChatCommandSteps.shown([step(place: 0)], orders: orders, copying: copying, own: { _ in own })[0].result
        }
        XCTAssertTrue(result(copying: false, words).contains("Lanterna"))
        XCTAssertFalse(result(copying: true, words).contains("Lanterna"))
        XCTAssertFalse(result(copying: true, nil).contains("Lanterna"), "no words, so nothing says it may be copied")
        var allowed = words
        allowed.copiesOutput = true
        XCTAssertTrue(result(copying: true, allowed).contains("Lanterna"))
    }

    // MARK: - Messages

    func testAnAnswerThatWasRemovedIsDrawnAgainWithoutItsOldText() {
        let id = UUID()
        XCTAssertFalse(ChatAnswerView(id: id, text: "The gate costs 90.") == ChatAnswerView(id: id, text: "Removed."))
        XCTAssertTrue(ChatAnswerView(id: id, text: "Removed.") == ChatAnswerView(id: id, text: "Removed."))
    }

    private let answer = """
    The Lanterna fence costs 4200 [1].

    | Item | Price |
    |---|---|
    | Lanterna gate | 90 |

    ```sh
    echo lanterna
    ```
    """

    private func entries() -> [ChatEntry] {
        [ChatEntry(message: ChatMessage(role: .person, text: "Kolik stojí plot?", created: Date())),
         ChatEntry(message: ChatMessage(role: .model, text: answer, created: Date()))]
    }

    func testItFindsInTextTablesAndCodeWithoutCaseAndDiacritics() {
        let messages = ChatFind.messages(entries(), live: nil)
        XCTAssertEqual(ChatFind.hits(of: "LANTERNA", in: messages).map(\.anchor.segment), [0, 3, 5])
        XCTAssertEqual(ChatFind.hits(of: "stoji", in: messages).map(\.anchor.key.isQuestion), [true])
        XCTAssertEqual(ChatFind.hits(of: "", in: messages), [])
    }

    func testNextAndBackGoRound() {
        let find = ChatFindModel()
        find.open()
        find.read(ChatFind.messages(entries(), live: nil))
        find.search("lanterna")
        XCTAssertEqual(find.position, "1 of 3")
        find.back()
        XCTAssertEqual(find.position, "3 of 3")
        find.next()
        XCTAssertEqual(find.position, "1 of 3")
        find.search("nothing here")
        XCTAssertEqual(find.position, "Not found")
    }

    func testAFindInALongPieceTellsHowFarDownItIs() {
        let find = ChatFindModel()
        let key = ChatFindKey(message: UUID(), isQuestion: false)
        let code = (0...100).map { $0 == 75 ? "lantern()" : "line \($0)" }.joined(separator: "\n")
        find.open()
        find.read([ChatFindMessage(key: key, segments: ["A short lantern.", code])])
        find.search("lantern")
        XCTAssertNil(find.share(of: find.hits[0]), "all of a short piece fits")
        XCTAssertEqual(find.share(of: find.hits[1]) ?? 0, 0.75, accuracy: 0.001)
    }

    func testOnlyAWebAddressCanBeOpened() {
        func page(_ address: String) -> URL? {
            let item = SourceItem(ref: SourceRef(SourceKind("page"), UUID()), time: Date(), title: "P",
                                  address: URL(string: address))
            return ChatWords.pageURL(ChatSource(number: 1, item: item, isCited: true))
        }
        XCTAssertNotNil(page("https://example.com/a"))
        for other in ["file:///etc/hosts", "javascript:alert(1)", "example.com", "https://"] {
            XCTAssertNil(page(other), other)
        }
    }

    // MARK: -

    @discardableResult
    private func draw(_ view: some View) -> Data? {
        let renderer = ImageRenderer(content: view.frame(width: 560))
        guard let image = renderer.nsImage else { return nil }
        return image.tiffRepresentation
    }
}

/// A plug-in that draws a card of its own and notes what a key would run with the ticks that it got.
@MainActor
private final class CardScreen: PluginScreen {
    nonisolated let plugin = PluginID("lantern")
    private(set) var ran: [[Int]] = []

    func card(for order: ChatOrder, ticks: ChatTicks, actions: ChatOrderActions) -> AnyView? {
        ran.append(ticks.ticked(order))
        return AnyView(Text("A card"))
    }
}
