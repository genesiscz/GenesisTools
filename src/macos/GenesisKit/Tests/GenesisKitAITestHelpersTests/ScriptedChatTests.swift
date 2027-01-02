// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Tests/AssistantTestHelpersTests/ScriptedChatTests.swift at 2027-01-02T02:04:54+01:00 at commit hash ac5f0406837f3cdb071c5a3bcb994da8f43bd8dd
import GenesisKitAIBorder
import GenesisKitAITestHelpers
import XCTest

final class ScriptedChatTests: XCTestCase {
    private let chat = ChatID()
    private let note = SourceItem(ref: SourceRef(SourceKind("note"), "one"), time: Date(timeIntervalSince1970: 0),
                                  title: "Invoice", place: "Notes")

    private func last(_ replies: AsyncStream<ChatReply>) async throws -> ChatReply {
        var newest: ChatReply?
        for await reply in replies { newest = reply }
        return try XCTUnwrap(newest)
    }

    private func engine(_ memory: ChatMemory) -> ScriptedChat {
        let source = ChatSource(number: 1, item: note, isCited: false)
        return ScriptedChat(store: memory, step: .zero) { [source] }
    }

    func testAnAnswerIsStoredWithTheSourceThatItUsed() async throws {
        let memory = ChatMemory()

        let reply = try await last(engine(memory).send("What about the invoice", in: chat, with: [], skill: nil))

        XCTAssertEqual(reply.state, .complete)
        let stored = await memory.messages(of: chat)
        XCTAssertEqual(stored.map(\.role), [.person, .model])
        XCTAssertEqual(stored.last?.id, reply.id)
        XCTAssertEqual(stored.last?.used.map(\.source), [note.ref])
    }

    func testAPageIsOfferedForItsSourceAndDoneOnAPress() async throws {
        let engine = engine(ChatMemory())
        let reply = try await last(engine.send("Please open it", in: chat, with: [], skill: nil))
        let order = try XCTUnwrap(reply.orders.first)
        XCTAssertEqual(order.targets.map(\.source), [note.ref])
        XCTAssertEqual(order.targets.map(\.state), [.offered])

        let after = await engine.perform(order.id, targets: [0], in: chat, as: .once)

        guard case .done = after?.targets.first?.state else { return XCTFail("The page was not opened.") }
    }

    func testAScriptOfAnAppShowsItsOwnWords() async throws {
        var script = ScriptedChat.Script()
        script.activity = { "Je cherche \($0)" }
        script.failure = "Le modèle s'est arrêté."
        script.sourceTitle = "Élément"
        let untitled = ChatSource(number: 1, item: SourceItem(ref: note.ref, time: note.time), isCited: false)
        let engine = ScriptedChat(store: ChatMemory(), step: .zero, script: script) { [untitled] }

        var activities: [String] = [], newest: ChatReply?
        for await reply in engine.send("Please open then fail now", in: chat, with: [], skill: nil) {
            activities += [reply.activity].compactMap(\.self)
            newest = reply
        }

        XCTAssertEqual(activities.first, "Je cherche now")
        XCTAssertEqual(newest?.note, "Le modèle s'est arrêté.")
        let found = try XCTUnwrap(newest?.work.steps.first { $0.kind == .lookup("search") })
        XCTAssertTrue(found.result.contains("Élément"))
    }

    func testAQuestionThatFailsSaysWhy() async throws {
        let reply = try await last(engine(ChatMemory()).send("Please fail now", in: chat, with: [], skill: nil))

        XCTAssertEqual(reply.state, .failed)
        XCTAssertNotNil(reply.note)
    }
}
