import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

/// What a chat says before a model was asked.
final class EngineWaitingTests: XCTestCase {
    private let chats = ChatMemory(ownedKinds: [])
    private let server = Receiver.program(.init(provider: "scripted", name: "Scripted", url: URL(string: "http://127.0.0.1:11434")))

    func testWhileTheAppAsksForTheAccessTheChatSaysWhoWaitsForWhom() async throws {
        for hasAccess in [false, true] {
            let script = Script()
            script.recipient = server
            script.plan([.say("Done.")])
            let (gate, open) = AsyncStream<Void>.makeStream()
            var app = setup(script, [], chats: chats)
            app.hasAccess = { _ in hasAccess }
            app.access = { _ in for await _ in gate {} }
            var said: [String] = [], last: ChatReply?
            for await reply in ChatEngine(app).send("Who comes?", in: ChatID()) {
                if let activity = reply.activity, said.last != activity { said.append(activity) }
                last = reply
                open.finish()
            }
            XCTAssertEqual(last?.text, "Done.")
            XCTAssertNil(last?.activity)
            XCTAssertEqual(said.contains(EngineWords().waitingForAccess), !hasAccess, "\(said)")
        }
    }

    func testAnAppWithoutAnyModelSaysSoAndAnswersByCode() async throws {
        struct Coded: CodedAnswer {
            let moment = CodedMoment.typedWords
            func answer(in turn: any ChatTurn) async throws -> CodedReply? {
                turn.question == "Count" ? CodedReply(text: "Two.", items: []) : nil
            }
        }
        var plugin = AssistantPlugin(id: PluginID("orchard"), name: "Orchard", leaving: .staysHere)
        plugin.answers = [Coded()]
        var app = setup(Script(), [plugin], chats: chats)
        app.providers = []
        let engine = ChatEngine(app), chat = ChatID()
        var coded: ChatReply?, asked: ChatReply?
        for await reply in engine.send("Count", in: chat) { coded = reply }
        for await reply in engine.send("Who comes?", in: chat) { asked = reply }
        XCTAssertEqual(coded?.text, "Two.")
        XCTAssertEqual(asked?.state, .failed)
        XCTAssertEqual(asked?.note?.contains(EngineWords().noModelToAsk), true, asked?.note ?? "no note")
        let offered = await engine.choices()
        XCTAssertEqual(offered, [])
    }
}
