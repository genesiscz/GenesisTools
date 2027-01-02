// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Tests/AssistantTestHelpersTests/ChatMemoryTests.swift at 2027-01-02T02:04:54+01:00 at commit hash ac5f0406837f3cdb071c5a3bcb994da8f43bd8dd
import GenesisKitAIBorder
import GenesisKitAITestHelpers
import XCTest

final class ChatMemoryTests: XCTestCase {
    private let chat = ChatID()
    private let note = SourceRef(SourceKind("note"), "one")
    private let other = SourceRef(SourceKind("note"), "two")

    private func answer(_ text: String, from source: SourceRef, number: Int) -> ChatMessage {
        ChatMessage(role: .model, text: text, created: Date(timeIntervalSince1970: 0),
                    used: [UsedSource(number: number, source: source, time: Date(timeIntervalSince1970: 0), isCited: true)])
    }

    func testAnErasedSourceTakesTheWordsAndTheSourcesOfItsAnswerOnly() async throws {
        let memory = ChatMemory()
        await memory.create(chat, title: "A chat", at: Date())
        try await memory.append(answer("From the first note.", from: note, number: 1), to: chat)
        try await memory.append(answer("From the second note.", from: other, number: 2), to: chat)

        await memory.sourcesErased([note])

        let kept = await memory.messages(of: chat)
        XCTAssertEqual(kept.map(\.text), ["", "From the second note."])
        XCTAssertEqual(kept.first?.state, .removed)
        let sources = await memory.sources
        XCTAssertEqual(sources, [other])
    }

    func testTheWordsGoAndTheSourcesStayWhenOnlyTheWordsAreTaken() async throws {
        let memory = ChatMemory()
        await memory.create(chat, title: "A chat", at: Date())
        try await memory.append(answer("From the first note.", from: note, number: 1), to: chat)

        await memory.takeWords(of: [note])

        let kept = await memory.messages(of: chat)
        XCTAssertEqual(kept.map(\.text), [""])
        XCTAssertEqual(kept.first?.used.map(\.source), [note])
    }

    func testANumberIsNotGivenAgainAfterItsAnswerWasRemoved() async throws {
        let memory = ChatMemory()
        await memory.create(chat, title: "A chat", at: Date())
        let last = answer("From the first note.", from: note, number: 7)
        try await memory.append(last, to: chat)

        try await memory.remove(last.id, from: chat)

        let highest = await memory.highestNumber(of: chat)
        XCTAssertEqual(highest, 7)
    }

    func testAnAnswerForADeletedChatIsRefused() async throws {
        let memory = ChatMemory()
        await memory.create(chat, title: "A chat", at: Date())
        await memory.delete(chat)

        do {
            try await memory.append(answer("Late.", from: note, number: 1), to: chat)
            XCTFail("The chat is gone.")
        } catch {
            XCTAssertEqual(error as? ChatStoreError, .gone(chat))
        }
    }
}
