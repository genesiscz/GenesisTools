import Foundation
import GenesisKitAIBorder
import GenesisKitAITestHelpers
import XCTest

/// A store that forgets to erase.
private actor Forgetful: ChatStoring {
    private let memory = ChatMemory()
    nonisolated var ownedKinds: Set<SourceKind> { [] }
    func create(_ chat: ChatID, title: String, at time: Date) async throws { await memory.create(chat, title: title, at: time) }
    func append(_ message: ChatMessage, to chat: ChatID) async throws { try await memory.append(message, to: chat) }
    func chats(matching words: String, updatedBefore: Date?, limit: Int) async throws -> [ChatSummary] {
        await memory.chats(matching: words, updatedBefore: updatedBefore, limit: limit)
    }
    func messages(of chat: ChatID) async throws -> [ChatMessage] { await memory.messages(of: chat) }
    func questions(since: Date) async throws -> [ChatQuestion] { try await memory.questions(since: since) }
    func sourcesErased(_ sources: Set<SourceRef>) async throws {}
    func highestNumber(of chat: ChatID) async throws -> Int { await memory.highestNumber(of: chat) }
    func rename(_ chat: ChatID, to title: String) async throws { try await memory.rename(chat, to: title) }
    func remove(_ message: UUID, from chat: ChatID) async throws { try await memory.remove(message, from: chat) }
    func delete(_ chat: ChatID) async throws { await memory.delete(chat) }
    func deleteAllChats() async throws { await memory.deleteAllChats() }
}

final class StorePromisesTests: XCTestCase {
    private let known = [SourceRef(SourceKind("notes"), "alpha"), SourceRef(SourceKind("work"), "w_invented1")]
    private let foreign = SourceRef(SourceKind("unheard"), "x")

    func testTheMemoryOfTheKitKeepsThePromises() async throws {
        let broken = try await StorePromises.broken(of: ChatMemory(), known: known, foreign: foreign)
        XCTAssertEqual(broken, [])
    }

    func testAStoreThatForgetsTheEraseIsNamed() async throws {
        let broken = try await StorePromises.broken(of: Forgetful(), known: known, foreign: foreign)
        XCTAssertTrue(broken.contains("2: an answer kept its words after the erase"), "\(broken)")
        XCTAssertTrue(broken.contains("3: an answer that came after the erase has words"), "\(broken)")
    }
}
