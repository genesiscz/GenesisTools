import GenesisKitAIBorder
import GenesisKitAIEngine
import XCTest

// This file imports the engine as an app does, without @testable. It builds only while every member that the extensions
// of an app need is public.

/// What an app keeps in the setup for its own extensions.
private struct Orchard: Sendable {
    var rows: [String]
}

private extension ChatEngine {
    nonisolated var orchardRows: [String] { (setup.own as? Orchard)?.rows ?? [] }

    /// The card of a line that the person typed, as an app writes it: from the turn alone.
    func cardOfTheOrchard(_ command: any ChatCommand, targets: [CommandTarget], in turn: any ChatTurn) async -> String {
        guard let desk = commands, let doing = try? await doing(in: turn) else { return "" }
        guard desk.rules().level(of: command.about) != .off else { return switchedOff(command.about, desk.rules()) }
        let order = await offer(command.about, app: nil, targets: targets, isChoice: false, byPerson: true,
                                title: "Two trees", mixesKinds: true, showsFiles: true, doing)
        return sentence(command, order)
    }

    /// What a command on the sources of an app reads of a turn.
    func sought(_ doing: Doing, _ command: any ChatCommand, turns: [ChatHistory.Turn],
                in turn: any ChatTurn) async throws -> Meant {
        let step = doing.board.begin(.plan, "Looked in the orchard")
        doing.board.change { $0.text = doing.asking.question }
        doing.board.end(step, result: "One tree.")
        _ = (doing.read?.of, doing.previous, doing.asking.before, doing.asking.attachments, doing.board.reply.id)
        _ = kept[doing.asking.chat]?[doing.board.reply.id]?.last?.targets
        _ = lastOrder[doing.asking.chat]?.targets
        _ = pendingChoice(in: doing.asking.chat, after: doing.asking.before)
        _ = turns.map { ($0.question, $0.answer, $0.used, $0.id) }
        _ = Self.files(of: doing.asking.attachments)
        let found = try await candidates(doing.asking.question, narrow: ChatNarrow.of(doing.asking.attachments),
                                         in: turn)
        guard !found.isEmpty else { return .say("Nothing.") }
        return .found(Sought(about: command.about, targets: Array([CommandTarget]().prefix(Self.mostTargets + Self.mostRows)),
                             isChoice: false))
    }

    func answer(_ command: any WrittenCommand, _ intent: CommandWords, _ doing: Doing) async throws {
        try await command.answer(intent, doing, in: self)
    }

    func named() -> Named {
        .found([], [Pointed { _, intent, _ in intent.source == 1 }])
    }

    func changeFirst(of order: UUID, in chat: ChatID) async {
        await dropErased(in: chat)
        guard find(order, in: chat) != nil else { return }
        change(order, in: chat) { $0.targets[0].title = "Renamed" }
    }

    func write(_ writer: any ChatProvider, _ model: Model, _ request: ChatRequest, _ doing: Doing) async throws {
        _ = (writer, model.about.name)
        _ = try await released(request, to: model, doing.board)
    }
}

/// The reader of an app, made of every member that it names.
private let orchardReading = CommandReading(
    begin: { _ in TurnReading(of: "rows", totals: { [] }, staysHere: { false }, actForThePerson: {}) },
    applications: { [] }, meant: { _, _, _, _, _, _, _ in .say("Nothing.") },
    named: { engine, _, _, _, _, _ in await engine.named() }, asAsked: { targets, _ in targets }, onFiles: { _, _, _ in nil },
    argumentName: { _ in "tree" }, revise: { _, _, _, _ in nil },
    typedLine: { _, line, turn in "\(AskedHelper(turn.question) == nil ? line : "")" },
    worded: { _, draft, _, _, _ in draft }, seen: { _, _, _ in nil }, forget: { _ in }, branched: { _, _ in })

final class EnginePublicTests: XCTestCase {
    func testAnAppOfAnotherModuleAsksAQuestionAndRunsACommand() async throws {
        let script = Script(), chats = ChatMemory(), chat = ChatID(), runner = Recorder()
        let item = apples(address: "https://orchard.example/lanterna")
        let plugin = orchard(item, found: true)
        let app = EngineSetup(
            plugins: { cards in
                _ = (cards.line, cards.helper)
                return [plugin]
            }, door: { ReleaseDoor(owners: $0, rules: OpenRules()) }, store: chats,
            settings: { AnswerSettings(provider: "scripted", writesAnswers: true) },
            providers: [ScriptedModel(script: script)], access: { _ in }, hasAccess: { _ in true }, known: { $0 },
            programName: { _ in nil }, covered: { $0 }, asData: { text, mark in "<\(mark)>\(text)</\(mark)>" },
            now: { Date() }, calendar: .current, commands: desk(runner), skills: { nil }, offersNote: nil,
            remember: { _ in }, remembersNothing: { _ in false }, offersNothing: { _ in false }, onlyThisMac: { false },
            contact: { _ in nil }, commandOrigin: PluginID("orchard"), reading: nil, own: Orchard(rows: ["apples"]))
        script.plan([.say("Priya picks on Friday [1].")])
        let engine = ChatEngine(app)
        XCTAssertEqual(engine.orchardRows, ["apples"])
        _ = orchardReading
        let answer = try await last(engine.send("Who picks apples?", in: chat))
        XCTAssertEqual(answer.state, .complete)
        XCTAssertEqual(answer.sources.map(\.item.ref), [item.ref])

        script.plan([.call("command", ["name": .string("page.open"), "sources": .string("1")]), .say("Open it? [1]")])
        let reply = try await last(engine.send("What is on the Lanterna page?", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        _ = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(runner.actions, [.openPage(try XCTUnwrap(URL(string: "https://orchard.example/lanterna")), browser: nil)])
        await engine.changeFirst(of: order.id, in: chat)
    }
}
