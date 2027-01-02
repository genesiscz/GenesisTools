// The rules of the session, with invented words. The cases come from Rewinder's tests of the shelf, the private chats and the deleted line.
import XCTest
import GenesisKitAIBorder
import GenesisKitAITestHelpers
@testable import GenesisKitAIAssistant
@testable import GenesisKitAIAssistantComponents

/// Every call to the store that keeps chats is written down.
private actor SpyStore: ChatStoring {
    private(set) var calls: [String] = []
    private let memory = ChatMemory()
    nonisolated let ownedKinds: Set<SourceKind> = [SourceKind("leaf")]

    func create(_ chat: ChatID, title: String, at time: Date) async throws {
        calls.append("create")
        await memory.create(chat, title: title, at: time)
    }
    func sourcesErased(_ sources: Set<SourceRef>) async throws {
        calls.append("sourcesErased")
        await memory.sourcesErased(sources)
    }
    func append(_ message: ChatMessage, to chat: ChatID) async throws {
        calls.append("append")
        try await memory.append(message, to: chat)
    }
    func chats(matching words: String, updatedBefore: Date?, limit: Int) async throws -> [ChatSummary] {
        await memory.chats(matching: words, updatedBefore: updatedBefore, limit: limit)
    }
    func messages(of chat: ChatID) async throws -> [ChatMessage] {
        calls.append("messages")
        return await memory.messages(of: chat)
    }
    func questions(since: Date) async throws -> [ChatQuestion] {
        calls.append("questions")
        return await memory.questions(since: since)
    }
    func highestNumber(of chat: ChatID) async throws -> Int {
        calls.append("highest")
        return await memory.highestNumber(of: chat)
    }
    func rename(_ chat: ChatID, to title: String) async throws {
        calls.append("rename")
        try await memory.rename(chat, to: title)
    }
    func remove(_ message: UUID, from chat: ChatID) async throws {
        calls.append("remove")
        try await memory.remove(message, from: chat)
    }
    func delete(_ chat: ChatID) async throws {
        calls.append("delete")
        await memory.delete(chat)
    }
    func deleteAllChats() async throws { await memory.deleteAllChats() }
}

@MainActor
private func invented(_ shelf: ChatShelf, step: Duration = .zero, undoTime: Duration = .seconds(60)) -> AssistantDesk {
    var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: step) { [] }, store: shelf)
    setup.undoTime = undoTime
    return AssistantDesk(setup)
}

private let keys = AssistantKeys(prefix: "invented.")

private final class Switch: @unchecked Sendable {
    var isOn = false
}

private func answer(_ text: String) -> ChatMessage { ChatMessage(role: .model, text: text, created: Date()) }

@MainActor
private func ask(_ session: AssistantDesk, _ question: String) async {
    session.open.draft = question
    session.open.send()
    await session.settled()
}

@MainActor
final class ChatShelfSessionTests: XCTestCase {
    private let suite = "genesiskit.assistant.session.\(UUID().uuidString)"
    private var defaults: UserDefaults { UserDefaults(suiteName: suite)! }

    override func tearDown() { UserDefaults().removePersistentDomain(forName: suite) }

    private func shelf(_ store: ChatMemory) -> ChatShelf {
        ChatShelf(kept: store, doNotSave: { false }, mask: { $0 }, defaults: { [suite] in UserDefaults(suiteName: suite) }, keys: keys)
    }

    private func count(_ store: ChatMemory) async -> Int {
        await store.chats(matching: "", updatedBefore: nil, limit: 10).count
    }

    // MARK: - Saved and unsaved

    /// Without the kinds of its store the engine would ask an owner about them, and an owner that is not ready could take
    /// the words of old answers.
    func testTheShelfNamesTheKindsOfTheStoreThatItWraps() {
        XCTAssertEqual(ChatShelf(kept: SpyStore(), doNotSave: { false }, mask: { $0 }, keys: keys).ownedKinds, [SourceKind("leaf")])
    }

    func testAChatThatIsNotToBeSavedIsNotInTheStore() async throws {
        let memory = ChatMemory(), off = Switch()
        let shelf = ChatShelf(kept: memory, doNotSave: { off.isOn }, mask: { $0 }, keys: keys)
        let saved = ChatID(), unsaved = ChatID()
        try await shelf.create(saved, title: "kept", at: Date())
        off.isOn = true
        try await shelf.create(unsaved, title: "passing", at: Date())
        try await shelf.append(answer("of a moment"), to: unsaved)
        try await shelf.append(answer("to stay"), to: saved)
        let inStore = await memory.chats(matching: "", updatedBefore: nil, limit: 10)
        XCTAssertEqual(inStore.map(\.title), ["kept"])
        await shelf.forgetUnsaved()
        let left = try await shelf.chats(matching: "", updatedBefore: nil, limit: 10)
        XCTAssertEqual(left.map(\.title), ["kept"])
    }

    func testAnAnswerIsMaskedBeforeItIsStored() async throws {
        let memory = ChatMemory()
        let shelf = ChatShelf(kept: memory, doNotSave: { false }, mask: { $0.replacingOccurrences(of: "hunter2", with: "***") }, keys: keys)
        let chat = ChatID()
        try await shelf.create(chat, title: "secret", at: Date())
        try await shelf.append(ChatMessage(role: .person, text: "is it hunter2", created: Date()), to: chat)
        try await shelf.append(answer("it is hunter2"), to: chat)
        let stored = await memory.messages(of: chat).map(\.text)
        XCTAssertEqual(stored, ["is it hunter2", "it is ***"])
    }

    // MARK: - Erase

    func testAnEraseTakesTheWordsOfAnAnswerFromEveryOpenWindow() async throws {
        let memory = ChatMemory()
        let shelf = shelf(memory)
        let note = SourceRef(SourceKind("note"), "1")
        let found = [ChatSource(number: 1, item: SourceItem(ref: note, time: Date(timeIntervalSince1970: 1), title: "Lanterna",
                                                            text: "Orchard"), isCited: true)]
        var setup = AssistantSetup.inventedApp(talker: ScriptedChat(store: shelf, step: .zero) { found }, store: shelf)
        setup.undoTime = .seconds(60)
        let session = AssistantDesk(setup)
        await ask(session, "What about Lanterna?")
        let window: AssistantChat = session.chat(session.open.id)
        XCTAssertFalse(window.entries.last?.message.text.isEmpty ?? true)
        await memory.sourcesErased([note])
        await session.historyErased()
        XCTAssertEqual(window.entries.last?.message.text, "")
    }

    func testAnEraseTakesAnUnsavedChatOffTheScreenWhileItsAnswerIsWritten() async throws {
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { true }, mask: { $0 }, keys: keys)
        let session = invented(shelf, step: .milliseconds(20))
        await ask(session, "Invoice")
        session.open.draft = "And the second one?"
        session.open.send()
        XCTAssertTrue(session.open.isBusy)
        XCTAssertFalse(session.open.entries.isEmpty)
        await session.historyErased()
        XCTAssertTrue(session.open.entries.isEmpty)
        XCTAssertNil(session.open.live.reply)
        XCTAssertFalse(session.open.isBusy)
    }

    func testAnEraseEndsAlsoTheUnsavedChatThatNoWindowShows() async throws {
        let shelf = ChatShelf(kept: ChatMemory(), doNotSave: { true }, mask: { $0 }, keys: keys)
        let session = invented(shelf)
        await ask(session, "Invoice of Lanterna")
        let left: AssistantChat = session.open
        session.newChat()
        XCTAssertTrue(session.chat(left.id) === left)
        await session.historyErased()
        XCTAssertFalse(session.chat(left.id) === left)
        let listed = try await shelf.chats(matching: "", updatedBefore: nil, limit: 10)
        XCTAssertTrue(listed.isEmpty)
    }

    // MARK: - Private

    private func spied() -> (AssistantDesk, SpyStore) {
        let spy = SpyStore()
        return (invented(ChatShelf(kept: spy, doNotSave: { false }, mask: { $0 }, keys: keys)), spy)
    }

    func testAPrivateChatIsNeverGivenToTheStore() async throws {
        let (session, spy) = spied()
        session.newChat(isPrivate: true)
        XCTAssertTrue(session.open.isPrivate)
        // At once, before the shelf could have heard of it.
        session.open.ask("What did Priya say about Orchard?")
        await session.settled()
        let chat = session.open.id
        await session.reloadList()
        XCTAssertEqual(session.chats.map(\.id), [chat])
        await session.rename(chat, to: "Meadow")
        session.open.askAgain()
        await session.settled()
        XCTAssertEqual(session.open.title, "Meadow")
        await session.delete(chat)
        let calls = await spy.calls
        XCTAssertEqual(calls, [])
    }

    func testTextThatStaysOnThisMacMakesTheChatPrivate() async {
        let (session, spy) = spied()
        let kept = ChatAttachment.text(PickedText(text: "Lanterna", places: []))
        let hidden = ChatAttachment.text(PickedText(text: "Lanterna", places: [], staysHere: true))
        session.open.attach(kept, label: "Part")
        XCTAssertFalse(session.open.isPrivate)
        session.open.attach(hidden, label: "Part")
        XCTAssertTrue(session.open.isPrivate)
        XCTAssertEqual(session.open.chips.map(\.attachment), [hidden])
        let calls = await spy.calls
        XCTAssertEqual(calls, [])
    }

    func testABranchOfAPrivateChatWritesNothingIntoTheStore() async throws {
        let (session, spy) = spied()
        session.newChat(isPrivate: true)
        session.open.ask("Where is the Lanterna plan?")
        await session.settled()
        let first = session.open.id
        let last = try XCTUnwrap(session.open.entries.last)
        await session.open.branch(from: last.id)
        XCTAssertNotEqual(session.open.id, first)
        XCTAssertTrue(session.open.isPrivate)
        let calls = await spy.calls
        XCTAssertEqual(calls, [])
    }

    // MARK: - Deleting

    func testADeletedChatCanBeTakenBack() async {
        let memory = ChatMemory()
        let session = invented(shelf(memory))
        await ask(session, "Where is the Lanterna invoice?")
        let chat = session.open.id
        await session.delete(chat)
        XCTAssertTrue(session.chats.isEmpty)
        XCTAssertEqual(session.deleted?.title, "Where is the Lanterna invoice?")
        let held = await count(memory)
        XCTAssertEqual(held, 1, "it was erased before the time was over")
        await session.undoDelete()
        XCTAssertNil(session.deleted)
        XCTAssertEqual(session.open.id, chat)
        XCTAssertEqual(session.open.entries.count, 2)
        XCTAssertEqual(ChatDeletion.waiting(in: defaults, keys: keys), [])
    }

    func testAfterTheSetTimeItIsGone() async throws {
        let memory = ChatMemory()
        let session = invented(shelf(memory), undoTime: .milliseconds(20))
        await ask(session, "Orchard?")
        await session.delete(session.open.id)
        var held = await count(memory)
        for _ in 0..<400 where held > 0 {
            try await Task.sleep(for: .milliseconds(5))
            held = await count(memory)
        }
        XCTAssertEqual(held, 0)
        XCTAssertNil(session.deleted)
    }

    /// A quit and a crash leave the same trace: the id that was written down.
    func testAStartErasesWhatWasLeftBehindAndTheListNeverShowsIt() async {
        let memory = ChatMemory()
        let session = invented(shelf(memory))
        await ask(session, "Orchard?")
        await session.delete(session.open.id)
        let next = shelf(memory)
        let listed = (try? await next.chats(matching: "", updatedBefore: nil, limit: 10)) ?? []
        XCTAssertTrue(listed.isEmpty)
        await ChatDeletion.finish(in: memory, defaults: defaults, keys: keys)
        let held = await count(memory)
        XCTAssertEqual(held, 0)
    }
}
