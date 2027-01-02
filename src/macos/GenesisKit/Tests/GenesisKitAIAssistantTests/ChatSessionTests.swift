// The rules of the session, with invented words. The cases come from Rewinder's tests of the chat.
import SwiftUI
import XCTest
import GenesisKitAIBorder
import GenesisKitAITestHelpers
@testable import GenesisKitAIAssistant
@testable import GenesisKitAIAssistantComponents

/// The chat that plays a script, whose stored entries wait at a gate.
private final class GatedTalker: ChatTalking, ChatKeeping, @unchecked Sendable {
    let script: ScriptedChat
    let gate: AsyncStream<Void>
    let open: AsyncStream<Void>.Continuation
    var isShut = false

    init(_ script: ScriptedChat) {
        self.script = script
        (gate, open) = AsyncStream<Void>.makeStream()
    }

    var doors: ChatDoors { ChatDoors(chats: self, models: script, orders: script, skills: script) }
    func send(_ ask: ChatAsk, in chat: ChatID) -> AsyncStream<ChatReply> { script.send(ask, in: chat) }
    func stop(_ chat: ChatID) async { script.stop(chat) }
    var allows: Set<ChatListAction> { script.allows }
    func chats(matching words: String, archived: Bool, after cursor: String?, limit: Int) async throws -> ChatPage {
        try await script.chats(matching: words, archived: archived, after: cursor, limit: limit)
    }
    func outline(of chat: ChatID) async throws -> [ChatOutline] { try await script.outline(of: chat) }
    func entries(of chat: ChatID) async throws -> [ChatEntry] {
        if isShut { for await _ in gate {} }
        return try await script.entries(of: chat)
    }
    func checks(of chat: ChatID) -> AsyncStream<ChatCheck> { script.checks(of: chat) }
    func branch(_ chat: ChatID, upTo message: UUID, into new: ChatID, title: String) async throws -> ChatID {
        try await script.branch(chat, upTo: message, into: new, title: title)
    }
    func rename(_ chat: ChatID, to title: String) async throws { try await script.rename(chat, to: title) }
    func archive(_ chats: Set<ChatID>, _ isArchived: Bool) async throws {}
    func delete(_ chats: Set<ChatID>) async throws { try await script.delete(chats) }
    func keepPrivate(_ chat: ChatID) async {}
}

@MainActor
private func source() -> [ChatSource] {
    [ChatSource(number: 1, item: SourceItem(ref: SourceRef(SourceKind("note"), "1"), time: Date(timeIntervalSince1970: 1),
                                            title: "Lanterna", text: "Orchard", address: URL(string: "https://example.com/a")),
                isCited: true)]
}

@MainActor
private func desk(step: Duration = .zero, clock: (() -> TimeInterval)? = nil,
                  ticks: ((CommandRulesModel) -> ChatTicks)? = nil) -> AssistantDesk {
    let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "invented."))
    let found = source()
    var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: step) { found }, store: shelf)
    if let clock { setup.clock = clock }
    if let ticks { setup.ticks = ticks }
    return AssistantDesk(setup)
}

@MainActor
final class ChatSessionTests: XCTestCase {
    func testAnAppWithoutDictationOrAPageForModelsHasNeitherControl() {
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "invented."))
        var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: .zero) { [] }, store: shelf)
        let full = ChatComposerOfSession(session: AssistantDesk(setup).open, openAnswers: {})
        XCTAssertNotNil(full.dictation)
        XCTAssertNotNil(full.actions.openAnswers)
        (setup.hasDictation, setup.hasAnswersPage) = (false, false)
        let bare = ChatComposerOfSession(session: AssistantDesk(setup).open, openAnswers: {})
        XCTAssertNil(bare.dictation)
        XCTAssertNil(bare.actions.openAnswers)
    }

    func testANewChatStandsInTheListWhileItsFirstAnswerRuns() async throws {
        let session = desk(step: .milliseconds(200))
        session.open.draft = "What about the lanterns?"
        session.open.send()
        func isListed() -> Bool { session.chats.contains { $0.id == session.open.id } }
        for _ in 0..<150 where !isListed() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(session.open.isBusy, "the answer still runs")
        XCTAssertTrue(isListed())
        session.open.stop()
        await session.settled()
    }

    /// The list scrolls to it and its button says so, also while the answer under it is not done.
    func testACardOfAHandOverWaitsAtTheEndOfTheList() {
        let chat = desk().open!
        func card(_ state: CommandTarget.State) -> ChatEntry {
            var target = CommandTarget(title: "Lanterns", detail: "Two are lit.", action: .own("Lanterns"))
            target.state = state
            var entry = ChatEntry(message: ChatMessage(role: .model, text: "Text before the card.", created: Date()))
            entry.orders = [ChatOrder(command: HandoverCard.command, targets: [target])]
            return entry
        }
        chat.show([card(.offered)])
        XCTAssertNil(chat.newestOffered, "no key presses it")
        XCTAssertTrue(chat.isWaitingForPress)
        XCTAssertEqual(ChatMessages<EmptyView, EmptyView>.latestTitle(waits: chat.isWaitingForPress), "Waiting for you")
        chat.show([card(.refused)])
        XCTAssertFalse(chat.isWaitingForPress)
        XCTAssertEqual(ChatMessages<EmptyView, EmptyView>.latestTitle(waits: false), "Latest")
    }

    /// A card that the app draws by itself takes no key, and its button waits all the same.
    func testACardThatNoKeyRunsIsOfferedAndAChoiceIsNot() {
        let chat = desk().open!
        func card(_ state: CommandTarget.State, isChoice: Bool = false) -> ChatEntry {
            var target = CommandTarget(title: "Lanterns", detail: "Two are lit.", action: .own("Lanterns"))
            target.state = state
            var entry = ChatEntry(message: ChatMessage(role: .model, text: "A task for you.", created: Date()))
            entry.orders = [ChatOrder(command: "invented.task", targets: [target, target], isChoice: isChoice)]
            return entry
        }
        chat.show([card(.offered)])
        XCTAssertTrue(chat.offersPress)
        chat.show([card(.offered, isChoice: true)])
        XCTAssertFalse(chat.offersPress, "the text above a choice is the answer")
        chat.show([card(.done(Date(), .once, undo: nil))])
        XCTAssertFalse(chat.offersPress)
    }

    func testASecondQuestionWaitsUntilTheFirstIsStored() async throws {
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "invented."))
        let talker = GatedTalker(ScriptedChat(store: shelf, step: .zero) { [] })
        let session = AssistantDesk(.inventedApp(talker: talker, store: shelf))
        talker.isShut = true
        session.open.draft = "First question about Lanterna"
        session.open.send()
        // The answer is written and stored by the script. Only the read of it waits.
        try await waitFor { session.open.live.reply?.state == .complete }
        session.open.draft = "Second question about Orchard"
        session.open.send()
        for _ in 0..<1_000 { await Task.yield() }
        XCTAssertEqual(session.open.waiting.map(\.question), ["Second question about Orchard"])
        XCTAssertTrue(session.open.isBusy)
        talker.open.finish()
        await session.settled()
        XCTAssertEqual(session.open.entries.filter { $0.message.role == .person }.map(\.message.text),
                       ["First question about Lanterna", "Second question about Orchard"])
        XCTAssertTrue(session.open.waiting.isEmpty)
    }

    func testAStopEndsTheTurnAndKeepsTheTextSoFar() async throws {
        let session = desk(step: .milliseconds(20))
        session.open.draft = "What about Lanterna?"
        session.open.send()
        try await waitFor { !(session.open.live.reply?.text.isEmpty ?? true) }
        session.open.stop()
        await session.settled()
        XCTAssertFalse(session.open.isBusy)
        let answer = try XCTUnwrap(session.open.entries.last?.message)
        XCTAssertEqual(answer.state, .stopped)
        XCTAssertFalse(answer.text.isEmpty)
    }

    func testWhatWasTypedStaysInTheFieldWhenAnotherChatOpens() async {
        let session = desk()
        session.open.draft = "half a sentence"
        let first = session.open.id
        session.newChat()
        XCTAssertNotEqual(session.open.id, first)
        XCTAssertEqual(session.open.draft, "half a sentence")
        XCTAssertEqual(session.chat(first).draft, "")
    }

    func testAKeyRunsNoCardThatWaitsForAPersonToReadIt() async throws {
        var now: TimeInterval = 100
        let session = desk(clock: { now }, ticks: { _ in ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false }) })
        session.open.draft = "open"
        session.open.send()
        await session.settled()
        let order = try XCTUnwrap(session.open.entries.last?.orders.first)
        now += 10
        session.open.commandReturn()
        for _ in 0..<1_000 { await Task.yield() }
        XCTAssertEqual(session.open.entries.last?.orders.first?.targets.map(\.state), order.targets.map(\.state))
        XCTAssertEqual(order.targets.map(\.state), [.offered])
    }

    /// No key presses the card of a handover: not Return, and not Command Return after it stood there.
    func testNoKeyPressesTheCardOfAHandover() async throws {
        var now: TimeInterval = 100
        let session = desk(clock: { now })
        session.open.draft = "open"
        session.open.send()
        await session.settled()
        var card = try XCTUnwrap(session.open.entries.last?.orders.first)
        card.command = HandoverCard.command
        session.open.replace(card)
        now += 10
        XCTAssertNil(session.open.newestOffered)
        session.open.commandReturn()
        for _ in 0..<1_000 { await Task.yield() }
        XCTAssertEqual(session.open.entries.last?.orders.first?.targets.map(\.state), [.offered])
    }

    func testAKeyRunsACardOnlyAfterItStoodThereForASecond() async throws {
        var now: TimeInterval = 100
        let session = desk(clock: { now })
        session.open.draft = "open"
        session.open.send()
        await session.settled()
        func state() -> [CommandTarget.State]? { session.open.entries.last?.orders.first?.targets.map(\.state) }
        session.open.runNewestOffered()
        for _ in 0..<1_000 { await Task.yield() }
        XCTAssertEqual(state(), [.offered])
        now += 1
        session.open.runNewestOffered()
        try await waitFor { state() != [.offered] && state() != [.running] }
        XCTAssertNotEqual(state(), [.offered])
    }

    func testWhatTheMicrophoneHearsNeverGoesIntoAnotherChat() async throws {
        let listener = WrittenListener(), hand = HandClock()
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { false }, mask: { $0 }, keys: AssistantKeys(prefix: "invented."))
        var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: .zero) { [] }, store: shelf)
        setup.dictation = dictation(listener, hand)
        let session = AssistantDesk(setup)
        session.dictation.press()
        try await waitFor { listener.opened == 1 }
        listener.say("about Lanterna")
        session.newChat()
        session.dictation.press()
        await session.dictation.settled()
        XCTAssertEqual(listener.cancelled, 1)
        XCTAssertFalse(session.open.draft.contains("Lanterna"))
    }
}
