import GenesisKitAIBorder
@testable import GenesisKitAIEngine
import XCTest

/// A command of an invented app whose action is its own. It counts how often it ran.
final class Meter: ChatCommand, @unchecked Sendable {
    private let lock = NSLock()
    private var ran = 0
    let isRepeatable: Bool
    var runs: Int { lock.withLock { ran } }

    init(isRepeatable: Bool) { self.isRepeatable = isRepeatable }

    var about: CommandAbout {
        CommandAbout(id: "meter.run", preset: CommandPack.pages().presets[0].id, title: "Run the meter",
                     words: "Runs the meter.", model: "Runs the meter.", symbol: "gauge")
    }

    func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] {
        guard case .source(let item, _) = subject else { return [] }
        return [CommandTarget(source: item.ref, title: "Meter", detail: "Meter", action: .own("meter"))]
    }

    func run(_ value: String) async -> CommandOutcome? {
        lock.withLock { ran += 1 }
        return .said("Reading: 7 pears.", problem: nil)
    }

    func repeats(_ value: String) -> Bool { isRepeatable }
}

final class EngineCardTests: XCTestCase {
    private let chats = ChatMemory()
    private let chat = ChatID()
    private let script = Script()

    private func metered(_ meter: Meter) -> EngineSetup {
        var app = setup(script, [orchard(apples())], chats: chats)
        app.words.sourceMark = "orchard-mark"
        app.asData = { text, mark in "<\(mark)>\n\(text)\n</\(mark)>" }
        app.commands = CommandDesk(catalog: CommandCatalog([(PluginID("orchard"), meter)], presets: CommandPack.pages().presets),
                                   rules: { CommandRules() }, runner: Recorder())
        return app
    }

    /// Asks a model for the card of the meter and presses it twice.
    private func pressTwice(_ meter: Meter) async throws -> ChatEngine {
        script.plan([.call(ChatTools.commandName, ["name": .string("meter.run"), "sources": .string("1")]), .say("Done.")],
                    [.say("Seven.")])
        let engine = ChatEngine(metered(meter))
        let reply = try await last(engine.send("What is on the meter?", in: chat))
        let order = try XCTUnwrap(reply.orders.first)
        _ = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        _ = await engine.perform(order.id, targets: [0], in: chat, as: .once)
        return engine
    }

    func testADoneActionThatMeansNothingASecondTimeIsNotRunAgain() async throws {
        let meter = Meter(isRepeatable: false)
        _ = try await pressTwice(meter)
        XCTAssertEqual(meter.runs, 1)
    }

    func testADoneActionThatMayRepeatRunsAgain() async throws {
        let meter = Meter(isRepeatable: true)
        _ = try await pressTwice(meter)
        XCTAssertEqual(meter.runs, 2)
    }

    /// The sentence of an answer by code that is true only while its card waits goes with the card, not with the text.
    func testTheNoteOfACodedCardIsOnItsOrderAndIsNoPartOfTheAnswer() async throws {
        struct Pages: CommandAnswer {
            let moment = CodedMoment.typedWords
            func command(for words: String) -> String? { "page.open" }
            func answer(in turn: any ChatTurn) async throws -> CodedReply? {
                var reply = CodedReply(text: "One page.", items: [])
                reply.card = CodedCard(targets: [CommandTarget(title: "Lanterns", detail: "https://example.com/a",
                                                                action: .openPage(URL(string: "https://example.com/a")!, browser: nil))],
                                       note: "Nothing is sent yet.")
                return reply
            }
        }
        var plugin = orchard(apples())
        plugin.answers = [Pages()]
        var app = setup(script, [plugin], chats: chats)
        app.commands = desk(Recorder())
        let reply = try await last(ChatEngine(app).send("Show the page", in: chat))
        XCTAssertEqual(reply.orders.first?.note, "Nothing is sent yet.")
        XCTAssertEqual(reply.text, "One page.")
        let stored = try await ChatEngine(app).entries(of: chat)
        XCTAssertFalse(String(describing: stored).contains("Nothing is sent yet"), "not after a restart")
    }

    func testAFailedAnswerKeepsWhyAfterARestartAndNothingReadsItAsAnAnswer() async throws {
        let why = "Nothing was sent: no lantern listens."
        script.plan([.fail(ProviderProblem(words: why))])
        let app = setup(script, [orchard(apples())], chats: chats)
        let failed = try await last(ChatEngine(app).send("Where are the lanterns?", in: chat))
        XCTAssertEqual(failed.state, .failed)
        XCTAssertEqual(failed.note, why)

        let later = ChatEngine(app)
        let entries = try await later.entries(of: chat)
        let entry = try XCTUnwrap(entries.last)
        XCTAssertEqual(entry.note, why)
        XCTAssertEqual(entry.message.text, "", "no words of an answer, so none to copy, find or export")
        let byReason = await chats.chats(matching: "listens", updatedBefore: nil, limit: 10)
        XCTAssertEqual(byReason, [], "a search")
        let byQuestion = await chats.chats(matching: "lanterns", updatedBefore: nil, limit: 10)
        XCTAssertEqual(byQuestion.map(\.id), [chat])
        script.plan([.say("Done.")])
        _ = try await last(later.send("And now?", in: chat))
        XCTAssertFalse(String(describing: try XCTUnwrap(script.requests.last)).contains("no lantern listens"), "a later turn")
    }

    /// The frame of what a command gave and the guard of the answer read one mark.
    func testTheMarkOfTheAppStandsAroundWhatACommandGaveAndIsCleanedFromAnAnswer() async throws {
        let engine = try await pressTwice(Meter(isRepeatable: false))
        script.plan([.say("<orchard-mark>\nSeven pears.\n</orchard-mark>")])
        let reply = try await last(engine.send("And what did it say?", in: chat))
        let sent = try XCTUnwrap(script.requests.last).history.map(\.answer).joined()
        XCTAssertTrue(sent.contains("<orchard-mark>\nReading: 7 pears."))
        XCTAssertFalse(reply.text.contains("orchard-mark"))
        XCTAssertTrue(reply.text.contains("Seven pears."))
    }

    func testTheInstructionsOfAHelperNameTheMarkOfTheApp() {
        XCTAssertTrue(EngineWords().helperInstructions("orchard-mark").contains("between orchard-mark marks"))
    }
}
