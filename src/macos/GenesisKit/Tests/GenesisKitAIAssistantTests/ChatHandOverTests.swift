// "Hand to Another Model" in the screens: when it is offered, what its card and its list show, and the new chat that a
// press opens. The doors are invented.
import AppKit
import GenesisKitAIBorder
import GenesisKitAITestHelpers
import SwiftUI
import XCTest
@testable import GenesisKitAIAssistant
@testable import GenesisKitAIAssistantComponents

private let opus = ChatChoice(id: ChatChoice.ID(provider: "plan", model: "work/opus"), name: "Claude: Opus",
                              destination: ChatDestination(place: .internet("Claude"), model: "Claude"), provider: "Claude", model: "Opus")
private let here = ChatChoice(id: ChatChoice.ID(provider: "apple"), name: "Apple",
                              destination: ChatDestination(place: .thisMac, model: "Apple"), provider: "Apple")

/// The card of a hand-over as the engine makes it.
private func card(_ state: CommandTarget.State, continues: ChatID? = ChatID()) -> ChatOrder {
    var target = CommandTarget(title: "What about the lanterns?", detail: "What about the lanterns?\nTwo are lit.",
                               action: HandoverCard.turn)
    target.state = state
    var order = ChatOrder(command: HandoverCard.command, app: "Claude Opus", targets: [target],
                          title: "Continue with Claude Opus?")
    order.continues = continues
    order.notes = ["You asked.", "Account: work",
                   "Opens a new chat with Claude Opus. These go along with your first question.",
                   "1 earlier answer stays in this chat and is not on this card."]
    return order
}

/// A chat of the script whose card makes the new chat as the engine does.
private final class HandingTalker: ChatTalking, OrderActing, ModelPicking, @unchecked Sendable {
    let script: ScriptedChat
    let shelf: ChatShelf
    /// Whether the store knew at the press that the new chat is private.
    var knewPrivate: Bool?
    var order = card(.offered)

    init(_ script: ScriptedChat, _ shelf: ChatShelf) { (self.script, self.shelf) = (script, shelf) }

    var doors: ChatDoors { ChatDoors(chats: script, models: self, orders: self) }
    func send(_ ask: ChatAsk, in chat: ChatID) -> AsyncStream<ChatReply> { script.send(ask, in: chat) }
    func stop(_ chat: ChatID) async { script.stop(chat) }

    func refresh(for chat: ChatID, all: Bool) async {}
    func choices() async -> [ChatChoice] { [here, opus] }
    func choose(_ choice: ChatChoice.ID, for chat: ChatID) async {}
    func choose(effort: String?, for chat: ChatID) async {}
    func pick(for chat: ChatID) async -> ChatPick { ChatPick(choice: here, effort: nil, destination: here.destination) }

    func offerHandOver(to model: ChatChoice.ID, in chat: ChatID) async -> RelayCard? {
        guard let last = try? await script.entries(of: chat).last else { return nil }
        order = card(.offered)
        return RelayCard(message: last.id, order: order)
    }

    func perform(_ id: UUID, targets: [Int], in chat: ChatID, as grant: CommandGrant) async -> ChatOrder? {
        guard let new = order.continues else { return nil }
        knewPrivate = await shelf.isPrivate(new)
        try? await shelf.create(new, title: "Lanterns", at: Date())
        order.targets[0].state = .done(Date(), grant, undo: nil)
        return order
    }

    func refuse(_ order: UUID, in chat: ChatID) async -> ChatOrder? { nil }
    func revise(_ order: UUID, target: Int, to action: CommandAction, in chat: ChatID) async -> ChatOrder? { nil }
    func undo(_ order: UUID, target: Int, in chat: ChatID) async -> ChatOrder? { nil }
    func allowances(in chat: ChatID) async -> Set<String> { [] }
}

@MainActor
final class ChatHandOverTests: XCTestCase {
    private func setup(offers: Bool = true) -> (AssistantDesk, HandingTalker) {
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "invented."))
        let talker = HandingTalker(ScriptedChat(store: shelf, step: .zero) { [] }, shelf)
        var setup = AssistantSetup.inventedApp(talker: talker, store: shelf)
        setup.offersHandOver = offers
        return (AssistantDesk(setup), talker)
    }

    func testItIsOfferedWithTwoModelsOrMoreAndNotWithOneOrWithTheValueOff() async {
        let (desk, _) = setup()
        desk.choices = [here]
        XCTAssertEqual(desk.open.handOverModels, [])
        await desk.open.readPick()
        desk.choices = [here, opus]
        XCTAssertEqual(desk.open.handOverModels, [opus], "without the model that the chat has")
        let (off, _) = setup(offers: false)
        off.choices = [here, opus]
        XCTAssertEqual(off.open.handOverModels, [])
    }

    func testThePressOpensTheNewChatAndAPrivateChatMakesAPrivateOne() async throws {
        for isPrivate in [false, true] {
            let (desk, talker) = setup()
            let chat = desk.newChat(isPrivate: isPrivate)
            chat.draft = "What about the lanterns?"
            chat.send()
            await desk.settled()
            let isHanded = await chat.handOver(to: opus.id)
            XCTAssertTrue(isHanded)
            let order = talker.order
            await chat.perform(order.id, targets: [0])?.value
            XCTAssertEqual(talker.knewPrivate, isPrivate)
            XCTAssertEqual(desk.open.id, order.continues)
            XCTAssertEqual(desk.open.isPrivate, isPrivate)
        }
    }

    private func height(_ order: ChatOrder, width: CGFloat = 560) -> CGFloat {
        let view = ChatAnswerView(id: UUID(), text: "Two are lit.", state: .complete, orders: [order])
        return NSHostingView(rootView: view.frame(width: width)).fittingSize.height
    }

    /// A card that waits has to be seen, and after the press the way to the new chat.
    func testTheCardIsDrawnWhileItWaitsAndSaysAfterThePressWhereItContinues() {
        let none = NSHostingView(rootView: ChatAnswerView(id: UUID(), text: "Two are lit.", state: .complete)
            .frame(width: 560)).fittingSize.height
        XCTAssertGreaterThan(height(card(.offered)) - none, 150, "the rows and the two buttons")
        let done = CommandTarget.State.done(Date(), .once, undo: nil)
        XCTAssertGreaterThan(height(card(done)) - height(card(done, continues: nil)), 25, "the line with its button")
    }

    /// `KIT_PICTURES` names a folder for the pictures.
    func testPicturesOfTheListAndTheCard() throws {
        let list = ChatHandOverList(askWith: ChatAskWith(choices: [opus, here], choose: { _ in }, setUp: {})) {}
        var waiting = card(.offered)
        waiting.ticked = [0]
        // The card that a question makes: one reason for all rows stands once, in the head.
        var asked = ChatOrder(command: HandoverCard.command, app: "Model server on this Mac",
                              targets: ["Budget line", "Orchard line", "Lantern line"].map { title in
                                  CommandTarget(place: "Harbour meetings", title: title, detail: "An invented line about \(title).",
                                                action: .own(title))
                              }, title: "Send to Model server on this Mac?")
        asked.notes = ["The model asks for this.", "Account: the one in Settings", "Meetings: asks each time.",
                       "2 results that need no question go along too, from Notes and Work items.",
                       "1 earlier answer stays in this chat and is not on this card."]
        asked.said = "harbour crane price, quay, tide table of January, the letter of the harbour master about the crane and its price"
        asked.setting = SourceKind("meeting")
        asked.ticked = Set(asked.targets.indices)
        var linked = ChatOrderActions()
        linked.openSetting = { _ in }
        for width: CGFloat in [320, 760] {
            for dark in [false, true] {
                try picture(ChatOrderCard(order: asked, about: nil, actions: linked).padding(12).environment(\.colorScheme, dark ? .dark : .light),
                            width, "asked-card-\(dark ? "dark" : "light")", dark: dark)
            }
        }
        for width: CGFloat in [320, 760] {
            try picture(list.frame(maxWidth: .infinity), width, "handover-list")
            try picture(ChatOrderCard(order: waiting, about: nil).padding(12), width, "handover-card")
            try picture(ChatOrderCard(order: card(.done(Date(), .once, undo: HandoverCard.takeBack)), about: nil).padding(12),
                        width, "handover-done")
        }
    }

    private func picture(_ view: some View, _ width: CGFloat, _ name: String, dark: Bool? = nil) throws {
        let host = NSHostingView(rootView: view.frame(width: width))
        if let dark { host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua) }
        host.frame = NSRect(x: 0, y: 0, width: width, height: 10)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.frame.size = host.fittingSize
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertGreaterThan(host.fittingSize.height, 50, name)
        guard let folder = ProcessInfo.processInfo.environment["KIT_PICTURES"],
              let image = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: image)
        try image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(folder)/\(name)-\(Int(width)).png"))
    }
}
