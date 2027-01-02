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
