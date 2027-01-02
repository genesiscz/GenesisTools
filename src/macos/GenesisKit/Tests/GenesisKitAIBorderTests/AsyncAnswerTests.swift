import Foundation
@testable import GenesisKitAIBorder
import XCTest

/// A default of a protocol for an `async` call wins over the method of an actor that has the same name and no `async`,
/// and the compiler says nothing. So every such call is made here on the actor itself, and the answer must be its own.
/// `ChatProvider.plan`, `otherWords` and `ChatCommand.run` have a default on purpose: nothing that conforms is an actor.
final class AsyncAnswerTests: XCTestCase {
    func testAnOwnerOfSourcesAndAGiverAnswerForThemselves() async throws {
        let giver = Giver()
        let turn = Turn(earlier: try await released())
        let found = try await giver.find("boat", in: turn)
        XCTAssertEqual(found?.text, "found")
        let candidates = try await giver.candidates("boat", narrow: ChatNarrow(), in: turn)
        XCTAssertEqual(candidates, [note])
        let items = try await giver.items([note.ref], whole: false, for: .thisMac, leftOut: { _ in })
        XCTAssertEqual(items, [note.ref: note])
        let left = try await giver.existing([note.ref])
        XCTAssertEqual(left, [note.ref])
        let owned = try await Owner().existing([note.ref])
        XCTAssertEqual(owned, [note.ref])
    }

    func testTheRulesOfAnAppAnswerForThemselves() async throws {
        let rules = Rules()
        let leaving = Leaving(receiver: .thisMac, route: .app, tool: "chat", origins: [], sources: 0, bytes: 1)
        try await rules.ready()
        try await rules.reserve(leaving)
        let hasAccess = await rules.hasAccess(.thisMac)
        XCTAssertTrue(hasAccess)
        try await rules.record(leaving)
        await rules.free(leaving)
        let calls = await rules.calls
        XCTAssertEqual(calls, ["ready", "reserve", "record", "free"])
    }

    func testAProviderSaysItsOwnTraits() async throws {
        let traits = try await Provider().traits()
        XCTAssertEqual(traits.contextTokens, 7)
    }

    func testATurnGivesItsOwnEarlierChat() async throws {
        let turn = Turn(earlier: try await released())
        let earlier = try await turn.earlier()
        XCTAssertEqual(earlier.value.turns.map(\.question), ["boat"])
    }

    func testAToolAnAnswerAndANamingAnswerForThemselves() async throws {
        let turn = Turn(earlier: try await released())
        let output = try await Tool().run(ToolCall(id: "1", name: "notes", arguments: [:]), in: turn)
        XCTAssertEqual(output.text, "ran")
        let reply = try await Answer().answer(in: turn)
        XCTAssertEqual(reply?.text, "answered")
        let things = await Naming().things(matching: "boat", limit: 1)
        XCTAssertEqual(things.map(\.id), ["boat"])
    }

    func testAMemoryAnswersForItself() async throws {
        let memory = Memory()
        let kept = try await memory.keep(MemoryDraft(text: "Likes boats"))
        XCTAssertEqual(kept.text, "Likes boats")
        let notes = try await memory.notes(for: "boat", to: .thisMac)
        XCTAssertEqual(notes, [kept])
        try await memory.forget(kept.id)
        let forgotten = await memory.forgotten
        XCTAssertEqual(forgotten, [kept.id])
    }

    func testACommandItsRunnerAndItsCardAnswerForThemselves() async {
        let targets = await Command().targets(for: .nothing, app: nil)
        XCTAssertEqual(targets.map(\.title), ["target"])
        let outcome = await Runner().run(.copy("text"))
        XCTAssertEqual(outcome, .failed("ran"))

        let cards = Cards()
        let chat = ChatID(), order = cards.order
        let performed = await cards.perform(order.id, targets: [0], in: chat, as: .once)
        XCTAssertEqual(performed, order)
        let refused = await cards.refuse(order.id, in: chat)
        XCTAssertEqual(refused, order)
        let revised = await cards.revise(order.id, target: 0, to: .copy("new"), in: chat)
        XCTAssertEqual(revised, order)
        let undone = await cards.undo(order.id, target: 0, in: chat)
        XCTAssertEqual(undone, order)
        let allowed = await cards.allowances(in: chat)
        XCTAssertEqual(allowed, ["page.open"])
    }

    func testAStoreAnswersForItself() async throws {
        let store = Store()
        let chat = ChatID(), message = UUID()
        try await store.create(chat, title: "Boats", at: Date())
        try await store.append(ChatMessage(role: .person, text: "boat", created: Date()), to: chat)
        let chats = try await store.chats(matching: "", updatedBefore: nil, limit: 1)
        XCTAssertEqual(chats.map(\.title), ["kept"])
        let messages = try await store.messages(of: chat)
        XCTAssertEqual(messages.map(\.text), ["kept"])
        let questions = try await store.questions(since: .distantPast)
        XCTAssertEqual(questions.map(\.text), ["kept"])
        try await store.sourcesErased([note.ref])
        let highest = try await store.highestNumber(of: chat)
        XCTAssertEqual(highest, 9)
        try await store.rename(chat, to: "Ships")
        try await store.remove(message, from: chat)
        try await store.delete(chat)
        try await store.deleteAllChats()
        let calls = await store.calls
        XCTAssertEqual(calls, ["create", "append", "sourcesErased", "rename", "remove", "delete", "deleteAllChats"])
    }

    func testAKeeperOfChatsAnswersForItself() async throws {
        let keeper = Keeper()
        let chat = ChatID()
        let page = try await keeper.chats(matching: "", archived: false, after: nil, limit: 1)
        XCTAssertEqual(page.next, "next")
        let outline = try await keeper.outline(of: chat)
        XCTAssertEqual(outline.map(\.sources), [3])
        let entries = try await keeper.entries(of: chat)
        XCTAssertEqual(entries.map(\.message.text), ["kept"])
        let branched = try await keeper.branch(chat, upTo: UUID(), into: ChatID(), title: "Boats")
        XCTAssertEqual(branched, keeper.branched)
        try await keeper.rename(chat, to: "Ships")
        try await keeper.archive([chat], true)
        try await keeper.delete([chat])
        await keeper.keepPrivate(chat)
        let calls = await keeper.calls
        XCTAssertEqual(calls, ["rename", "archive", "delete", "keepPrivate"])
    }

    func testAPickerOfModelsAndASkillListAnswerForThemselves() async {
        let picker = Picker()
        let chat = ChatID(), choice = picker.choice
        let choices = await picker.choices()
        XCTAssertEqual(choices, [choice])
        await picker.refresh(for: chat, all: true)
        let pick = await picker.pick(for: chat)
        XCTAssertEqual(pick.effort, "high")
        await picker.choose(choice.id, for: chat)
        await picker.choose(effort: nil, for: chat)
        let calls = await picker.calls
        XCTAssertEqual(calls, ["refresh", "choose", "effort"])
        let skills = await Skills().skills(for: chat)
        XCTAssertEqual(skills.map(\.id), ["boats"])
    }

    private func released() async throws -> Released<EarlierChat> {
        let chat = EarlierChat(turns: [EarlierTurn(question: "boat", answer: "900", used: [], staysHere: false)], attachments: [])
        return try await ReleaseDoor(owners: [], rules: Rules()).release(chat, to: .thisMac, by: .app)
    }
}

private let note = SourceItem(ref: SourceRef(SourceKind("note"), "1"), time: Date(timeIntervalSince1970: 0))

private actor Owner: ReleaseOwner {
    nonisolated let id = PluginID("notes")
    nonisolated let leaving = LeavingRule.staysHere
    nonisolated let kinds: Set<SourceKind> = [SourceKind("note")]
    func existing(_ refs: Set<SourceRef>) throws -> Set<SourceRef> { refs }
}

private actor Giver: SourceGiving {
    nonisolated let kinds: Set<SourceKind> = [SourceKind("note")]
    func find(_ question: String, in turn: any ChatTurn) throws -> Findings? { Findings(text: "found", items: [note]) }
    func candidates(_ words: String, narrow: ChatNarrow, in turn: any ChatTurn) throws -> [SourceItem] { [note] }
    func items(_ refs: Set<SourceRef>, whole: Bool, for receiver: Receiver,
               leftOut: @escaping @Sendable (String) -> Void) throws -> [SourceRef: SourceItem] { [note.ref: note] }
    func existing(_ refs: Set<SourceRef>) throws -> Set<SourceRef> { refs }
}

private actor Rules: ReleaseRules {
    private(set) var calls: [String] = []
    nonisolated func covered(_ text: String) -> String { text }
    func ready() throws(ReleaseRefusal) { calls.append("ready") }
    func reserve(_ leaving: Leaving) throws(ReleaseRefusal) { calls.append("reserve") }
    func hasAccess(_ receiver: Receiver) -> Bool { true }
    func record(_ leaving: Leaving) throws(ReleaseRefusal) { calls.append("record") }
    func free(_ leaving: Leaving) { calls.append("free") }
}

private actor Provider: AnswerProvider {
    nonisolated let about = ProviderAbout(id: "test", name: "Test", place: .thisMac)
    nonisolated func filled(with values: [String: String]) -> Provider { self }
    nonisolated func recipient() throws(ProviderProblem) -> Receiver { .thisMac }
    func traits() throws(ProviderProblem) -> ModelTraits { ModelTraits(languages: nil, contextTokens: 7) }
    nonisolated func write(_ prompt: Released<ModelPrompt>) -> AsyncThrowingStream<ModelReply, any Error> {
        AsyncThrowingStream { $0.finish() }
    }
}

private actor Turn: ChatTurn {
    nonisolated let id = UUID()
    nonisolated let chat = ChatID()
    nonisolated let isSmall = false
    nonisolated let question = "boat"
    nonisolated let hasSkill = false
    nonisolated let receiver = Receiver.thisMac
    nonisolated let searches = true
    nonisolated let writes = true
    nonisolated let isPrivate = false
    nonisolated let budget = ChatBudget()
    nonisolated let now = Date(timeIntervalSince1970: 0)
    nonisolated let calendar = Calendar(identifier: .gregorian)
    private let before: Released<EarlierChat>
    init(earlier: Released<EarlierChat>) { before = earlier }
    func earlier() throws -> Released<EarlierChat> { before }
    nonisolated func numbers(of items: [SourceItem]) -> [Int] { [] }
    nonisolated func numbers(ahead refs: [SourceRef]) -> [NumberAhead] { [] }
    nonisolated func source(numbered number: Int) -> SourceRef? { nil }
    nonisolated func show(_ step: ChatStep) {}
    nonisolated func leftOut(_ place: String) {}
}

private actor Tool: AssistantTool {
    nonisolated let spec = ToolSpec(name: "notes", words: "Notes", parameters: [])
    nonisolated func title(of call: ToolCall, isDone: Bool) -> String { "Notes" }
    func run(_ call: ToolCall, in turn: any ChatTurn) throws -> ToolOutput { ToolOutput(text: "ran", items: []) }
}

private actor Answer: CodedAnswer {
    nonisolated let moment = CodedMoment.typedWords
    func answer(in turn: any ChatTurn) throws -> CodedReply? { CodedReply(text: "answered", items: []) }
}

private actor Naming: ThingNaming {
    func things(matching typed: String, limit: Int) -> [NamedThing] { [NamedThing(id: typed, symbol: "doc", title: typed)] }
}

private actor Memory: AssistantMemory {
    private var kept: [MemoryNote] = []
    private(set) var forgotten: [MemoryNote.ID] = []
    func notes(for question: String, to receiver: Receiver) throws -> [MemoryNote] { kept }
    func keep(_ draft: MemoryDraft) throws(MemoryProblem) -> MemoryNote {
        let note = MemoryNote(id: MemoryNote.ID("one"), text: draft.text)
        kept.append(note)
        return note
    }
    func forget(_ id: MemoryNote.ID) throws { forgotten.append(id) }
}

private actor Command: ChatCommand {
    nonisolated let about = CommandAbout(id: "page.open", preset: "open", title: "Open", words: "Open a page",
                                         model: "Opens a page", symbol: "safari")
    func targets(for subject: CommandSubject, app: String?) -> [CommandTarget] {
        [CommandTarget(title: "target", detail: "target", action: .copy("target"))]
    }
}

private actor Runner: CommandRunner {
    func run(_ action: CommandAction) -> CommandOutcome { .failed("ran") }
}

private actor Cards: OrderActing {
    nonisolated let order = ChatOrder(command: "page.open", targets: [])
    func perform(_ order: UUID, targets: [Int], in chat: ChatID, as grant: CommandGrant) -> ChatOrder? { self.order }
    func refuse(_ order: UUID, in chat: ChatID) -> ChatOrder? { self.order }
    func revise(_ order: UUID, target: Int, to action: CommandAction, in chat: ChatID) -> ChatOrder? { self.order }
    func undo(_ order: UUID, target: Int, in chat: ChatID) -> ChatOrder? { self.order }
    func allowances(in chat: ChatID) -> Set<String> { ["page.open"] }
}

private actor Keeper: ChatKeeping {
    nonisolated let allows: Set<ChatListAction> = [.rename]
    nonisolated let branched = ChatID()
    private(set) var calls: [String] = []
    func chats(matching words: String, archived: Bool, after cursor: String?, limit: Int) throws -> ChatPage {
        ChatPage([], next: "next")
    }
    func outline(of chat: ChatID) throws -> [ChatOutline] { [ChatOutline(sources: 3)] }
    func entries(of chat: ChatID) throws -> [ChatEntry] {
        [ChatEntry(message: ChatMessage(role: .person, text: "kept", created: Date()))]
    }
    nonisolated func checks(of chat: ChatID) -> AsyncStream<ChatCheck> { AsyncStream { $0.finish() } }
    func branch(_ chat: ChatID, upTo message: UUID, into new: ChatID, title: String) throws -> ChatID { branched }
    func rename(_ chat: ChatID, to title: String) throws { calls.append("rename") }
    func archive(_ chats: Set<ChatID>, _ isArchived: Bool) throws { calls.append("archive") }
    func delete(_ chats: Set<ChatID>) throws { calls.append("delete") }
    func keepPrivate(_ chat: ChatID) { calls.append("keepPrivate") }
}

private actor Picker: ModelPicking {
    nonisolated let choice = ChatChoice(id: .init(provider: "test"), name: "Test",
                                        destination: ChatDestination(place: .thisMac, model: "Test"))
    private(set) var calls: [String] = []
    func choices() -> [ChatChoice] { [choice] }
    func refresh(for chat: ChatID, all: Bool) { calls.append("refresh") }
    func pick(for chat: ChatID) -> ChatPick { ChatPick(choice: choice, effort: "high") }
    func choose(_ choice: ChatChoice.ID, for chat: ChatID) { calls.append("choose") }
    func choose(effort: String?, for chat: ChatID) { calls.append("effort") }
}

private actor Skills: SkillOffering {
    func skills(for chat: ChatID) -> [ChatSkillRow] {
        [ChatSkillRow(skill: ChatSkill(id: "boats", name: "Boats", words: "Boats", place: "~/skills", characters: 1))]
    }
}

private actor Store: ChatStoring {
    nonisolated let ownedKinds: Set<SourceKind> = []
    private(set) var calls: [String] = []
    func create(_ chat: ChatID, title: String, at time: Date) throws { calls.append("create") }
    func append(_ message: ChatMessage, to chat: ChatID) throws { calls.append("append") }
    func chats(matching words: String, updatedBefore: Date?, limit: Int) throws -> [ChatSummary] {
        [ChatSummary(id: ChatID(), title: "kept", created: Date(), updated: Date(), messages: 1)]
    }
    func messages(of chat: ChatID) throws -> [ChatMessage] { [ChatMessage(role: .person, text: "kept", created: Date())] }
    func questions(since: Date) throws -> [ChatQuestion] { [ChatQuestion(chat: ChatID(), text: "kept", time: Date())] }
    func sourcesErased(_ sources: Set<SourceRef>) throws { calls.append("sourcesErased") }
    func highestNumber(of chat: ChatID) throws -> Int { 9 }
    func rename(_ chat: ChatID, to title: String) throws { calls.append("rename") }
    func remove(_ message: UUID, from chat: ChatID) throws { calls.append("remove") }
    func delete(_ chat: ChatID) throws { calls.append("delete") }
    func deleteAllChats() throws { calls.append("deleteAllChats") }
}
