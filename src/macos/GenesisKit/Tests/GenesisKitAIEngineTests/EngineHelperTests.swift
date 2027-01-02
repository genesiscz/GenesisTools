import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

final class EngineHelperTests: XCTestCase {
    private let chats = ChatMemory()
    private let chat = ChatID()
    private let script = Script()

    /// A model asks for a helper. Nothing is sent to it before the person presses, and the card says what would go.
    func testAHelperIsACardThatShowsWhatWouldGoAndSendsNothingByItself() async throws {
        var app = setup(script, [], chats: chats)
        app.commands = CommandDesk(
            catalog: CommandCatalog(HelperCommands.all.map { (PluginID("orchard"), $0 as any ChatCommand) },
                                    presets: [HelperCommands.preset]),
            rules: { CommandRules() }, runner: Recorder())
        script.plan([.call(ChatTools.commandName, ["name": .string(ChatTools.helperName), "task": .string("Count the apple trees.")]),
                     .say("Look below.")])
        let engine = ChatEngine(app)
        let reply = try await last(engine.send("Ask a helper to count the apple trees.", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertEqual(order.command, ChatTools.helperName)
        let package = await engine.helperPackage(order.id, task: nil, model: nil, in: chat)
        XCTAssertEqual(package?.models.map(\.id.provider), ["scripted"])
        XCTAssertTrue(package?.text.contains("Count the apple trees.") == true)
        XCTAssertEqual(package?.sources, 0)
        XCTAssertEqual(script.requests.count, 1, "the helper was asked without a press")
    }

    /// The helper's card is the same card: rows, a press, and the door with what that press allows.
    func testAHelperShowsWhatAsksAsRowsAndSendsOnlyWhatIsPressed() async throws {
        script.recipient = .program(.init(provider: "scripted", name: "Scripted", url: URL(string: "http://127.0.0.1:11434")))
        script.usesTools = false
        var plugin = AssistantPlugin(id: PluginID("meetings"), name: "Meetings", leaving: .afterYes(what: "Lines"))
        plugin.sources = [TreeLines()]
        var app = setup(script, [plugin], chats: chats)
        app.commands = CommandDesk(
            catalog: CommandCatalog(HelperCommands.all.map { (PluginID("orchard"), $0 as any ChatCommand) },
                                    presets: [HelperCommands.preset]),
            rules: { CommandRules() }, runner: Recorder())
        script.usesTools = true
        script.plan([.call(ChatTools.commandName, ["name": .string(ChatTools.helperName), "task": .string("Count the trees.")]),
                     .say("Look below.")], [.say("Two trees.")])
        let engine = ChatEngine(app)
        let reply = try await last(engine.send("Ask a helper to count the trees.", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        let package = await engine.helperPackage(order.id, task: nil, model: nil, in: chat)
        XCTAssertFalse(package?.text.contains("Marmalade") == true, "what asks is not in the text before a press")

        let pressed = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        let rows = try XCTUnwrap(pressed)
        XCTAssertEqual(rows.command, HandoverCard.command)
        XCTAssertEqual(rows.targets.map(\.title), ["Apple line", "Marmalade line"])
        XCTAssertTrue(rows.notes.contains("The task: Count the trees."), "\(rows.notes)")
        XCTAssertTrue(rows.notes.contains("Account: the one in Settings"), "\(rows.notes)")
        XCTAssertEqual(script.requests.count, 1, "nothing was sent")

        let done = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(done?.command, ChatTools.helperName)
        XCTAssertEqual(done?.targets.first?.said?.text, "Two trees.")
        XCTAssertEqual(done?.targets.first?.said?.staysHere, true)
        XCTAssertEqual(script.requests.count, 2)
        let sent = String(describing: try XCTUnwrap(script.requests.last))
        XCTAssertTrue(sent.contains("Three apple trees stand there."))
        XCTAssertFalse(sent.contains("Marmalade"), "the row that was taken out")
    }

    func testAHelperGetsBothLinesOfOneRef() async throws {
        script.recipient = .program(.init(provider: "scripted", name: "Scripted", url: URL(string: "http://127.0.0.1:11434")))
        script.usesTools = true
        var plugin = AssistantPlugin(id: PluginID("meetings"), name: "Meetings", leaving: .afterYes(what: "Lines"))
        plugin.sources = [TreeLines(second: "Two pear trees too.")]
        var app = setup(script, [plugin], chats: chats)
        app.commands = CommandDesk(
            catalog: CommandCatalog(HelperCommands.all.map { (PluginID("orchard"), $0 as any ChatCommand) },
                                    presets: [HelperCommands.preset]),
            rules: { CommandRules() }, runner: Recorder())
        script.plan([.call(ChatTools.commandName, ["name": .string(ChatTools.helperName), "task": .string("Count the trees.")]),
                     .say("Look below.")], [.say("Five.")])
        let engine = ChatEngine(app)
        let reply = try await last(engine.send("Ask a helper to count the trees.", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        _ = await engine.helperPackage(order.id, task: nil, model: nil, in: chat)
        let pressed = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        let rows = try XCTUnwrap(pressed)
        XCTAssertEqual(rows.targets.map(\.title), ["Apple line", "Marmalade line"])
        let done = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(done?.targets.first?.said?.text, "Five.", "\(String(describing: done?.targets.first?.state))")
        let sent = String(describing: try XCTUnwrap(script.requests.last))
        for word in ["Three apple trees stand there.", "Two pear trees too."] {
            XCTAssertTrue(sent.contains(word), word)
            XCTAssertTrue(rows.targets.first?.detail.contains(word) ?? false, word)
        }
    }

    func testLeaveTheseOutOnAHelperSendsNothingAndTheNextPressSendsWithoutThem() async throws {
        script.recipient = .program(.init(provider: "scripted", name: "Scripted", url: URL(string: "http://127.0.0.1:11434")))
        script.usesTools = true
        var plugin = AssistantPlugin(id: PluginID("meetings"), name: "Meetings", leaving: .afterYes(what: "Lines"))
        plugin.sources = [TreeLines()]
        var app = setup(script, [plugin], chats: chats)
        app.commands = CommandDesk(
            catalog: CommandCatalog(HelperCommands.all.map { (PluginID("orchard"), $0 as any ChatCommand) },
                                    presets: [HelperCommands.preset]),
            rules: { CommandRules() }, runner: Recorder())
        script.plan([.call(ChatTools.commandName, ["name": .string(ChatTools.helperName), "task": .string("Count the trees.")]),
                     .say("Look below.")], [.say("None.")])
        let engine = ChatEngine(app)
        let reply = try await last(engine.send("Ask a helper to count the trees.", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        _ = await engine.helperPackage(order.id, task: nil, model: nil, in: chat)
        _ = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        let back = await engine.refuse(order.id, in: chat)
        XCTAssertEqual(back?.command, ChatTools.helperName)
        XCTAssertEqual(back?.targets.first?.state, .offered)
        XCTAssertEqual(script.requests.count, 1)
        // Made again, it still holds none of them.
        _ = await engine.helperPackage(order.id, task: nil, model: nil, in: chat)
        let done = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(done?.targets.first?.said?.text, "None.", "\(String(describing: done?.targets.first))")
        let sent = String(describing: try XCTUnwrap(script.requests.last))
        XCTAssertFalse(sent.contains("Marmalade"))
        XCTAssertFalse(sent.contains("apple trees stand"))
    }

    /// A small model takes its own way when a plug-in reads for it, and an answer that code wrote asks no model to write.
    func testASmallModelWithAReaderGetsTheAnswerThatCodeWrote() async throws {
        script.isSmall = true
        script.contextTokens = 8_192
        var plugin = AssistantPlugin(id: PluginID("orchard"), name: "Orchard", leaving: .afterRelease(what: "Invented trees"))
        plugin.smallReader = CountingReader()
        let engine = ChatEngine(setup(script, [plugin], chats: chats))
        let reply = try await last(engine.send("How many apple trees are there?", in: chat))
        XCTAssertEqual(reply.state, .complete)
        XCTAssertEqual(reply.text, "There are three apple trees.")
        XCTAssertTrue(script.requests.isEmpty, "the model was asked to write")
    }
}

private struct CountingReader: SmallModelReading {
    func whole(_ question: String, after questions: [String], attached: Bool) async -> String { question }
    func attached(in turn: any ChatTurn) async throws -> String { "" }
    func hint(for question: String) -> String? { nil }
    func planning(in turn: any ChatTurn) -> String { "Say what is asked." }

    func understand(_ plan: ChatPlan, _ ask: SmallAsk, in turn: any ChatTurn) async throws -> SmallUnderstood {
        SmallUnderstood(kind: .history, arguments: [], language: nil) { SmallReading(answer: "There are three apple trees.") }
    }
}

private struct TreeLines: SourceGiving {
    private static let kind = SourceKind("meeting")
    private let lines = [
        SourceItem(ref: SourceRef(kind, "a"), time: Date(timeIntervalSince1970: 1_800_000_000), title: "Apple line",
                   text: "Three apple trees stand there."),
        SourceItem(ref: SourceRef(kind, "b"), time: Date(timeIntervalSince1970: 1_800_000_060), title: "Marmalade line",
                   text: "Marmalade is made of them."),
    ]

    /// A second line with the ref of the first one.
    var second: String?
    var kinds: Set<SourceKind> { [Self.kind] }
    func find(_ question: String, in turn: any ChatTurn) async throws -> Findings? {
        guard turn.searches else { return nil }
        let more = second.map {
            [SourceItem(ref: lines[0].ref, time: lines[0].time, title: lines[0].title, text: $0)]
        } ?? []
        return Findings(text: "SUMMARY " + lines.map(\.text).joined(), items: lines + more)
    }
    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) async throws -> [SourceItem] { [] }
    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver, leftOut: @escaping @Sendable (String) -> Void)
        async throws -> [SourceRef: SourceItem] {
        Dictionary(uniqueKeysWithValues: lines.filter { refs.contains($0.ref) }.map { ($0.ref, $0) })
    }
    func existing(_ refs: Set<SourceRef>) async throws -> Set<SourceRef> { refs }
}
