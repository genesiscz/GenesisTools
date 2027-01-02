// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Talking.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
import Foundation

// What the screens ask of an engine, and what comes back.

/// One question with everything that goes along.
public struct ChatAsk: Sendable, Equatable {
    public var text: String
    public var attachments: [ChatAttachment]
    public var skill: ChatSkill.ID?
    /// Answers this time only. Nil: the model of the chat.
    public var model: ChatChoice.ID?
    /// False: show what was found and start no model.
    public var writes: Bool
    /// The same question once more: the id of the answer that this one takes the place of, or of the question when it
    /// has no answer yet. The question is then not stored a second time, and the engine takes it as it is stored. The
    /// old answer goes when the new one has words. Attachments and a skill named here go before the ones of the question.
    public var replaces: UUID?
    /// True: no person asked now, such as a routine. Nobody is at a card, so none is made and nothing waits: what asks is
    /// left out and named, and no earlier press of the chat counts. A source that may always leave goes along: a routine that
    /// must not send it sets the rule of that source for its own engine.
    public var byItself: Bool

    public init(_ text: String, attachments: [ChatAttachment] = [], skill: ChatSkill.ID? = nil,
                model: ChatChoice.ID? = nil, writes: Bool = true, replaces: UUID? = nil, byItself: Bool = false) {
        self.byItself = byItself
        self.text = text
        self.attachments = attachments
        self.skill = skill
        self.model = model
        self.writes = writes
        self.replaces = replaces
    }
}

/// An answer as it grows. Each value is complete: a view replaces the one before.
public struct ChatReply: Identifiable, Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case working, complete
        /// Stopped by the person. The text so far stays.
        case stopped
        /// `note` says why.
        case failed
    }

    /// The id that the stored answer has.
    public var id: UUID
    public var question: String
    public var text: String
    /// What happens now, such as "Searching for invoice, last week". Nil while text is written or when done.
    public var activity: String?
    public var sources: [ChatSource]
    /// Characters of `text`: sentences that did not pass the check against their sources.
    public var unverified: [Range<Int>]
    public var state: State
    /// A plain sentence for the person: why it failed, or what the answer leaves out.
    public var note: String?
    public var destination: ChatDestination
    public var sent: ChatSent?
    public var usage: ChatUsage?
    public var work: ChatWork
    /// What the answer offers to do, or did.
    public var orders: [ChatOrder] = []
    /// The names of places whose text stayed on this Mac, so that the answer is without it.
    public var leftOut: [String] = []
    /// The name of the skill that the answer was written with.
    public var skill: String?
    /// As `CodedReply.sourcesStartClosed`.
    public var sourcesStartClosed = false
    /// The fact that this turn stored, so that it can be undone.
    public var remembered: MemoryNote.ID?
    /// A note that the model offered, of words that the person typed. Nothing is stored of it here.
    public var offered: String?

    public init(id: UUID, question: String, destination: ChatDestination, text: String = "", activity: String? = nil,
                sources: [ChatSource] = [], unverified: [Range<Int>] = [], state: State = .working,
                note: String? = nil, sent: ChatSent? = nil, usage: ChatUsage? = nil,
                work: ChatWork = ChatWork(began: Date())) {
        self.work = work
        self.id = id
        self.question = question
        self.destination = destination
        self.text = text
        self.activity = activity
        self.sources = sources
        self.unverified = unverified
        self.state = state
        self.note = note
        self.sent = sent
        self.usage = usage
    }
}

/// A stored message as a screen shows it now.
public struct ChatEntry: Identifiable, Sendable, Equatable {
    /// With the words that stand for a hidden or removed answer.
    public var message: ChatMessage
    public var sources: [ChatSource]
    public var unverified: [Range<Int>]
    /// Nil for a question, and for an answer of an earlier run.
    public var work: ChatWork?
    /// What the answer offers to do, or did. Empty for an answer of an earlier run.
    public var orders: [ChatOrder] = []
    /// As `ChatReply.leftOut`. Empty for an answer of an earlier run.
    public var leftOut: [String] = []
    /// As `ChatReply.skill`. Nil for an answer of an earlier run.
    public var skill: String?
    /// The sentence under a stored answer, such as why it failed. Nil when none was kept.
    public var note: String?
    /// As `ChatReply.sourcesStartClosed`. False for an answer of an earlier run.
    public var sourcesStartClosed = false
    /// Whether `unverified` is known. An answer whose check was not stored is checked after it is shown.
    public var isChecked: Bool

    public var id: UUID { message.id }

    public init(message: ChatMessage, sources: [ChatSource] = [], unverified: [Range<Int>] = [],
                work: ChatWork? = nil, isChecked: Bool = true) {
        self.isChecked = isChecked
        self.work = work
        self.message = message
        self.sources = sources
        self.unverified = unverified
    }
}

/// One page of the list of chats.
public struct ChatPage: Sendable, Equatable {
    public var chats: [ChatSummary]
    /// Gives the next page. Nil: this is the last one.
    public var next: String?

    public init(_ chats: [ChatSummary], next: String? = nil) {
        self.chats = chats
        self.next = next
    }
}

/// What a person can do with a chat. An engine names the ones that it has, and a menu shows nothing else.
public enum ChatListAction: Sendable, Hashable, CaseIterable { case rename, archive, delete, branch, keepPrivate, askAgain }

/// An engine was asked for something that it does not offer.
public struct NotOffered: Error, Sendable { public init() {} }

/// The stored chats of an engine. An action that is not in `allows` is never called, and an engine answers it with
/// `NotOffered`. No call has a default here: in an actor with a method of its own that is not `async`, a default would be
/// called in its place, and the compiler says nothing.
public protocol ChatKeeping: Sendable {
    /// What a person can do with a chat of this engine. A menu shows nothing else.
    var allows: Set<ChatListAction> { get }
    func chats(matching words: String, archived: Bool, after cursor: String?, limit: Int) async throws -> ChatPage
    /// Comes before `entries`. Empty: the engine is quick enough without it.
    func outline(of chat: ChatID) async throws -> [ChatOutline]
    func entries(of chat: ChatID) async throws -> [ChatEntry]
    func checks(of chat: ChatID) -> AsyncStream<ChatCheck>
    /// Copies the messages up to this one into a new chat. The caller proposes the id, and an engine that names its
    /// chats itself gives another one back. It is proposed so that the store can know that the new chat is private
    /// BEFORE the first message of the copy is written.
    func branch(_ chat: ChatID, upTo message: UUID, into new: ChatID, title: String) async throws -> ChatID
    func rename(_ chat: ChatID, to title: String) async throws
    func archive(_ chats: Set<ChatID>, _ isArchived: Bool) async throws
    func delete(_ chats: Set<ChatID>) async throws
    /// Nothing of this chat is written. Said before its first question.
    func keepPrivate(_ chat: ChatID) async
}

extension ChatStoring {
    /// One page of the stored chats as `ChatKeeping` asks for it. The store knows no archive, so that page is empty. The
    /// cursor is the time of the last chat of the page before.
    public func page(matching words: String, archived: Bool, after cursor: String?, limit: Int) async throws -> ChatPage {
        guard !archived else { return ChatPage([]) }
        let before = cursor.flatMap(TimeInterval.init).map(Date.init(timeIntervalSinceReferenceDate:))
        let found = try await chats(matching: words, updatedBefore: before, limit: limit)
        let next = found.count == limit ? found.last.map { String($0.updated.timeIntervalSinceReferenceDate) } : nil
        return ChatPage(found, next: next)
    }
}
public enum ChatNews: Sendable, Equatable {
    /// A chat came, went or has another name.
    case list
    /// Read this chat again: an answer lost its words, or another window or device wrote.
    case chat(ChatID)
    /// An answer that grows and that this screen did not ask for.
    case reply(ChatID, ChatReply)
    /// Nil: the engine can be reached. Else a sentence that says why not.
    case unreachable(String?)
}

public protocol ChatTelling: Sendable {
    /// One stream for each listener. It lives as long as the listener.
    func news() -> AsyncStream<ChatNews>
}

/// The models that an engine can be told to use.
public protocol ModelPicking: Sendable {
    /// What is known now. It asks no server.
    func choices() async -> [ChatChoice]
    /// Asks the services again. `all`: also those that are not chosen.
    func refresh(for chat: ChatID, all: Bool) async
    /// What answers the next question of this chat.
    func pick(for chat: ChatID) async -> ChatPick
    func choose(_ choice: ChatChoice.ID, for chat: ChatID) async
    /// Nil takes the standard level.
    func choose(effort: String?, for chat: ChatID) async
}

/// The skills that an engine knows.
public protocol SkillOffering: Sendable {
    /// The skills that can go with the next question, each with why this model cannot take it.
    func skills(for chat: ChatID) async -> [ChatSkillRow]
}

// MARK: - The engine, as the screens know it

/// The engine behind a chat. Only `send` and `stop` are required. What else an engine can do stands in `doors`, and a
/// screen draws a control only when its door is there. No call has a default here, for the reason at `ChatKeeping`.
public protocol ChatTalking: Sendable {
    /// Takes the question and gives the answer as it grows. The last value is complete, stopped or failed. Who ends the
    /// stream early can end the turn with it, so the one who listens lives as long as the chat and not as its window. One turn runs in a chat: a second question while
    /// it runs gets one failed reply, and nothing of it is stored. `AssistantDesk` lets it wait.
    func send(_ ask: ChatAsk, in chat: ChatID) -> AsyncStream<ChatReply>
    /// The only way to stop a turn. What is written so far stays.
    func stop(_ chat: ChatID) async
    var doors: ChatDoors { get }
}

/// The parts of an engine that not every engine has.
public struct ChatDoors: Sendable {
    /// Stored chats. Nil: each question stands alone.
    public var chats: (any ChatKeeping)?
    /// A choice of models. Nil: the engine has one and says nothing about it.
    public var models: (any ModelPicking)?
    /// Cards that the person answers. Nil: this engine only reads.
    public var orders: (any OrderActing)?
    public var skills: (any SkillOffering)?
    /// What happens without a question of this screen. Nil: nothing does.
    public var news: (any ChatTelling)?

    public init(chats: (any ChatKeeping)? = nil, models: (any ModelPicking)? = nil, orders: (any OrderActing)? = nil,
                skills: (any SkillOffering)? = nil, news: (any ChatTelling)? = nil) {
        self.chats = chats
        self.models = models
        self.orders = orders
        self.skills = skills
        self.news = news
    }
}
