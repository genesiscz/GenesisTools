import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

private let note = SourceKind("meeting")
private let line = SourceItem(ref: SourceRef(note, "m1#1"), time: Date(timeIntervalSince1970: 1_800_000_000),
                              title: "Budget line", text: "Priya wants the orchard sold.")

private struct Lines: SourceGiving {
    var kinds: Set<SourceKind> { [note] }
    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? {
        question.contains("orchard") ? Findings(text: line.text, items: [line]) : nil
    }
    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { [] }
    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        refs.contains(line.ref) ? [line.ref: line] : [:]
    }
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
}

private final class Sent: @unchecked Sendable {
    private let lock = NSLock()
    private var held: [RelayedChat] = []
    var all: [RelayedChat] { lock.withLock { held } }
    func add(_ one: RelayedChat) { lock.withLock { held.append(one) } }
}

final class EngineRelayTests: XCTestCase {
    private let chats = ChatMemory(ownedKinds: [])
    private let script = Script()
    private let sent = Sent()
    private let agent = RelayReceiver(id: "agent", name: "Codex", receiver: .app(key: "agent:codex", name: "Codex"),
                                      detail: "account work, folder orchard")

    private func engine(_ leaving: LeavingRule) -> ChatEngine {
        var plugin = AssistantPlugin(id: PluginID("meetings"), name: "Meetings", leaving: leaving)
        plugin.sources = [Lines()]
        var app = setup(script, [plugin], chats: chats)
        app.relay = { [sent] released, _ in
            sent.add(released.value)
            return .done(undo: nil)
        }
        script.usesTools = false
        return ChatEngine(app)
    }

    /// Two answers, written by a model of this Mac.
    private func talk(_ engine: ChatEngine, _ chat: ChatID) async throws {
        script.plan([.say("Apples are ripe.")], [.say("The orchard is to be sold.")])
        _ = try await last(engine.send("How are the apples?", in: chat))
        _ = try await last(engine.send("And the orchard?", in: chat))
    }

    func testARelayCardNamesTheAccountThatTheAppGives() async throws {
        let engine = engine(.afterYes(what: "Lines")), chat = ChatID()
        try await talk(engine, chat)
        let named = RelayReceiver(id: "agent", name: "Codex", receiver: .app(key: "agent:codex", name: "Codex"),
                                  detail: "folder orchard", account: "work")
        let offered = await engine.offerRelay(to: named, in: chat)
        XCTAssertEqual(offered?.order.notes, ["You asked.", "Account: work", "folder orchard"])
    }

    func testOnlyTheTickedRowsGoAndOnePressIsOneSend() async throws {
        let engine = engine(.afterYes(what: "Lines")), chat = ChatID()
        try await talk(engine, chat)
        let offered = await engine.offerRelay(to: agent, in: chat)
        let card = try XCTUnwrap(offered)
        XCTAssertEqual(card.order.targets.map(\.title), ["How are the apples?", "And the orchard?"])
        XCTAssertEqual(card.order.ticked, [1], "the last one is ticked")
        XCTAssertTrue(card.order.targets[1].detail.contains("The orchard is to be sold."), "the whole text")
        XCTAssertEqual(sent.all.count, 0, "a card sends nothing")
        _ = await engine.perform(card.order.id, targets: [1], in: chat, as: .once)
        XCTAssertEqual(sent.all.map { $0.turns.map(\.answer) }, [["The orchard is to be sold."]])
        XCTAssertFalse(String(describing: sent.all).contains("Apples"), "a row that was not ticked")
        _ = await engine.perform(card.order.id, targets: [0, 1], in: chat, as: .once)
        XCTAssertEqual(sent.all.count, 1, "the press is used up")
    }

    func testASourceThatStaysHereIsOnNoCard() async throws {
        let engine = engine(.staysHere), chat = ChatID()
        try await talk(engine, chat)
        let offered = await engine.offerRelay(to: agent, in: chat)
        XCTAssertEqual(offered?.order.targets.map(\.title), ["How are the apples?"])
    }

    /// A command of the app gets a press only for words that its card shows.
    func testAPressOfACommandCoversOnlyWhatItsCardShows() {
        let piece = ReleasePiece(id: .ref(line.ref), refs: [line.ref], text: line.text)
        var target = CommandTarget(title: "Task", detail: "New task: " + line.text, action: .own("file"))
        target.handing = CommandHanding(receiver: .app(key: "record:tracker", name: "Tracker"), pieces: [piece])
        XCTAssertNotNil(ChatEngine.handover(of: target))
        target.detail = "New task"
        XCTAssertNil(ChatEngine.handover(of: target), "a word that the card did not show")
    }

    func testRefusingTheCardSendsNothing() async throws {
        let engine = engine(.afterYes(what: "Lines")), chat = ChatID()
        try await talk(engine, chat)
        let offered = await engine.offerRelay(to: agent, in: chat)
        let card = try XCTUnwrap(offered)
        _ = await engine.refuse(card.order.id, in: chat)
        _ = await engine.perform(card.order.id, targets: [1], in: chat, as: .once)
        XCTAssertEqual(sent.all.count, 0)
    }
}

// MARK: - A hand-over to another model

/// A value that a test changes while the engine reads it.
private final class Box<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var held: Value
    init(_ value: Value) { held = value }
    var value: Value {
        get { lock.withLock { held } }
        set { lock.withLock { held = newValue } }
    }
}

/// An invented service with two accounts, each with the same models.
private struct Cloud: ChatProvider {
    let script: Script
    var model = "work/opus"
    var address = Box("https://example.com/v1")
    let about = ProviderAbout(id: "plan", name: "Claude", place: .internet(host: "example.com"),
                              fields: [ProviderField(id: "model", label: "Model", kind: .model)], keepsCopyBetween: true)

    func filled(with values: [String: String]) -> Self {
        var other = self
        other.model = values["model"] ?? model
        return other
    }

    func recipient() throws(ProviderProblem) -> Receiver {
        .service(Receiver.Address(provider: "plan", name: "Claude", url: URL(string: address.value)))
    }

    func traits() async throws(ProviderProblem) -> ModelTraits {
        let names = [("work/opus", "Opus"), ("home/opus", "Opus"), ("work/sonnet", "Sonnet")]
        return ModelTraits(languages: nil, contextTokens: 100_000,
                           models: names.map { ModelChoice(id: $0.0, leavesThisMac: true, name: $0.1) }, model: model)
    }

    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        AsyncThrowingStream { $0.finish() }
    }

    func chat(_ request: Released<ChatRequest>, run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> {
        ScriptedModel(script: script).chat(request, run: run)
    }
}

private struct ShelfLines: SourceGiving {
    let isErased: Box<Bool>
    var kinds: Set<SourceKind> { [note] }
    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? {
        !isErased.value && question.contains("orchard") ? Findings(text: line.text, items: [line]) : nil
    }
    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { [] }
    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        refs.contains(line.ref) && !isErased.value ? [line.ref: line] : [:]
    }
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { isErased.value ? refs.subtracting([line.ref]) : refs }
}

private let opus = ChatChoice.ID(provider: "plan", model: "work/opus")

/// Every word that is planted. One stands in each question and each answer of the three turns.
private let first = ["QUINCE-Q1", "QUINCE-A1"], second = ["PEAR-Q2", "PEAR-A2"], third = ["ORCHARD-Q3", "ORCHARD-A3"]

final class EngineHandOverTests: XCTestCase {
    private let chats = ChatMemory(ownedKinds: [])
    private let local = Script()
    private let cloud = Script()
    private let rule = Box(LeavingRule.afterYes(what: "Lines"))
    private let isErased = Box(false)
    private let privates = Box(Set<ChatID>())
    private let address = Box("https://example.com/v1")
    private var chat = ChatID()

    private func engine(cover: @escaping @Sendable (String) -> String = { $0 }) -> ChatEngine {
        var plugin = AssistantPlugin(id: PluginID("meetings"), name: "Meetings", leaving: rule.value)
        plugin.sources = [ShelfLines(isErased: isErased)]
        plugin.leavingNow = { [rule] in rule.value }
        var app = setup(local, [plugin], chats: chats)
        app.providers = [ScriptedModel(script: local), Cloud(script: cloud, address: address)]
        app.covered = cover
        app.remembersNothing = { [privates] in privates.value.contains($0) }
        local.usesTools = false
        return ChatEngine(app)
    }

    /// Three answers of the model of this Mac. The last one used a line of a meeting, which asks.
    private func talk(_ engine: ChatEngine) async throws {
        local.plan([.say("QUINCE-A1")], [.say("PEAR-A2")], [.say("ORCHARD-A3 [1]")])
        for question in [first[0], second[0], third[0] + " the orchard"] {
            _ = try await last(engine.send(question, in: chat))
        }
        await engine.refreshChoices(for: chat, all: true)
        cloud.plan([.say("Fine.")])
    }

    private func offer(_ engine: ChatEngine, to model: ChatChoice.ID = opus) async throws -> ChatOrder {
        let card = await engine.offerHandOver(to: model, in: chat)
        return try XCTUnwrap(card).order
    }

    /// The card, and its press with the rows of the quince and of the orchard.
    private func handOver(_ engine: ChatEngine, rows: [Int] = [0, 2]) async throws -> (order: ChatOrder, new: ChatID) {
        let card = try await offer(engine)
        let pressed = await engine.perform(card.id, targets: rows, in: chat, as: .once)
        let order = try XCTUnwrap(pressed)
        return (order, try XCTUnwrap(order.continues))
    }

    /// One question. A card that waits is left out, and it is returned, so that no test hangs on one.
    private func ask(_ engine: ChatEngine, _ question: String, _ id: ChatID) async throws -> (reply: ChatReply, cards: [ChatOrder]) {
        var reply: ChatReply?, cards: [ChatOrder] = []
        for await next in engine.send(question, in: id) {
            reply = next
            for order in next.orders where order.targets.contains(where: { $0.state == .offered })
                && !cards.contains(where: { $0.id == order.id }) {
                cards.append(order)
                _ = await engine.refuse(order.id, in: id)
            }
        }
        return (try XCTUnwrap(reply), cards)
    }

    /// Every byte of every request that a model outside got.
    private var outside: String { cloud.requests.map { String(describing: $0) }.joined(separator: "\n") }

    private func assertOutside(has: [String] = [], lacks: [String] = [], file: StaticString = #filePath, line: UInt = #line) {
        for word in has { XCTAssertTrue(outside.contains(word), "\(word) is missing", file: file, line: line) }
        for word in lacks { XCTAssertFalse(outside.contains(word), "\(word) left", file: file, line: line) }
    }

    func testTheCardNamesTheModelTheCompanyAndTheAccountAndSaysWhatAPressDoes() async throws {
        let engine = engine()
        try await talk(engine)
        let card = try await offer(engine)
        XCTAssertEqual(card.app, "Claude Opus")
        XCTAssertEqual(card.title, "Continue with Claude Opus?")
        XCTAssertEqual(card.notes, ["You asked.", "Account: work",
                                    "Opens a new chat with Claude Opus. These go along with your first question."])
        XCTAssertEqual(card.targets.map(\.title), [first[0], second[0], third[0] + " the orchard"])
        XCTAssertEqual(card.ticked, [2])
        XCTAssertNotNil(card.continues)
    }

    /// Nothing leaves for the model of this Mac, so no row warns about what it was made from.
    func testAHandOverToTheModelOfThisMacWarnsOfNothing() async throws {
        let engine = engine()
        try await talk(engine)
        let outside = try await offer(engine)
        XCTAssertNotNil(outside.targets.last?.warning, "a row for a model outside says that it was made from things that ask")
        await engine.choose(opus, for: chat)
        let here = try await offer(engine, to: ChatChoice.ID(provider: "scripted"))
        XCTAssertEqual(here.targets.map(\.warning), [nil, nil, nil])
    }

    func testTheChatsOwnModelAndAnAppWithoutItAreNotOffered() async throws {
        let engine = engine()
        try await talk(engine)
        let own = await engine.offerHandOver(to: ChatChoice.ID(provider: "scripted"), in: chat)
        XCTAssertNil(own)
        let app = await engine.offerRelay(to: RelayReceiver(id: "a", name: "A", receiver: .thisMac), in: chat)
        XCTAssertNil(app, "without the closure of the app there is no relay to an agent")
    }

    func testNothingIsInAnyRequestAtThePress() async throws {
        let engine = engine()
        try await talk(engine)
        let asked = local.requests.count
        let handed = try await handOver(engine)
        XCTAssertEqual(cloud.requests.count, 0)
        XCTAssertEqual(local.requests.count, asked)
        XCTAssertEqual(handed.order.targets.map { if case .done = $0.state { true } else { false } }, [true, false, true])
    }

    func testTheFirstQuestionTakesTheTickedTurnsAlongWithoutASecondCard() async throws {
        let engine = engine()
        try await talk(engine)
        let new = try await handOver(engine).new
        let asked = try await ask(engine, "And now?", new)
        XCTAssertEqual(asked.cards.count, 0)
        XCTAssertEqual(cloud.requests.count, 1)
        XCTAssertEqual(cloud.requests[0].history.map(\.answer), ["QUINCE-A1", "ORCHARD-A3 [1]"])
        XCTAssertEqual(cloud.requests[0].model, "plan/work/opus")
        assertOutside(has: first + third, lacks: second)
    }

    func testAnotherModelOrAccountInTheNewChatAsksAgain() async throws {
        for other in ["home/opus", "work/sonnet"] {
            chat = ChatID()
            let engine = engine()
            try await talk(engine)
            let new = try await handOver(engine).new
            await engine.choose(ChatChoice.ID(provider: "plan", model: other), for: new)
            let before = cloud.requests.count
            let asked = try await ask(engine, "And now?", new)
            XCTAssertEqual(asked.cards.count, 1, other)
            XCTAssertEqual(asked.cards.first?.targets.map(\.title), [third[0] + " the orchard"])
            let sent = cloud.requests.dropFirst(before).map { String(describing: $0) }.joined()
            XCTAssertFalse(sent.contains("ORCHARD"), other)
        }
    }

    func testASourceSetToNeverBetweenThePressAndTheQuestionStaysAndIsSaid() async throws {
        let engine = engine()
        try await talk(engine)
        let new = try await handOver(engine).new
        rule.value = .staysHere
        let asked = try await ask(engine, "And now?", new)
        XCTAssertEqual(asked.cards.count, 0)
        XCTAssertEqual(asked.reply.state, .complete)
        XCTAssertEqual(asked.reply.leftOut, ["Earlier answers"])
        assertOutside(has: first, lacks: third + second)
    }

    func testASourceThatWasErasedBetweenThePressAndTheQuestionDoesNotGo() async throws {
        for isTold in [true, false] {
            isErased.value = false
            chat = ChatID()
            let engine = engine()
            try await talk(engine)
            let new = try await handOver(engine).new
            isErased.value = true
            if isTold { await engine.erased([line.ref]) }
            _ = try await ask(engine, "And now?", new)
            assertOutside(lacks: third + second)
        }
    }

    func testASourceErasedBeforeThePressMakesNoChat() async throws {
        let engine = engine()
        try await talk(engine)
        let card = try await offer(engine)
        isErased.value = true
        let pressed = await engine.perform(card.id, targets: [2], in: chat, as: .once)
        XCTAssertNotNil(pressed?.targets[2].state.failure)
        let messages = try await chats.messages(of: try XCTUnwrap(card.continues))
        XCTAssertEqual(messages.count, 0)
    }

    func testAfterARestartTheCopiedAnswersStayAndThatIsSaid() async throws {
        let before = engine()
        try await talk(before)
        let new = try await handOver(before).new
        let engine = engine()
        await engine.refreshChoices(for: new, all: true)
        await engine.choose(opus, for: new)
        let asked = try await ask(engine, "And now?", new)
        XCTAssertEqual(asked.cards.count, 0)
        XCTAssertEqual(asked.reply.leftOut, ["Earlier answers"])
        assertOutside(lacks: ["ORCHARD"] + second)
    }

    func testTheSourcesOfATurnOpenFromTheNewChatAndItHasTheOldTitle() async throws {
        let engine = engine()
        try await talk(engine)
        let new = try await handOver(engine).new
        let entries = try await engine.entries(of: new)
        XCTAssertEqual(entries.map(\.message.text), [first[0], "QUINCE-A1", third[0] + " the orchard", "ORCHARD-A3 [1]"])
        XCTAssertEqual(entries.last?.sources.map(\.item.title), ["Budget line"])
        let titles = try await engine.chats(matching: "", archived: false, after: nil, limit: 10).chats
        XCTAssertEqual(titles.first { $0.id == new }?.title, titles.first { $0.id == chat }?.title)
        XCTAssertNotNil(titles.first { $0.id == new })
    }

    func testAPrivateChatMakesAPrivateChatOrNone() async throws {
        let engine = engine()
        try await talk(engine)
        privates.value = [chat]
        var card = try await offer(engine)
        let refused = await engine.perform(card.id, targets: [2], in: chat, as: .once)
        XCTAssertNotNil(refused?.targets[2].state.failure, "nobody told the store that the new chat is private")
        let none = try await chats.messages(of: try XCTUnwrap(card.continues))
        XCTAssertEqual(none.count, 0)
        card = try await offer(engine)
        privates.value = [chat, try XCTUnwrap(card.continues)]
        let pressed = await engine.perform(card.id, targets: [2], in: chat, as: .once)
        XCTAssertNil(pressed?.targets[2].state.failure)
    }

    func testAnAnswerOfAModelOutsideIsLeftOutOnceItsSourceStays() async throws {
        rule.value = .afterRelease(what: "Lines")
        let engine = engine()
        await engine.refreshChoices(for: chat, all: true)
        await engine.choose(opus, for: chat)
        cloud.plan([.say("ORCHARD-A3 [1]")], [.say("Fine.")])
        _ = try await ask(engine, "The orchard?", chat)
        rule.value = .staysHere
        let asked = try await ask(engine, "And now?", chat)
        XCTAssertEqual(asked.reply.state, .complete)
        XCTAssertEqual(asked.reply.leftOut, ["Earlier answers"])
        XCTAssertEqual(cloud.requests.count, 2)
        XCTAssertEqual(cloud.requests.last?.history.count, 0)
    }

    func testASourceSetToNeverBeforeThePressMakesNoChat() async throws {
        let engine = engine()
        try await talk(engine)
        let card = try await offer(engine)
        rule.value = .staysHere
        let pressed = await engine.perform(card.id, targets: [0, 2], in: chat, as: .once)
        XCTAssertNotNil(pressed?.targets[2].state.failure)
        let messages = try await chats.messages(of: try XCTUnwrap(card.continues))
        XCTAssertEqual(messages.count, 0)
    }

    func testAnotherAddressSinceTheCardMakesNoChat() async throws {
        let engine = engine()
        try await talk(engine)
        let card = try await offer(engine)
        address.value = "https://example.org/v1"
        let pressed = await engine.perform(card.id, targets: [2], in: chat, as: .once)
        XCTAssertNotNil(pressed?.targets[2].state.failure)
        let messages = try await chats.messages(of: try XCTUnwrap(card.continues))
        XCTAssertEqual(messages.count, 0)
    }

    func testAQuestionThatNobodyTypedInTheNewChatTakesNoneOfWhatAsks() async throws {
        let engine = engine()
        try await talk(engine)
        let new = try await handOver(engine).new
        for await _ in engine.send(ChatAsk("A routine.", byItself: true), in: new) {}
        assertOutside(lacks: ["ORCHARD"] + second)
    }

    func testOneCardMakesOneChatAndALeftOutCardNone() async throws {
        let engine = engine()
        try await talk(engine)
        let card = try await offer(engine)
        _ = await engine.refuse(card.id, in: chat)
        _ = await engine.perform(card.id, targets: [2], in: chat, as: .once)
        let messages = try await chats.messages(of: try XCTUnwrap(card.continues))
        XCTAssertEqual(messages.count, 0)
    }

    func testTakingItBackEndsTheYesInTheNewChat() async throws {
        let engine = engine()
        try await talk(engine)
        let handed = try await handOver(engine)
        _ = await engine.undo(handed.order.id, target: 2, in: chat)
        let asked = try await ask(engine, "And now?", handed.new)
        XCTAssertEqual(asked.cards.count, 1)
        assertOutside(lacks: ["ORCHARD-A3"])
    }

    func testTheNewChatHoldsTheWordsAsTheCardShowedThem() async throws {
        let engine = engine(cover: { $0.replacingOccurrences(of: "KEY-123", with: "[key]") })
        local.plan([.say("The key is KEY-123.")])
        _ = try await last(engine.send("What is KEY-123?", in: chat))
        await engine.refreshChoices(for: chat, all: true)
        cloud.plan([.say("Fine.")])
        let new = try await handOver(engine, rows: [0]).new
        _ = try await ask(engine, "And now?", new)
        assertOutside(has: ["[key]"], lacks: ["KEY-123"])
    }

    /// An answer that followed one that asks, on the model of this Mac, stays for good. The card says that it is not on it.
    func testAnAnswerThatIsOnNoRowIsCounted() async throws {
        let engine = engine()
        local.plan([.say("ORCHARD-A3 [1]")], [.say("PEAR-A2")])
        _ = try await last(engine.send("The orchard?", in: chat))
        _ = try await last(engine.send("Shorter.", in: chat))
        await engine.refreshChoices(for: chat, all: true)
        let card = try await offer(engine)
        XCTAssertEqual(card.targets.map(\.title), ["The orchard?"])
        XCTAssertEqual(card.notes.last, "1 earlier answer stays in this chat and is not on this card.")
    }
}

private extension CommandTarget.State {
    var failure: String? { if case .failed(let why) = self { why } else { nil } }
}
