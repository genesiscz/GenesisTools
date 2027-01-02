import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

// One test for each protection of the engine. The app is invented: an orchard whose notes can be erased or kept here.

/// The notes of the invented orchard. A note can be erased, and an application can be kept on this Mac.
private final class Grove: SourceGiving, @unchecked Sendable {
    private let lock = NSLock()
    private var held: [SourceItem] = []
    private var here: Set<String> = []

    var kinds: Set<SourceKind> { [tree] }

    @discardableResult
    func add(_ text: String, title: String = "Lanterna", place: String? = nil, address: String? = nil) -> SourceItem {
        let item = SourceItem(ref: SourceRef(tree, UUID()), time: Date(), title: title, text: text, place: place,
                              facts: address.map { [NamedValue("address", $0)] } ?? [])
        lock.withLock { held.append(item) }
        return item
    }

    func add(_ item: SourceItem) { lock.withLock { held.append(item) } }
    func erase(_ ref: SourceRef) { lock.withLock { held.removeAll { $0.ref == ref } } }
    func keepHere(_ place: String) { lock.withLock { _ = here.insert(place) } }
    private var all: [SourceItem] { lock.withLock { held } }

    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? {
        let items = all
        guard !items.isEmpty else { return nil }
        // What the person attached reaches a model through a plug-in, and only as far as the turn tells it.
        let attached = try await turn.earlier().value.attachments.compactMap { attachment -> String? in
            if case .answer(_, let text, _, _) = attachment { text } else { nil }
        }
        let text = attached + zip(turn.numbers(ahead: items.map(\.ref)), items).map { "[\($0.number)] \($1.text)" }
        return Findings(text: text.joined(separator: "\n"), items: items)
    }

    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { all }

    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        let kept = lock.withLock { here }
        let shown = all.filter { refs.contains($0.ref) && (receiver == .thisMac || !kept.contains($0.place ?? "")) }
        return Dictionary(shown.map { ($0.ref, $0) }) { first, _ in first }
    }

    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs.intersection(all.map(\.ref)) }
}

/// The rules of the door. It writes down what left.
private final class Log: ReleaseRules, @unchecked Sendable {
    private let lock = NSLock()
    private var held: [Leaving] = []
    var entries: [Leaving] { lock.withLock { held } }

    func covered(_ text: String) -> String { Redactor.redact(text).text }
    func ready() async throws(ReleaseRefusal) {}
    func reserve(_ leaving: Leaving) async throws(ReleaseRefusal) {}
    func hasAccess(_ receiver: Receiver) async -> Bool { true }
    func record(_ leaving: Leaving) async throws(ReleaseRefusal) { lock.withLock { held.append(leaving) } }
    func free(_ leaving: Leaving) async {}
}

private struct FailingRunner: CommandRunner {
    func run(_ action: CommandAction) async -> CommandOutcome { .failed("The window of Priya is closed.") }
}

/// An owner that the app closed after the engine made its list.
private struct ClosedOwner: ReleaseOwner {
    let id: PluginID
    let kinds: Set<SourceKind> = []
    let leaving = LeavingRule.staysHere
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
}

/// A provider that is another service, for an answer that it wrote earlier.
private struct FarModel: ChatProvider {
    let about = ProviderAbout(id: "remote", name: "Far", place: .internet(host: "far.example"))

    func filled(with values: [String: String]) -> Self { self }
    func recipient() throws(ProviderProblem) -> Receiver { .thisMac }
    func traits() async throws(ProviderProblem) -> ModelTraits { ModelTraits(languages: nil, contextTokens: 100_000, usesTools: true) }
    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> { AsyncThrowingStream { $0.finish() } }
    func chat(_ request: Released<ChatRequest>, run: @escaping @Sendable (ToolCall) async throws -> Released<ToolResult>)
        -> AsyncThrowingStream<ChatEvent, any Error> { AsyncThrowingStream { $0.finish() } }
}

/// A provider that keeps the function that runs a tool, and calls none.
private final class HoldingModel: ChatProvider, @unchecked Sendable {
    typealias Run = @Sendable (ToolCall) async throws -> Released<ToolResult>
    private let lock = NSLock()
    private var held: Run?
    private let hangs: Bool
    var run: Run? { lock.withLock { held } }

    init(hangs: Bool) { self.hangs = hangs }

    let about = ProviderAbout(id: "scripted", name: "Scripted", place: .thisMac)
    func filled(with values: [String: String]) -> HoldingModel { self }
    func recipient() throws(ProviderProblem) -> Receiver { .thisMac }
    func traits() async throws(ProviderProblem) -> ModelTraits { ModelTraits(languages: nil, contextTokens: 100_000, usesTools: true) }
    func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> { AsyncThrowingStream { $0.finish() } }

    func chat(_ request: Released<ChatRequest>, run: @escaping Run) -> AsyncThrowingStream<ChatEvent, any Error> {
        lock.withLock { held = run }
        let hangs = hangs
        return AsyncThrowingStream { continuation in
            continuation.yield(.text("Priya."))
            if !hangs { continuation.finish() }
        }
    }
}

private actor TurnOrder {
    var names: [String] = []
    func add(_ name: String) { names.append(name) }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    func add() { lock.withLock { count += 1 } }
}

private final class Heard: @unchecked Sendable {
    private let lock = NSLock()
    private var held: [[String]] = []
    var all: [[String]] { lock.withLock { held } }
    func add(_ words: [String]) { lock.withLock { held.append(words) } }
}

private struct PartTool: AssistantTool {
    var spec = ToolSpec(name: "orchard", words: "Looks into the orchard.", parameters: [])
    let output: @Sendable () throws -> ToolOutput

    init(_ output: @escaping @Sendable () throws -> ToolOutput) { self.output = output }
    func title(of call: ToolCall, isDone: Bool) -> String { "Orchard" }
    func run(_ call: ToolCall, in turn: any ChatTurn) async throws -> ToolOutput { try output() }
}

private struct PartAnswer: CodedAnswer {
    let moment = CodedMoment.afterAccess
    let reply: @Sendable (any ChatTurn) async throws -> CodedReply?

    init(_ reply: @escaping @Sendable (any ChatTurn) async throws -> CodedReply?) { self.reply = reply }
    func answer(in turn: any ChatTurn) async throws -> CodedReply? { try await reply(turn) }
}

private struct PartSource: SourceGiving {
    let kinds: Set<SourceKind>
    let found: @Sendable () -> Findings?

    init(kind: String? = nil, _ found: @escaping @Sendable () -> Findings?) {
        kinds = kind.map { [SourceKind($0)] } ?? []
        self.found = found
    }

    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? { found() }
    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { [] }

    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        Dictionary(uniqueKeysWithValues: refs.map { ($0, SourceItem(ref: $0, time: .distantPast)) })
    }

    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
}

private struct PartReader: SmallModelReading {
    var answer: String?
    var question: String?
    var hint: String?
    var wanted: SourceItem?
    var heard: Heard?

    func whole(_ question: String, after questions: [String], attached: Bool) async -> String { question }
    func attached(in turn: any ChatTurn) async throws -> String { "" }
    func hint(for question: String) -> String? { hint }
    func planning(in turn: any ChatTurn) -> String { "Read the question." }

    private func reading() -> SmallReading {
        var reading = SmallReading(
            text: "Lanterna: Priya on Friday.", items: [], guide: "Answer from the note.", lines: nil, question: question,
            earlierTurns: 3, plain: "", mayRepeat: true) {
            SmallReading.Checked(text: $0, isUnchecked: true, modelCharacters: $0.count)
        }
        reading.answer = answer
        return reading
    }

    func understand(_ plan: ChatPlan, _ ask: SmallAsk, in turn: any ChatTurn) async throws -> SmallUnderstood {
        SmallUnderstood(kind: .history, arguments: [], language: nil) {
            var first = reading()
            if let wanted, let heard {
                let after = reading()
                first.wordsWanted = SmallReading.WordsWanted(
                    guide: "Name other words.", question: "Words of the person: lamps", items: [wanted]) { words in
                    heard.add(words)
                    return after
                }
            }
            return first
        }
    }
}

final class EngineProtectionTests: XCTestCase {
    private let grove = Grove()
    /// The notes of the orchard live in the store, as the sources of an app can do, so an erase hides an answer.
    private let chats = ChatMemory(ownedKinds: [tree])
    private let chat = ChatID()
    private let runner = Recorder()
    private let script = Script()
    private let log = Log()
    private let mayLeave = LeavingRule.afterRelease(what: "Invented notes")
    private let key = "sk-ant-api03-" + String(repeating: "a", count: 90)
    private let server = Receiver.program(.init(provider: "scripted", name: "Scripted", url: URL(string: "http://127.0.0.1:11434")))

    private func plugin(_ leaving: LeavingRule, _ name: String = "orchard") -> AssistantPlugin {
        AssistantPlugin(id: PluginID(name), name: "Orchard", leaving: leaving)
    }

    /// The plug-in of the notes, whose owner takes erased and kept ones out.
    private var notes: AssistantPlugin {
        var plugin = plugin(mayLeave, "notes")
        plugin.sources = [grove]
        return plugin
    }

    private func engine(_ plugins: [AssistantPlugin], providers: [any AnswerProvider]? = nil,
                        onlyThisMac: Bool = false, commands: Bool = false) -> ChatEngine {
        var app = setup(script, [], chats: chats)
        app.plugins = { _ in plugins }
        app.door = { [log] in ReleaseDoor(owners: $0, rules: log) }
        app.providers = providers ?? [ScriptedModel(script: script), FarModel()]
        app.covered = { Redactor.redact($0).text }
        app.onlyThisMac = { onlyThisMac }
        if commands { app.commands = desk(runner) }
        return ChatEngine(app)
    }

    private func engine(_ plugins: AssistantPlugin...) -> ChatEngine { engine(plugins, providers: nil) }

    private func ask(_ question: String, _ engine: ChatEngine, with attachments: [ChatAttachment] = []) async throws -> ChatReply {
        try await last(engine.send(question, in: chat, with: attachments))
    }

    private func lastStored() async throws -> ChatMessage {
        let messages = await chats.messages(of: chat)
        return try XCTUnwrap(messages.last { $0.role == .model })
    }

    private func sayingAgain(_ leaving: LeavingRule) -> AssistantPlugin {
        var orchard = plugin(leaving)
        orchard.answers = [PartAnswer { turn in
            if turn.question == "First?" { return CodedReply(text: "Priya on Friday.", items: [], staysHere: true) }
            guard turn.question == "Again?" else { return nil }
            let said = try await turn.earlier().value.turns.last?.answer
            return CodedReply(text: said ?? "Nothing.", items: [])
        }]
        return orchard
    }
    func testCodeHearsOnlyWhatTheChosenModelMayBeToldOf() async throws {
        let engine = engine(sayingAgain(mayLeave))
        _ = try await ask("First?", engine)
        script.recipient = server
        let again = try await ask("Again?", engine)
        XCTAssertEqual(again.text, "Nothing.")
    }

    func testASumThatStaysHereIsLeftOutForAServiceAndMarksTheAnswerHere() async throws {
        script.usesTools = false
        var total = SourceItem(ref: SourceRef(tree, UUID()), time: Date(), text: "4200 EUR")
        total.staysHere = true
        let sum = total
        var orchard = plugin(mayLeave)
        orchard.sources = [PartSource {
            var found = Findings(text: "The sum of the lamps.", items: [])
            found.totals = [sum]
            return found
        }]
        script.plan([.say("The lamps cost 4200 EUR.")], [.say("I do not know.")])
        _ = try await ask("What do the lamps cost?", engine(orchard))
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
        script.recipient = server
        await chats.delete(chat)
        _ = try await ask("What do the lamps cost?", engine(orchard))
        XCTAssertEqual(script.requests.last?.found.contains("sum of the lamps"), false)
    }

    /// A chat with one card over one note.
    private func carded() async throws -> (ChatEngine, ChatOrder, SourceItem) {
        let item = grove.add("review", title: "Lanterna lamps", address: "https://example.com/lamps")
        script.usesTools = false
        let engine = engine([notes], commands: true)
        let reply = try await ask("open the page about Lanterna lamps", engine)
        return (engine, try XCTUnwrap(reply.orders.first), item)
    }

    func testACardLooksAtItsSourceBeforeItRuns() async throws {
        let (engine, order, item) = try await carded()
        grove.erase(item.ref)
        _ = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(runner.actions, [])
    }

    func testTheCardsOfAnErasedAnswerGoWithIt() async throws {
        let (engine, order, item) = try await carded()
        grove.erase(item.ref)
        await chats.sourcesErased([item.ref])
        _ = try await engine.entries(of: chat)
        let pressed = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertNil(pressed)
    }

    /// The reason can hold words of what was read: the error of a program that answers names it.
    func testWhyAnAnswerFailedGoesWithTheSourceThatItRead() async throws {
        script.usesTools = false
        let item = grove.add("The fence costs 4200 EUR.", title: "Fence offer")
        script.plan([.fail(ProviderProblem(words: "Too long: Fence offer."))])
        let engine = engine(notes)
        let reply = try await ask("What does the fence cost?", engine)
        XCTAssertEqual(reply.state, .failed)
        let kept = try await lastStored()
        XCTAssertEqual(kept.failureReason, "Too long: Fence offer.")
        XCTAssertEqual(kept.used.map(\.source), [item.ref])
        await chats.sourcesErased([item.ref])
        let after = try await lastStored()
        XCTAssertEqual(after.state, .removed)
        XCTAssertFalse(after.text.contains("Fence"), after.text)
        let entry = try await engine.entries(of: chat).last
        XCTAssertNil(entry?.note)
        XCTAssertEqual(entry?.message.text.contains("Fence"), false)
    }

    func testAnOldNumberThatIsSaidAgainIsASourceOfTheNewAnswer() async throws {
        script.usesTools = false
        let item = grove.add("The fence costs 4200 EUR.", title: "Fence offer")
        var orchard = notes
        let asked = Counter()
        orchard.sources = [PartSource(kind: "tree") {
            defer { asked.add() }
            return asked.value == 0 ? Findings(text: "[1] The fence costs 4200 EUR.", items: [item]) : nil
        }]
        script.plan([.say("The fence costs 4200 EUR [1].")], [.say("It was 4200 EUR [1].")])
        let engine = engine(orchard)
        _ = try await ask("What does the fence cost?", engine)
        let reply = try await ask("Say it again", engine)
        XCTAssertEqual(reply.sources.map(\.item.ref), [item.ref])
        XCTAssertEqual(reply.sources.map(\.isCited), [true])
    }

    func testAToolOfAPluginThatStaysHereMarksTheAnswerAlsoWhenItFails() async throws {
        for fails in [false, true] {
            await chats.delete(chat)
            var orchard = plugin(fails ? mayLeave : .staysHere)
            orchard.tools = [PartTool {
                if fails { throw ChatStoreError.gone(ChatID()) }
                return ToolOutput(text: "Priya.", items: [])
            }]
            script.plan([.call("orchard", [:]), .say("Priya on Friday.")])
            _ = try await ask("Who comes?", engine(orchard))
            let stored = try await lastStored()
            XCTAssertTrue(stored.staysHere, "fails: \(fails)")
        }
    }

    func testAProviderNamesItselfAndNobodyElse() async throws {
        script.recipient = .service(.init(provider: "remote", name: "Far", url: URL(string: "https://far.example")))
        let reply = try await ask("Who comes?", engine([]))
        XCTAssertTrue(script.requests.isEmpty)
        XCTAssertTrue(reply.note?.contains("does not say clearly where it runs") == true, reply.note ?? "no note")
    }

    func testCodeThatSaysAnOldAnswerAgainKeepsItsMark() async throws {
        let engine = engine(sayingAgain(mayLeave))
        _ = try await ask("First?", engine)
        let again = try await ask("Again?", engine)
        XCTAssertEqual(again.text, "Priya on Friday.")
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    func testASmallModelWithoutTheHistoryKeepsTheMarkOfWhatItHeard() async throws {
        var orchard = sayingAgain(mayLeave)
        orchard.smallReader = PartReader()
        let engine = engine(orchard)
        _ = try await ask("First?", engine)
        script.isSmall = true
        script.plan([.say("Priya on Friday.")])
        _ = try await ask("Say it once more", engine)
        XCTAssertEqual(script.requests.last?.history.last?.answer, "Priya on Friday.")
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    func testALargeModelWithoutTheHistoryKeepsTheMarkOfWhatItHeard() async throws {
        let engine = engine(sayingAgain(mayLeave))
        _ = try await ask("First?", engine)
        script.plan([.say("Priya on Friday.")])
        _ = try await ask("Say it once more", engine)
        XCTAssertEqual(script.requests.last?.history.last?.answer, "Priya on Friday.")
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    func testWhatASourceFoundThatStaysHereMarksTheAnswer() async throws {
        script.usesTools = false
        for (leaving, says) in [(LeavingRule.staysHere, false), (mayLeave, true)] {
            await chats.delete(chat)
            var orchard = plugin(leaving)
            orchard.sources = [PartSource {
                var found = Findings(text: "Priya on Friday.", items: [])
                found.staysHere = says
                return found
            }]
            script.plan([.say("Priya on Friday.")])
            _ = try await ask("Who comes?", engine(orchard))
            let stored = try await lastStored()
            XCTAssertTrue(stored.staysHere, "\(leaving)")
        }
    }
    func testAnAnswerByCodeOfAPluginThatStaysHereIsMarked() async throws {
        var orchard = plugin(.staysHere)
        orchard.answers = [PartAnswer { _ in CodedReply(text: "Priya on Friday.", items: []) }]
        _ = try await ask("Who comes?", engine(orchard))
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    /// No model wrote an answer by code, so it names the plug-in that did, also in the stored message.
    func testAnAnswerByCodeNamesItsPluginAndNoModel() async throws {
        var orchard = plugin(mayLeave)
        orchard.answers = [PartAnswer { _ in CodedReply(text: "Priya on Friday.", items: []) }]
        let reply = try await ask("Who comes?", engine(orchard))
        XCTAssertEqual(reply.work.byPlugin, orchard.name)
        XCTAssertNil(reply.work.model)
        let stored = try await lastStored()
        XCTAssertEqual(stored.writtenByCode, orchard.name)
        script.plan([.say("Fine.")])
        let written = try await ask("And you?", engine(plugin(mayLeave)))
        XCTAssertNil(written.work.byPlugin)
        let ofAModel = try await lastStored()
        XCTAssertNil(ofAModel.writtenByCode)
    }
    func testAnAnswerThatNamesASourceThatStaysHereIsMarked() async throws {
        var item = grove.add("review")
        item.staysHere = true
        grove.erase(item.ref)
        grove.add(item)
        let named = item
        var orchard = plugin(mayLeave)
        orchard.answers = [PartAnswer { _ in CodedReply(text: "Priya [1].", items: [named]) }]
        _ = try await ask("Who comes?", engine(orchard, notes))
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    func testAToolOutputThatStaysHereMarksTheAnswer() async throws {
        var orchard = plugin(mayLeave)
        orchard.tools = [PartTool {
            var output = ToolOutput(text: "Priya on Friday.", items: [])
            output.staysHere = true
            return output
        }]
        script.plan([.call("orchard", [:]), .say("Priya on Friday.")])
        _ = try await ask("Who comes?", engine(orchard))
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    func testAnAnswerByCodeOfASmallReaderThatStaysHereIsMarked() async throws {
        var orchard = plugin(.staysHere)
        orchard.smallReader = PartReader(answer: "Priya on Friday.")
        script.isSmall = true
        let engine = engine(orchard)
        let reply = try await ask("Who comes?", engine)
        XCTAssertEqual(reply.text, "Priya on Friday.")
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
    }
    func testAnAnswerWithACardOverWhatStaysHereIsToldToNoOtherModel() async throws {
        var item = grove.add("review", title: "Lanterna lamps", address: "https://example.com/lamps")
        item.staysHere = true
        grove.erase(item.ref)
        grove.add(item)
        script.usesTools = false
        let engine = engine([notes], commands: true)
        let reply = try await ask("open the page about Lanterna lamps", engine)
        XCTAssertFalse(reply.orders.isEmpty)
        script.recipient = server
        script.plan([.say("I do not know.")])
        _ = try await ask("And what did you say?", engine)
        XCTAssertEqual(script.requests.last?.history, [])
    }
    func testAnAttachedAnswerThatStaysHereGivesNoOtherModelItsWords() async throws {
        let source = grove.add("review", place: "Safari").ref
        let attached = ChatAttachment.answer(question: "The fence?", text: "The fence costs 4200 EUR.", sources: [source], staysHere: true)
        let engine = engine(notes)
        script.usesTools = false
        script.plan([.say("Yes.")], [.say("I do not know.")])
        _ = try await ask("Is that right?", engine, with: [attached])
        XCTAssertTrue(script.requests.last?.found.contains("4200") == true, "control: this Mac gets the words")
        let stored = try await lastStored()
        XCTAssertTrue(stored.staysHere)
        script.recipient = server
        _ = try await last(engine.send("Is that right?", in: ChatID(), with: [attached]))
        XCTAssertEqual(script.requests.count, 2)
        XCTAssertEqual(script.requests.last?.found.contains("4200"), false)
    }
    func testAnApplicationThatIsKeptHereLaterTakesItsOldAnswerFromOtherModels() async throws {
        grove.add("The fence costs 4200 EUR.", title: "Fence offer", place: "Mail")
        script.usesTools = false
        let engine = engine(notes)
        script.plan([.say("The fence costs 4200 EUR [1].")], [.say("I do not know.")])
        _ = try await ask("What does the fence cost?", engine)
        let stored = try await lastStored()
        XCTAssertFalse(stored.staysHere, "control: it may leave when it is written")
        grove.keepHere("Mail")
        script.recipient = server
        let reply = try await ask("And what did you say?", engine)
        XCTAssertEqual(reply.state, .complete)
        XCTAssertEqual(script.requests.last?.history, [])
    }
    func testAStoredAnswerWithoutAMarkOfThisMacOrOfNobodyIsToldToNoOtherModel() async throws {
        for (provider, isTold) in [("scripted", false), ("gone", false), ("remote", true)] {
            let old = ChatID()
            await chats.create(old, title: "Old", at: Date())
            try await chats.append(ChatMessage(role: .person, text: "Who comes?", created: Date()), to: old)
            try await chats.append(ChatMessage(role: .model, text: "Priya on Friday.", created: Date(), providerID: provider), to: old)
            script.recipient = server
            script.plan([.say("Fine.")])
            _ = try await last(engine([AssistantPlugin]()).send("And now?", in: old))
            XCTAssertEqual(script.requests.last?.history.isEmpty, !isTold, provider)
        }
    }
    func testWithOnlyThisMacAProviderOfThisMacThatNamesAServerGetsNothing() async throws {
        script.recipient = server
        let reply = try await ask("Who comes?", engine([], onlyThisMac: true))
        XCTAssertTrue(script.requests.isEmpty)
        XCTAssertTrue(reply.note?.contains("does not say clearly where it runs") == true, reply.note ?? "no note")
    }
    func testTheToolsOfAPluginThatStaysHereAreNotOfferedToAService() async throws {
        var orchard = plugin(.staysHere)
        orchard.tools = [PartTool { ToolOutput(text: "Priya.", items: []) }]
        let engine = engine(orchard)
        script.plan([.say("Fine.")], [.say("Fine.")])
        _ = try await ask("Who comes?", engine)
        XCTAssertEqual(script.tools.last?.contains { $0.name == "orchard" }, true, "control: this Mac gets it")
        await chats.delete(chat)
        script.recipient = server
        _ = try await ask("Who comes?", engine)
        XCTAssertEqual(script.tools.count, 2)
        XCTAssertEqual(script.tools.last?.contains { $0.name == "orchard" }, false)
    }
    /// A model can name a tool that it was not told of. The error of the tool can name a thing of the plug-in, and no source
    /// stands beside it.
    func testAToolOfAPluginThatStaysHereDoesNotRunForAServiceThatNamesIt() async throws {
        let runs = Counter()
        var orchard = plugin(.staysHere)
        orchard.tools = [PartTool {
            runs.add()
            throw WrongCall("Two notes have this name: Priya and Jonah.")
        }]
        let engine = engine(orchard)
        script.recipient = server
        script.plan([.call("orchard", [:]), .say("Done.")])
        _ = try await ask("Who comes?", engine)
        XCTAssertEqual(runs.value, 0, "it does not even read")
        let told = try XCTUnwrap(script.results.last)
        XCTAssertFalse(told.text.contains("Priya"), told.text)
        XCTAssertTrue(told.isError)
        await chats.delete(chat)
        script.recipient = .thisMac
        script.plan([.call("orchard", [:]), .say("Done.")])
        _ = try await ask("Who comes?", engine)
        XCTAssertEqual(runs.value, 1)
        XCTAssertEqual(script.results.last?.text.contains("Priya"), true, "control: this Mac is told")
    }
    /// The sums of a tool can hold a thing of another plug-in. Its owner is asked, as for a thing behind the text.
    func testAThingOfAnotherPluginInTheSumsOfAToolDoesNotReachAService() async throws {
        let line = grove.add("Priya on Friday.")
        for (leaving, arrives) in [(LeavingRule.staysHere, false), (mayLeave, true)] {
            await chats.delete(chat)
            var closed = plugin(leaving, "notes")
            closed.sources = [grove]
            var orchard = plugin(mayLeave)
            orchard.tools = [PartTool {
                var output = ToolOutput(text: "Two guests. Priya on Friday.", items: [])
                output.totals = [line]
                return output
            }]
            script.recipient = server
            script.plan([.call("orchard", [:]), .say("Done.")])
            let before = script.results.count
            _ = try await ask("Who comes?", engine(orchard, closed))
            XCTAssertEqual(script.results.dropFirst(before).contains { $0.text.contains("Priya") }, arrives)
        }
    }
    func testASumThatAToolCountedItselfNeedsNoSource() async throws {
        let sum = SourceItem(ref: SourceRef(tree, UUID()), time: Date(), text: "4200 EUR")
        var orchard = plugin(mayLeave)
        orchard.sources = [PartSource(kind: tree.rawValue) { nil }]
        orchard.tools = [PartTool {
            var output = ToolOutput(text: "The lamps cost 4200 EUR.", items: [])
            output.totals = [sum]
            return output
        }]
        script.recipient = server
        script.plan([.call("orchard", [:]), .say("They cost 4200 EUR.")])
        let reply = try await ask("What do the lamps cost?", engine(orchard))
        XCTAssertEqual(reply.state, .complete)
        XCTAssertEqual(script.results.last?.text.contains("4200 EUR"), true)
    }
    /// The words of an error go the way of every text of the plug-in: its owner is asked when they leave.
    func testTheOwnerIsAskedForTheErrorWordsOfItsTool() async throws {
        var orchard = plugin(mayLeave)
        orchard.tools = [PartTool { throw WrongCall("Two notes have this name: Priya and Jonah.") }]
        var app = setup(script, [], chats: chats)
        app.plugins = { [orchard] _ in [orchard] }
        // The app closed the source after the engine made its list, so only the door knows.
        app.door = { [log] _ in ReleaseDoor(owners: [ClosedOwner(id: PluginID("orchard"))], rules: log) }
        script.recipient = server
        script.plan([.call("orchard", [:]), .say("Done.")])
        let reply = try await ask("Who comes?", ChatEngine(app))
        XCTAssertFalse(script.results.contains { $0.text.contains("Priya") })
        XCTAssertEqual(reply.state, .failed)
    }
    /// Why a command failed can name a window, a file or a person. The card says it. A service only hears that it failed.
    func testWhyACommandFailedStaysOnTheCardForAService() async throws {
        grove.add("Apples.", address: "https://orchard.example/lanterna")
        let pages = CommandPack.pages()
        var always = CommandRules()
        always.set(.always, of: try XCTUnwrap(pages.commands.first { $0.about.id == "page.open" }).about)
        for (receiver, isTold) in [(server, false), (.thisMac, true)] {
            await chats.delete(chat)
            var app = setup(script, [], chats: chats)
            app.plugins = { [notes] _ in [notes] }
            app.commands = CommandDesk(catalog: CommandCatalog(pages.commands.map { (PluginID("notes"), $0 as any ChatCommand) },
                                                               presets: pages.presets),
                                       rules: { [always] in always }, runner: FailingRunner())
            script.recipient = receiver
            script.plan([.call(ChatTools.commandName, ["name": .string("page.open"), "sources": .string("1")]), .say("Done.")])
            let reply = try await ask("open [1]", ChatEngine(app))
            guard case .failed(let why) = reply.orders.first?.targets.first?.state else { return XCTFail("nothing failed") }
            XCTAssertTrue(why.contains("Priya"), "the card says why")
            XCTAssertEqual(script.results.last?.text.contains("Priya"), isTold)
            XCTAssertEqual(script.results.last?.isError, true)
        }
    }
    func testASecretInTheWordsOfAToolIsCovered() async throws {
        var orchard = plugin(mayLeave)
        var tool = PartTool { ToolOutput(text: "Priya.", items: []) }
        tool.spec = ToolSpec(name: "orchard", words: "Opens with \(key).", parameters: [])
        orchard.tools = [tool]
        script.recipient = server
        script.plan([.say("Fine.")])
        _ = try await ask("Who comes?", engine(orchard))
        let words = try XCTUnwrap(script.requests.last?.tools.first { $0.name == "orchard" }?.words)
        XCTAssertFalse(words.contains(key), words)
    }
    func testASecretInTheGuideOfAPluginIsCovered() async throws {
        var orchard = plugin(mayLeave)
        orchard.guide = "Open it with \(key)."
        script.recipient = server
        script.plan([.say("Fine.")])
        _ = try await ask("Who comes?", engine(orchard))
        let instructions = try XCTUnwrap(script.requests.last?.instructions)
        XCTAssertTrue(instructions.contains("Open it with"))
        XCTAssertFalse(instructions.contains(key))
    }
    private func small(_ leaving: LeavingRule, _ reader: PartReader, sources: [any SourceGiving] = []) -> ChatEngine {
        var orchard = plugin(leaving)
        orchard.smallReader = reader
        orchard.sources = sources
        script.isSmall = true
        return engine(orchard)
    }
    func testAQuestionThatAPluginWroteIsCovered() async throws {
        let engine = small(mayLeave, PartReader(question: "Who has \(key)?"))
        script.recipient = server
        script.plan([.say("Nobody.")])
        _ = try await ask("Who comes?", engine)
        let question = try XCTUnwrap(script.requests.last?.question)
        XCTAssertTrue(question.hasPrefix("Who has"), question)
        XCTAssertFalse(question.contains(key), question)
    }
    func testAQuestionForOtherWordsIsNotSentWithAThingThatStaysHere() async throws {
        script.recipient = server
        script.otherWords["lamps"] = ["lights"]
        for (stays, words) in [(false, ["lights"]), (true, [])] {
            await chats.delete(chat)
            var item = SourceItem(ref: SourceRef(SourceKind("meeting"), "1"), time: Date())
            item.staysHere = stays
            let heard = Heard()
            let engine = small(mayLeave, PartReader(wanted: item, heard: heard), sources: [PartSource(kind: "meeting") { nil }])
            script.plan([.say("Fine.")])
            _ = try await ask("Who comes?", engine)
            XCTAssertEqual(heard.all, [words])
        }
    }
    func testTheHintOfAPluginThatStaysHereReachesNoOtherModel() async throws {
        let engine = small(.staysHere, PartReader(hint: "Priya is the lawyer"))
        script.recipient = server
        _ = try await ask("Who comes?", engine)
        XCTAssertFalse(script.plannedQuestions.contains { $0.contains("lawyer") })
    }
    func testAPluginThatStaysHereIsLeftOutInTheSmallWayAndTheQuestionIsAnswered() async throws {
        let engine = small(.staysHere, PartReader())
        script.recipient = server
        script.plan([.say("I do not know.")])
        let reply = try await ask("Who comes?", engine)
        XCTAssertEqual(reply.state, .complete)
        XCTAssertEqual(reply.leftOut, ["Orchard"])
    }
    func testASourceErasedWhileAToolReadsItGivesTheModelNothing() async throws {
        let item = grove.add("review")
        let grove = grove
        var orchard = plugin(mayLeave)
        orchard.tools = [PartTool {
            grove.erase(item.ref)
            return ToolOutput(text: "Lanterna: Priya.", items: [item])
        }]
        script.plan([.call("orchard", [:]), .say("Priya.")])
        let reply = try await ask("Who comes?", engine(orchard, notes))
        XCTAssertEqual(script.results.map(\.text), [])
        XCTAssertEqual(reply.state, .failed)
        XCTAssertEqual(reply.text, "")
    }
    func testASourceThatGoesAfterTheLastWordTakesTheAnswer() async throws {
        let id = grove.add("The fence costs 4200 EUR.", title: "Fence offer").ref
        script.usesTools = false
        let (gone, open) = AsyncStream<Void>.makeStream()
        script.plan([.say("The fence costs 4200 EUR [1]."), .run { for await _ in gone { break } }])
        var reply: ChatReply?
        for await next in engine(notes).send("What does the fence cost?", in: chat) {
            if reply?.text.isEmpty != false, !next.text.isEmpty {
                grove.erase(id)
                open.yield()
            }
            reply = next
        }
        XCTAssertEqual(reply?.state, .failed)
        XCTAssertEqual(reply?.text, "")
        let stored = try await lastStored()
        XCTAssertEqual(stored.state, .removed)
    }
    func testAnEraseTakesAlsoTheAnswersThatGrewFromTheFirst() async throws {
        let id = grove.add("The fence costs 4200 EUR.", title: "Fence offer").ref
        script.usesTools = false
        script.plan([.say("The fence costs 4200 EUR [1].")], [.say("It costs 4200 EUR [1].")], [.say("4200.")])
        let engine = engine(notes)
        _ = try await ask("What does the fence cost?", engine)
        _ = try await ask("Say it again", engine)
        _ = try await ask("And shorter", engine)
        grove.erase(id)
        let texts = try await engine.entries(of: chat).filter { $0.message.role == .model }.map(\.message.text)
        XCTAssertEqual(texts, Array(repeating: EngineWords().answerHidden, count: 3))
    }
    private func held(_ count: Counter, thenStops: Bool) async throws -> HoldingModel {
        let provider = HoldingModel(hangs: thenStops)
        var orchard = plugin(mayLeave)
        orchard.tools = [PartTool {
            count.add()
            return ToolOutput(text: "Priya.", items: [])
        }]
        let engine = engine([orchard], providers: [provider])
        for await _ in engine.send("Who comes?", in: chat) {
            if thenStops, provider.run != nil { engine.stop(chat) }
        }
        return provider
    }
    func testNoToolRunsAfterTheEndOfItsTurn() async throws {
        let count = Counter()
        let provider = try await held(count, thenStops: false)
        let run = try XCTUnwrap(provider.run)
        _ = try? await run(ToolCall(id: "1", name: "orchard", arguments: [:]))
        XCTAssertEqual(count.value, 0)
    }
    func testNoToolRunsAfterTheStop() async throws {
        let count = Counter()
        let provider = try await held(count, thenStops: true)
        let run = try XCTUnwrap(provider.run)
        _ = try? await run(ToolCall(id: "1", name: "orchard", arguments: [:]))
        XCTAssertEqual(count.value, 0)
    }
    func testNoToolRunsAfterAnErase() async throws {
        let item = grove.add("alpha", title: "One")
        let grove = grove
        let count = Counter()
        var orchard = plugin(mayLeave)
        var search = PartTool { ToolOutput(text: "alpha", items: [item]) }
        search.spec = ToolSpec(name: "search", words: "Searches the orchard.", parameters: [])
        orchard.tools = [search, PartTool {
            count.add()
            return ToolOutput(text: "Priya.", items: [])
        }]
        script.plan([.call("search", [:]), .run { grove.erase(item.ref) }, .call("orchard", [:])])
        let reply = try await ask("What is alpha?", engine(orchard, notes))
        XCTAssertEqual(reply.state, .failed, "the erase ends the answer")
        XCTAssertEqual(count.value, 0)
    }
    func testASecondQuestionStartsWhenTheFirstIsStored() async throws {
        let engine = engine()
        script.plan([.say("Priya "), .hang], [.say("Jonah.")])
        var second: Task<ChatReply, any Error>?
        let chat = chat
        for await next in engine.send("Who comes?", in: chat) where next.text == "Priya " && second == nil {
            let stream = engine.send("Who else?", in: chat)
            second = Task { try await last(stream) }
        }
        _ = try await XCTUnwrap(second).value
        let texts = await chats.messages(of: chat).map(\.text)
        XCTAssertEqual(texts, ["Who comes?", "Priya ", "Who else?", "Jonah."])
    }
    func testASecondTurnWaitsUntilTheFirstHasStored() async {
        let turns = Turns(), order = TurnOrder()
        let (gate, open) = AsyncStream<Void>.makeStream()
        let (began, begin) = AsyncStream<Void>.makeStream()
        let storing = Task { for await _ in gate {}; await order.add("first is stored") }
        turns.start(chat) { begin.finish(); await storing.value }
        for await _ in began {}
        let second = turns.start(chat) { await order.add("second starts") }
        for _ in 0..<1_000 { await Task.yield() }
        open.finish()
        await second.value
        await storing.value
        let names = await order.names
        XCTAssertEqual(names, ["first is stored", "second starts"])
    }
    func testASumThatCodeCountedIsNoWrongNumberAndNoSource() async throws {
        script.usesTools = false
        for counted in [true, false] {
            await chats.delete(chat)
            var orchard = plugin(mayLeave)
            let total = SourceItem(ref: SourceRef(tree, UUID()), time: Date(), text: "4200 EUR")
            orchard.sources = [PartSource {
                var found = Findings(text: "The sum of the lamps.", items: [])
                found.totals = counted ? [total] : []
                return found
            }]
            script.plan([.say("The lamps cost 4200 EUR.")])
            let reply = try await ask("What do the lamps cost?", engine(orchard))
            XCTAssertEqual(reply.unverified.isEmpty, counted, "\(reply.unverified)")
            XCTAssertEqual(reply.sources, [])
        }
    }
    func testWhatCodeReadsOfTheEarlierChatWritesNoLineForAService() async throws {
        var orchard = plugin(mayLeave)
        orchard.answers = [PartAnswer { turn in
            _ = try await turn.earlier()
            return nil
        }]
        let engine = engine(orchard)
        script.recipient = server
        script.plan([.say("Fine.")], [.say("Fine.")])
        _ = try await ask("Who comes?", engine)
        _ = try await ask("And now?", engine)
        XCTAssertFalse(log.entries.isEmpty, "control: the request itself has its line")
        XCTAssertEqual(log.entries.filter { $0.tool == "earlier chat" }, [])
    }
    func testWhenAPluginIsGoneItsAnswersStayOnTheScreenAndNoModelIsToldOfThem() async throws {
        let meeting = SourceItem(ref: SourceRef(SourceKind("meeting"), "1"), time: Date())
        var meetings = AssistantPlugin(id: PluginID("meetings"), name: "Meetings", leaving: mayLeave)
        meetings.sources = [PartSource(kind: "meeting") { nil }]
        meetings.answers = [PartAnswer { _ in CodedReply(text: "Priya came.", items: [meeting]) }]
        _ = try await ask("Who came?", engine(meetings))
        let without = engine()
        script.plan([.say("Fine.")])
        let reply = try await ask("And now?", without)
        XCTAssertEqual(reply.state, .complete)
        XCTAssertEqual(script.requests.last?.history, [])
        let first = try await without.entries(of: chat).first { $0.message.role == .model }
        XCTAssertEqual(first?.message.text, "Priya came.")
    }
}
