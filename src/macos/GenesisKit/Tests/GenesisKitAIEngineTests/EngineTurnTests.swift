import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

final class EngineTurnTests: XCTestCase {
    private let chats = ChatMemory()
    private let chat = ChatID()
    private let script = Script()

    func testAThirdKindOfSourceGoesThroughTheDoor() async throws {
        let item = apples()
        script.plan([.say("Priya picks on Friday [1].")])
        let engine = ChatEngine(setup(script, [orchard(item)], chats: chats))
        let reply = try await last(engine.send("Who picks apples?", in: chat))
        XCTAssertEqual(reply.state, .complete)
        XCTAssertEqual(reply.sources.map(\.item.ref), [item.ref])
    }

    func testTwoOwnersOfOneKindRefuseEverything() async throws {
        let item = apples()
        script.plan([.say("Priya picks on Friday [1].")])
        let engine = ChatEngine(setup(script, [orchard(item), orchard(item, name: "lanterna")], chats: chats))
        let reply = try await last(engine.send("Who picks apples?", in: chat))
        XCTAssertEqual(reply.state, .failed)
        XCTAssertTrue(reply.text.isEmpty)
        XCTAssertTrue(script.requests.isEmpty)
    }

    func testAPluginWhoseGuideStandsInTheRequestIsAnOriginOfIt() async throws {
        var plugin = AssistantPlugin(id: PluginID("orchard"), name: "Orchard", leaving: .afterRelease(what: "Invented trees"))
        plugin.turnGuide = { _, _ in "Lanterna is an invented orchard." }
        script.plan([.say("Fine.")])
        _ = try await last(ChatEngine(setup(script, [plugin], chats: chats)).send("Who picks apples?", in: chat))
        let request = try XCTUnwrap(script.requests.last)
        XCTAssertTrue(request.instructions.contains("Lanterna is an invented orchard."))
        XCTAssertTrue(request.origins.contains(PluginID("orchard")))
    }

    func testASmallModelWithoutAReaderGetsTheMaterial() async throws {
        script.isSmall = true
        script.contextTokens = 8_192
        script.plan([.say("Priya picks on Friday [1].")])
        let engine = ChatEngine(setup(script, [orchard(apples())], chats: chats))
        let reply = try await last(engine.send("When does Priya pick apples?", in: chat))
        XCTAssertEqual(reply.state, .complete)
        XCTAssertTrue(try XCTUnwrap(script.requests.last).found.contains("apples on Friday"))
    }

    func testAChatWithoutCommandsOffersNoCommandTool() async throws {
        script.plan([.say("Fine.")])
        _ = try await last(ChatEngine(setup(script, [], chats: chats)).send("Who picks apples?", in: chat))
        XCTAssertFalse(script.tools.joined().contains { $0.name == ChatTools.commandName })
    }

    /// An app that has no reader: a command finds its target through the owners of sources.
    func testACommandOfThePersonTakesItsTargetFromTheOwners() async throws {
        let item = apples(address: "https://orchard.example/lanterna")
        var app = setup(script, [orchard(item, found: true)], chats: chats, writes: false)
        app.commands = desk(Recorder())
        let reply = try await last(ChatEngine(app).send("open the Lanterna page", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertEqual(order.command, "page.open")
        XCTAssertEqual(order.targets.map(\.detail), ["https://orchard.example/lanterna"])
        XCTAssertEqual(order.targets.map(\.source), [item.ref])
    }

    func testASourceWithoutANameHasTheWordOfTheAppInTheSentence() async throws {
        var app = setup(script, [], chats: chats)
        app.words.unnamedSource = "that film"
        let command = try XCTUnwrap(CommandPack.pages().commands.first)
        let order = ChatOrder(command: command.about.id, targets: [
            CommandTarget(number: 1, source: apples().ref, title: "", detail: "words", action: .copy("words")),
        ])
        let sentence = await ChatEngine(app).sentence(command, order)
        XCTAssertTrue(sentence.contains("that film [1]"), sentence)
    }

    func testAModelAloneRunsNothingAndAPressRunsIt() async throws {
        let runner = Recorder()
        var app = setup(script, [orchard(apples(address: "https://orchard.example/lanterna"), found: true)], chats: chats)
        app.commands = desk(runner)
        script.plan([.call(ChatTools.commandName, ["name": .string("page.open"), "sources": .string("1")]), .say("Done [1].")])
        let engine = ChatEngine(app)
        let reply = try await last(engine.send("What is on the Lanterna page?", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertEqual(runner.actions, [], "a model asked, the person did not, so nothing runs by itself")
        let pressed = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(runner.actions.count, 1)
        guard case .done = pressed?.targets.first?.state else { return XCTFail("the card does not say done") }
    }

    /// An app can put the words of a command under one of its plug-ins, and the door asks that plug-in.
    func testTheWordsAboutACommandStandUnderThePluginThatTheAppNames() async throws {
        var app = setup(script, [orchard(apples(address: "https://orchard.example/lanterna"))], chats: chats)
        app.commands = desk(Recorder())
        app.commandOrigin = PluginID("orchard")
        script.plan([.call(ChatTools.commandName, ["name": .string("page.open"), "sources": .string("1")]), .say("Done.")])
        _ = try await last(ChatEngine(app).send("What is on the Lanterna page?", in: chat))
        XCTAssertEqual(script.results.map(\.origins), [[PluginID("orchard")]])
    }

    func testACommandThatIsOffIsNotNamedToTheModel() async throws {
        var off = CommandRules()
        off.set(.off, of: try XCTUnwrap(CommandPack.pages().commands.first { $0.about.id == "page.open" }).about)
        var app = setup(script, [], chats: chats)
        app.commands = desk(Recorder(), rules: { [off] in off })
        script.plan([.say("Fine.")])
        _ = try await last(ChatEngine(app).send("Who picks apples?", in: chat))
        let tool = try XCTUnwrap(script.tools.joined().first { $0.name == ChatTools.commandName })
        XCTAssertFalse(String(describing: tool).contains("page.open ("))
    }

    func testASavedChatIsRenamedAndDeletedThroughTheDoors() async throws {
        script.plan([.say("Fine.")])
        let engine = ChatEngine(setup(script, [], chats: chats))
        _ = try await last(engine.send("Who picks apples?", in: chat))
        try await engine.rename(chat, to: "Apples")
        let renamed = try await engine.chats(matching: "", archived: false, after: nil, limit: 10)
        XCTAssertEqual(renamed.chats.map(\.title), ["Apples"])
        try await engine.delete([chat])
        let left = try await chats.messages(of: chat)
        XCTAssertTrue(left.isEmpty)
    }

    func testTheThoughtsOfTheModelAreAStepAndNoText() async throws {
        script.plan([.think("A secret thought."), .say("Fine.")])
        let engine = ChatEngine(setup(script, [], chats: chats))
        let reply = try await last(engine.send("Who picks apples?", in: chat))
        XCTAssertEqual(reply.text, "Fine.")
    }
}
