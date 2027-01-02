// The window of the chat, the small bar and the palette. No window is ever ordered in: the hosts of these tests give
// their own `show`, which only counts. The cases of the bar come from Rewinder's tests, with invented words.
import XCTest
import AppKit
import SwiftUI
import GenesisKitAIBorder
import GenesisKitAITestHelpers
@testable import GenesisKitAIAssistant
@testable import GenesisKitAIAssistantComponents

@MainActor
private func invented(step: Duration = .zero, writes: Bool = true) -> AssistantDesk {
    let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "invented."))
    let time = Date(timeIntervalSince1970: 1_766_000_000)
    let found = ChatSource(number: 1, item: SourceItem(ref: SourceRef(SourceKind("note"), "1"), time: time,
                                                       title: "Lamps of Lanterna", text: "Orchard",
                                                       address: URL(string: "https://example.com/a")), isCited: true)
    var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: step) { [found] }, store: shelf)
    setup.writesAnswers = { writes }
    return AssistantDesk(setup)
}

private let front = PartWindow(id: 7, pid: 4_000, bundleID: "com.example.lanterna", name: "Lanterna",
                               frame: CGRect(x: 0, y: 0, width: 800, height: 600))

@MainActor
private final class World {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
    var shown: [NSWindow] = []
    var hidden = 0
    var windows = 0
}

@MainActor
final class ChatWindowsTests: XCTestCase {
    private let world = World()

    override func setUp() async throws { _ = NSApplication.shared }

    override func tearDown() async throws {
        UserDefaults.standard.removeObject(forKey: "NSWindow Frame invented.window")
    }

    private func model(_ desk: AssistantDesk, read: ChatAttachment? = nil) -> BarModel {
        let world = world
        let model = BarModel(desk: desk, findFront: { front }, readWindow: { _ in read }, now: { world.now })
        model.hide = { world.hidden += 1 }
        model.showWindow = { world.windows += 1 }
        return model
    }

    private func barPanel(_ desk: AssistantDesk, lock: ((@escaping @MainActor () -> Void) -> Void)? = nil)
        -> BarPanelController {
        let world = world
        var host = BarHost(model: { _, _ in BarModel(desk: desk, findFront: { nil }, readWindow: { _ in nil }) },
                           title: { "Small bar" }, whenUnlocked: { $0() })
        if let lock { host.whenUnlocked = lock }
        host.show = { world.shown.append($0) }
        return BarPanelController(host: host)
    }

    private func window(_ desk: AssistantDesk, lock: ((@escaping @MainActor () -> Void) -> Void)? = nil)
        -> ChatPanelController {
        let world = world
        var host = ChatWindowHost(desk: { desk }, title: { "Chat" }, whenUnlocked: { $0() })
        if let lock { host.whenUnlocked = lock }
        host.show = { world.shown.append($0) }
        return ChatPanelController(host: host)
    }

    // MARK: - The lock

    /// A chat holds words of the history, so neither window opens before the app says that it may be seen.
    func testNoWindowOpensBeforeTheHistoryMayBeSeen() {
        var waiting: [@MainActor () -> Void] = []
        let bar = barPanel(invented(), lock: { waiting.append($0) })
        let chat = window(invented(), lock: { waiting.append($0) })
        bar.toggle()
        chat.open()
        XCTAssertTrue(world.shown.isEmpty, "nothing shows while the history is locked")
        XCTAssertNil(bar.window)
        XCTAssertNil(chat.window)
        waiting.forEach { $0() }
        XCTAssertEqual(world.shown.count, 2)
        bar.close()
        chat.close()
    }

    // MARK: - The bar

    /// The panel never activates the app, so the application in front has the keys again when it goes.
    func testTheBarClosesWithEscapeAndGivesTheFocusBack() throws {
        let bar = barPanel(invented())
        bar.toggle()
        let panel = try XCTUnwrap(bar.window)
        XCTAssertTrue(panel.styleMask.contains(.nonactivatingPanel))
        XCTAssertTrue(panel.canBecomeKey)
        XCTAssertEqual(world.shown.count, 1)
        panel.cancelOperation(nil)
        XCTAssertNil(bar.window, "Escape closes it")
        XCTAssertFalse(panel.isVisible)
        XCTAssertNil(panel.contentView, "a closed bar holds no view")
    }

    func testEscapeStopsTheAnswerBeforeItCloses() async {
        let model = model(invented(step: .milliseconds(10)))
        model.open()
        model.session.draft = "Where is the invoice of acme?"
        model.session.send()
        model.escape()
        XCTAssertTrue(model.isOpen)
        await model.desk.settled()
        model.escape()
        XCTAssertFalse(model.isOpen)
        XCTAssertEqual(world.hidden, 1)
    }

    func testTheBarHandsItsQuestionToTheWindowWithoutLosingALetter() async {
        let model = model(invented(step: .milliseconds(10)))
        model.open()
        model.session.draft = "Where is the invoice of acme?"
        model.session.send()
        model.session.draft = "And the lamps, Žluťoučký kůň?"
        model.openInWindow()
        XCTAssertFalse(model.isOpen)
        XCTAssertEqual(world.windows, 1)
        XCTAssertEqual(model.session.draft, "And the lamps, Žluťoučký kůň?", "nothing is lost while an answer runs")
        XCTAssertTrue(model.session.waiting.isEmpty)
        await model.desk.settled()
        model.openInWindow()
        await model.desk.settled()
        XCTAssertEqual(model.session.entries.filter { $0.message.role == .person }.last?.message.text,
                       "And the lamps, Žluťoučký kůň?")
    }

    func testAnAnswerIsStillThereAfterNineMinutesAndGoneAfterEleven() async {
        let model = model(invented())
        model.open()
        model.session.draft = "Where is the invoice of acme?"
        model.session.send()
        await model.desk.settled()
        model.close()
        let chat = model.session.id
        world.now += 9 * 60
        model.open()
        XCTAssertEqual(model.session.id, chat)
        model.close()
        world.now += 11 * 60
        model.open()
        XCTAssertNotEqual(model.session.id, chat)
    }

    func testAClickOutsideClosesOnlyWhenNothingWouldBeLost() {
        let model = model(invented())
        model.open()
        XCTAssertTrue(model.closesOnOutsideClick)
        model.session.draft = "half a question"
        XCTAssertFalse(model.closesOnOutsideClick)
    }

    func testTheFrontWindowIsReadOnlyAfterThePressAndAnUnrecordedOneIsNotAttached() async {
        let model = model(invented(), read: nil)
        model.open()
        XCTAssertEqual(model.front?.name, "Lanterna")
        XCTAssertTrue(model.session.chips.isEmpty)
        await model.askAboutFront()?.value
        XCTAssertTrue(model.session.chips.isEmpty)
        XCTAssertEqual(model.note, "This window is not recorded.")
    }

    func testItStandsInTheUpperThirdOfTheScreenWithThePointer() {
        let left = BarRules.Screen(frame: CGRect(x: 0, y: 0, width: 1512, height: 982),
                                   visible: CGRect(x: 0, y: 0, width: 1512, height: 944))
        let right = BarRules.Screen(frame: CGRect(x: 1512, y: -200, width: 2560, height: 1440),
                                    visible: CGRect(x: 1512, y: -200, width: 2560, height: 1415))
        XCTAssertEqual(BarRules.screen(under: CGPoint(x: 2000, y: 100), of: [left, right]), right)
        XCTAssertEqual(BarRules.screen(under: CGPoint(x: -50, y: 0), of: [left, right]), left)
        let long = BarRules.frame(height: 5_000, on: right.visible)
        XCTAssertEqual(long.height, right.visible.height * 0.6)
        XCTAssertTrue(right.visible.contains(long))
    }

    // MARK: - The window

    func testTheWindowDoesNotTakeTheFocusWhenAnAnswerArrives() async throws {
        let desk = invented(step: .milliseconds(5))
        let chat = window(desk)
        XCTAssertFalse(chat.isShown)
        XCTAssertTrue(world.shown.isEmpty, "the controller opens nothing by itself")
        chat.open()
        XCTAssertEqual(world.shown.count, 1)
        desk.open.draft = "What about Lanterna?"
        desk.open.send()
        await desk.settled()
        XCTAssertEqual(world.shown.count, 1, "an answer asks for no keys")
        XCTAssertFalse(try XCTUnwrap(chat.window).isKeyWindow)
        chat.close()
        desk.open.draft = "And Orchard?"
        desk.open.send()
        await desk.settled()
        XCTAssertEqual(world.shown.count, 1)
        XCTAssertNil(chat.window, "a closed window stays closed")
    }

    func testTheWindowKeepsItsPlaceUnderThePrefixOfTheKeysAndIsWideEnoughForTheList() throws {
        let chat = window(invented())
        chat.open()
        let panel = try XCTUnwrap(chat.window)
        XCTAssertEqual(panel.frameAutosaveName, "invented.window")
        XCTAssertEqual(panel.title, "Chat")
        // Both the list and the field have room at the smallest size.
        XCTAssertGreaterThanOrEqual(panel.contentMinSize.width - ChatWindowView.listWidth, 300)
        panel.cancelOperation(nil)
    }

    // MARK: - The palette

    func testThePaletteFindsAChatByItsTitle() {
        let time = Date(timeIntervalSince1970: 1_800_000_000)
        let contents = ChatPalette.Contents(
            chats: [ChatSummary(id: ChatID(), title: "Lamps of Lanterna", created: time, updated: time, messages: 2),
                    ChatSummary(id: ChatID(), title: "Boat ticket", created: time, updated: time, messages: 2)],
            saved: [], projects: ["Orchard"], calls: [])
        func titles(_ words: String) -> [String] {
            ChatPalette.rows(for: words, in: contents, now: time, readTime: { _, _, _ in nil }).map(\.title)
        }
        XCTAssertEqual(titles("LAMPS lanterna"), ["Lamps of Lanterna"])
        XCTAssertEqual(titles("boat"), ["Boat ticket"])
        XCTAssertEqual(titles("meadow"), [])
    }

    func testReturnInThePaletteOpensTheChatAndNarrowsToAProject() async {
        let desk = invented()
        desk.setup.places = ChatPlaces(projects: { ["Orchard"] })
        let model = ChatPaletteModel(desk)
        await model.load()
        model.query = "orchard"
        let ran = await model.run()
        XCTAssertTrue(ran)
        XCTAssertEqual(desk.open.chips.first?.attachment, .narrow(ChatNarrow(group: "Orchard")))
    }

    func testAPickedDateHoldsEveryReadToThatDayUnlessTheAppSaysElse() throws {
        let day = Date(timeIntervalSince1970: 1_800_000_000)
        let chip = invented().setup.dateChip(day)
        guard case .narrow(let filter) = chip.attachment else { return XCTFail("not a narrow") }
        XCTAssertTrue(try XCTUnwrap(filter.time).contains(day))
    }
}
