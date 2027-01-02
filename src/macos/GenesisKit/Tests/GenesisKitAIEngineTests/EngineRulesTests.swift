import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

// The rules that an app with several plug-ins needs. The app is invented: a farm with ponds and barns.

private let pond = SourceKind("pond"), barn = SourceKind("barn"), loft = SourceKind("loft")

/// Things of one invented kind. An owner can drop one, or be unable to look.
private final class Shelf: SourceGiving, @unchecked Sendable {
    let kinds: Set<SourceKind>
    private let lock = NSLock()
    private var held: [SourceItem]
    private var asked: [SourceRef] = []
    var isBroken = false
    var finds = false

    init(_ kinds: [SourceKind], _ items: [SourceItem] = []) {
        self.kinds = Set(kinds)
        held = items
    }

    var checked: [SourceRef] { lock.withLock { asked } }
    private var all: [SourceItem] { lock.withLock { held } }

    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? {
        guard finds else { return nil }
        let items = all
        return Findings(text: zip(turn.numbers(ahead: items.map(\.ref)), items).map { "[\($0.number)] \($1.text)" }.joined(separator: "\n"),
                        items: items)
    }

    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { all }

    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        Dictionary(uniqueKeysWithValues: all.filter { refs.contains($0.ref) }.map { ($0.ref, $0) })
    }

    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> {
        lock.withLock { asked += refs }
        if isBroken { throw CocoaError(.fileReadNoPermission) }
        return refs.intersection(all.map(\.ref))
    }
}

private func thing(_ kind: SourceKind, _ id: String, _ title: String, address: String? = "https://farm.example/a") -> SourceItem {
    SourceItem(ref: SourceRef(kind, id), time: Date(), title: title, text: "\(title) is on the list.",
               facts: address.map { [NamedValue("address", $0)] } ?? [])
}

private func plugin(_ name: String, _ shelf: Shelf?, leaving: LeavingRule = .afterRelease(what: "Invented things")) -> AssistantPlugin {
    var plugin = AssistantPlugin(id: PluginID(name), name: name.capitalized, leaving: leaving)
    plugin.sources = shelf.map { [$0] } ?? []
    return plugin
}

/// Reads nothing itself: it gives the items as it got them, and numbers none.
private struct IndexReader: SmallModelReading {
    let items: [SourceItem]

    func whole(_ question: String, after questions: [String], attached: Bool) async -> String { question }
    func attached(in turn: any ChatTurn) async throws -> String { "" }
    func hint(for question: String) -> String? { nil }
    func planning(in turn: any ChatTurn) -> String { "Read the question." }

    func understand(_ plan: ChatPlan, _ ask: SmallAsk, in turn: any ChatTurn) async throws -> SmallUnderstood {
        SmallUnderstood(kind: .history, arguments: [], language: nil) {
            SmallReading(text: "The index.", items: items, guide: "Answer from the index.", lines: nil, question: nil,
                         earlierTurns: 3, plain: "", mayRepeat: true) {
                SmallReading.Checked(text: $0, isUnchecked: true, modelCharacters: $0.count)
            }
        }
    }
}

private struct LongTool: AssistantTool {
    let name: String
    let characters: Int
    var spec: ToolSpec { ToolSpec(name: name, words: "Looks.", parameters: []) }
    func title(of call: ToolCall, isDone: Bool) -> String { name }
    func run(_ call: ToolCall, in turn: any ChatTurn) async throws -> ToolOutput {
        ToolOutput(text: String(repeating: "a", count: characters), items: [])
    }
}

final class EngineRulesTests: XCTestCase {
    private let chats = ChatMemory()
    private let chat = ChatID()
    private let script = Script()
    private let runner = Recorder()
    private let far = Receiver.program(.init(provider: "scripted", name: "Scripted", url: URL(string: "http://127.0.0.1:11434")))

    private func app(_ plugins: [AssistantPlugin], writes: Bool = true) -> EngineSetup {
        var app = setup(script, plugins, chats: chats, writes: writes)
        app.commands = desk(runner)
        return app
    }

    private func engine(_ plugins: [AssistantPlugin], writes: Bool = true) -> ChatEngine { ChatEngine(app(plugins, writes: writes)) }

    private func card(_ source: SourceRef) -> ChatOrder {
        ChatOrder(command: "page.open", targets: [CommandTarget(source: source, title: "A page", detail: "https://farm.example/a",
                                                                action: .openPage(URL(string: "https://farm.example/a")!, browser: nil))])
    }

    private func press(_ order: ChatOrder, on engine: ChatEngine) async -> CommandTarget.State? {
        await engine.keep(order, in: chat, message: UUID())
        return await engine.perform(order.id, targets: [0], in: chat, as: .once)?.targets.first?.state
    }

    func testACardOfAKindWithoutAnOwnerIsRefused() async throws {
        let state = await press(card(SourceRef(loft, "1")), on: engine([plugin("ponds", Shelf([pond]))]))
        guard case .failed = state else { return XCTFail("a thing that nobody owns ran") }
        XCTAssertTrue(runner.actions.isEmpty)
    }

    func testAFileThatWasGivenToTheChatIsTheKitsOwn() async throws {
        let engine = engine([plugin("ponds", Shelf([pond]))])
        script.plan([.say("Fine.")])
        let file = AttachedFile(name: "plan.txt", text: "A plan.", url: URL(filePath: "/tmp/farm/plan.txt"))
        _ = try await last(engine.send("What is this?", in: chat, with: [.file(file)]))
        let given = await press(card(SourceRef(.givenFile, "/tmp/farm/plan.txt")), on: engine)
        guard case .done = given else { return XCTFail("the given file did not open: \(String(describing: given))") }
        let other = await press(card(SourceRef(.givenFile, "/tmp/farm/other.txt")), on: engine)
        guard case .failed = other else { return XCTFail("a file that nobody gave ran") }
        XCTAssertEqual(runner.actions.count, 1)
    }

    func testWhenAChatOpensOnlyAnOwnerCanSayThatASourceIsGone() async throws {
        let kept = thing(pond, "kept", "Kept")
        let broken = Shelf([barn])
        broken.isBroken = true
        let twice = SourceKind("twice")
        let stored = ChatMemory(ownedKinds: [loft])
        let cases: [(String, SourceRef)] = [("gone", SourceRef(pond, "gone")), ("kept", kept.ref), ("broken", SourceRef(barn, "1")),
                                            ("nobody", SourceRef(SourceKind("shed"), "1")), ("two", SourceRef(twice, "1")),
                                            ("of the store", SourceRef(loft, "1"))]
        let lofts = Shelf([loft])
        await stored.create(chat, title: "Farm", at: Date())
        for (number, (words, ref)) in cases.enumerated() {
            let used = [UsedSource(number: number + 1, source: ref, time: Date(), isCited: true)]
            try await stored.append(ChatMessage(role: .model, text: words, created: Date(), used: used), to: chat)
        }
        var setup = app([plugin("ponds", Shelf([pond], [kept])), plugin("barns", broken), plugin("one", Shelf([twice])),
                         plugin("other", Shelf([twice])), plugin("lofts", lofts)])
        setup.store = stored
        _ = try await ChatEngine(setup).entries(of: chat)
        let messages = await stored.messages(of: chat)
        XCTAssertEqual(messages.map(\.state), [.removed, .complete, .complete, .complete, .complete, .complete])
        XCTAssertEqual(messages.first?.text, "")
    }

    func testACommandOfTwoOwnersAsksWhichOne() async throws {
        let ducks = thing(pond, "1", "Ducks"), hay = thing(barn, "1", "Hay")
        let first = thing(pond, "0", "Reeds", address: nil)
        let engine = engine([plugin("ponds", Shelf([pond], [first, ducks])), plugin("barns", Shelf([barn], [hay]))], writes: false)
        let reply = try await last(engine.send("open the Lanterna page", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertTrue(order.isChoice)
        XCTAssertEqual(order.targets.map(\.source), [ducks.ref, hay.ref])
        XCTAssertTrue(runner.actions.isEmpty)
    }

    func testAChoiceTakesTheHeadThatItsCommandHasForSeveral() async throws {
        let pack = CommandPack.pages()
        let commands = pack.commands.map { command -> any PlainCommand in
            guard var own = command as? any WordedCommand, command.about.id == "page.open" else { return command }
            (own.about.head, own.about.choiceHead) = ("A page", "Which page shall I open?")
            return own
        }
        var setup = app([plugin("ponds", Shelf([pond], [thing(pond, "1", "Ducks")])),
                         plugin("barns", Shelf([barn], [thing(barn, "1", "Hay")]))], writes: false)
        setup.commands = CommandDesk(catalog: CommandCatalog(commands.map { (PluginID("orchard"), $0 as any ChatCommand) },
                                                             presets: pack.presets), rules: { CommandRules() }, runner: runner)
        let reply = try await last(ChatEngine(setup).send("open the Lanterna page", in: chat))
        XCTAssertEqual(reply.orders.first?.title, "Which page shall I open?")
        XCTAssertEqual(CommandPack.apps.commands.first?.about.symbol, "macwindow")
    }

    func testTheOneWhoseTitleIsTheWordsWins() async throws {
        let hay = thing(barn, "1", "Lanterna")
        let engine = engine([plugin("ponds", Shelf([pond], [thing(pond, "1", "Lanterna ducks")])),
                             plugin("barns", Shelf([barn], [thing(barn, "0", "Straw"), hay]))], writes: false)
        let reply = try await last(engine.send("open the Lanterna page", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertFalse(order.isChoice)
        XCTAssertEqual(order.targets.map(\.source), [hay.ref])
    }

    func testAPickedKindHoldsACommandToItsOwner() async throws {
        let hay = thing(barn, "1", "Hay")
        let engine = engine([plugin("ponds", Shelf([pond], [thing(pond, "1", "Ducks")])), plugin("barns", Shelf([barn], [hay]))],
                            writes: false)
        let reply = try await last(engine.send("open the Lanterna page", in: chat, with: [.narrow(ChatNarrow(kind: barn))]))
        XCTAssertEqual(reply.orders.first?.targets.map(\.source), [hay.ref])
    }

    /// A small model gets the findings of one plug-in, which reads an index of the things of the others.
    private func index(_ items: [SourceItem], _ owners: [AssistantPlugin]) -> ChatEngine {
        var index = plugin("index", nil)
        index.smallReader = IndexReader(items: items)
        script.isSmall = true
        script.contextTokens = 8_192
        script.plan([.say("On the list.")])
        return engine([index] + owners)
    }

    func testAnItemOfAnIndexIsAskedOfTheOwnerOfItsKindAndNumbered() async throws {
        let item = thing(pond, "1", "Ducks")
        let ponds = Shelf([pond], [item])
        let reply = try await last(index([item], [plugin("ponds", ponds)]).send("Where are the ducks?", in: chat))
        XCTAssertEqual(reply.state, .complete)
        XCTAssertTrue(ponds.checked.contains(item.ref))
        let stored = await chats.messages(of: chat)
        XCTAssertEqual(stored.last?.used.map(\.source), [item.ref], "a source that the reader did not number is lost")
    }

    func testAKindThatStaysHereKeepsItsWordsHereAlsoThroughAnIndex() async throws {
        let item = thing(pond, "1", "Ducks")
        let owner = plugin("ponds", Shelf([pond], [item]), leaving: .staysHere)
        _ = try await last(index([item], [owner]).send("Where are the ducks?", in: chat))
        let stored = await chats.messages(of: chat)
        XCTAssertEqual(stored.last?.staysHere, true)
        script.recipient = far
        let asked = script.requests.count
        let reply = try await last(index([item], [owner]).send("And now?", in: ChatID()))
        XCTAssertEqual(reply.state, .failed)
        XCTAssertEqual(script.requests.count, asked)
    }

    func testAnItemOfAKindWithoutAnOwnerIsRefused() async throws {
        let reply = try await last(index([thing(loft, "1", "Owl")], []).send("Who is there?", in: chat))
        XCTAssertEqual(reply.state, .failed)
        XCTAssertTrue(script.requests.isEmpty)
    }

    func testTheRoomOfATurnIsCountedOverAllPlugins() async throws {
        var ponds = plugin("ponds", nil), barns = plugin("barns", nil)
        ponds.tools = [LongTool(name: "ponds", characters: 60_000)]
        barns.tools = [LongTool(name: "barns", characters: 10)]
        script.plan([.call("ponds", [:]), .call("barns", [:]), .say("Fine.")])
        _ = try await last(engine([ponds, barns]).send("What is there?", in: chat))
        XCTAssertTrue(script.results.last?.isError == true)
    }

    func testAPackageForAHelperCountsASourceWhoseIdIsText() async throws {
        let shelf = Shelf([pond], [thing(pond, "the-north-pond", "Ducks")])
        shelf.finds = true
        var setup = app([plugin("ponds", shelf)])
        setup.commands = CommandDesk(
            catalog: CommandCatalog(HelperCommands.all.map { (PluginID("ponds"), $0 as any ChatCommand) },
                                    presets: [HelperCommands.preset]),
            rules: { CommandRules() }, runner: runner)
        script.plan([.call(ChatTools.commandName, ["name": .string(ChatTools.helperName), "task": .string("Count the ducks.")]),
                     .say("Look below.")])
        let engine = ChatEngine(setup)
        let reply = try await last(engine.send("Ask a helper to count the ducks.", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        let package = await engine.helperPackage(order.id, task: nil, model: nil, in: chat)
        XCTAssertEqual(package?.sources, 1)
    }

    func testTheNameOfABlockIsAValueOfTheApp() {
        let scrolls = WordPair("scroll", "scrolls")
        XCTAssertEqual(AnswerGuard.withoutFalseMarks("It stands on the scrolls [2].", block: scrolls), "It stands on [2].")
        XCTAssertTrue(AnswerGuard.speaksOfNotes("Scroll 2 says so.", material: "Ducks.", block: scrolls))
        XCTAssertFalse(AnswerGuard.speaksOfNotes("A note says so.", material: "Ducks.", block: scrolls))
    }

    /// The whole of what a model is given, as text.
    @available(macOS 26, *)
    private func prompt(_ words: EngineWords) async throws -> String {
        var duck = plugin("ponds", Shelf([pond], [thing(pond, "1", "Ducks")]))
        duck.guide = "The farm is invented."
        (duck.sources.first as? Shelf)?.finds = true
        var setup = app([duck])
        setup.words = words
        let engine = ChatEngine(setup)
        let chat = ChatID()
        script.plan([.say("On the list [1].")], [.say("Still there [1].")])
        _ = try await last(engine.send("Where are the ducks?", in: chat))
        _ = try await last(engine.send("And today?", in: chat))
        let request = try XCTUnwrap(script.requests.last)
        return request.system + "\n-----\n" + AppleProvider.body(request)
    }

    func testTheWholePromptOfATurn() async throws {
        guard #available(macOS 26, *) else { throw XCTSkip("The model of the Mac needs macOS 26.") }
        let neutral = try await prompt(EngineWords())
        XCTAssertEqual(neutral, """
            The farm is invented.
            -----
            Earlier question: Where are the ducks?
            Your earlier answer: On the list [1].

            Notes:
            [1] Ducks is on the list.

            Question: And today?
            """)
        var words = EngineWords()
        words.blockName = WordPair("scroll", "scrolls")
        let ofTheApp = try await prompt(words)
        XCTAssertEqual(ofTheApp, neutral.replacingOccurrences(of: "Notes:", with: "Scrolls:"))
    }

    func testTheWholePromptOfAQuestionWithoutAChat() {
        var prompt = ModelPrompt(tool: "answer", origins: [PluginID("ponds")], instructions: "Answer.", question: "Where?",
                                 items: [PromptItem(source: SourceRef(pond, "1"), text: "Ducks.", title: "", quote: "", isLine: false)])
        XCTAssertEqual(prompt.text, "Answer.\n\nSource 1: Ducks.\n\nQuestion: Where?")
        prompt.sourceName = WordPair("sighting", "sightings")
        XCTAssertEqual(prompt.text, "Answer.\n\nSighting 1: Ducks.\n\nQuestion: Where?")
    }
}
