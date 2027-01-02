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
