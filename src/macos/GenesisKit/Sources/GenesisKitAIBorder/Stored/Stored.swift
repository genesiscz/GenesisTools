// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantBorder/Stored/Stored.swift at 2027-01-02T01:08:48+01:00 at commit hash b7fa52946deb98d340147d0b23c31e83871e1d0d
import CryptoKit
import Foundation

// The stored types of a chat, and what a store of chats promises. This folder names nothing outside of itself.

public struct ChatID: Hashable, Sendable {
    public let uuid: UUID
    public init(_ uuid: UUID = UUID()) { self.uuid = uuid }

    /// For a server that names its chats with text. The same name always gives the same id. The engine keeps the name.
    public init(named name: String) {
        if let uuid = UUID(uuidString: name) { self.uuid = uuid; return }
        let hash = Array(SHA256.hash(data: Data(name.utf8)).prefix(16))
        uuid = hash.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
    }
}

/// What one answer cost, as the service of the model counted it.
public struct ChatUsage: Hashable, Sendable {
    public var inputTokens: Int
    public var cachedTokens: Int
    public var outputTokens: Int
    /// In millionths of a US dollar. Nil when the price is not known.
    public var cost: Int?

    public init(inputTokens: Int, cachedTokens: Int = 0, outputTokens: Int, cost: Int? = nil) {
        self.inputTokens = inputTokens
        self.cachedTokens = cachedTokens
        self.outputTokens = outputTokens
        self.cost = cost
    }
}

public struct ChatMessage: Identifiable, Hashable, Sendable {
    /// The numbers are stored. They never change.
    public enum Role: Int, Sendable { case person = 0, model = 1 }
    /// `removed`: a source of the answer was erased, so its words are gone. The numbers are stored.
    public enum State: Int, Sendable { case complete = 0, stopped = 1, failed = 2, removed = 3 }

    public let id: UUID
    public var role: Role
    public var text: String
    public var created: Date
    public var state: State
    public var providerID: String?
    public var modelName: String?
    public var usage: ChatUsage?
    public var used: [UsedSource]
    /// Characters that the check marked when the answer was written. Nil: not checked.
    public var marked: [Range<Int>]?

    public init(id: UUID = UUID(), role: Role, text: String, created: Date, state: State = .complete,
                providerID: String? = nil, modelName: String? = nil, usage: ChatUsage? = nil, used: [UsedSource] = [],
                marked: [Range<Int>]? = nil) {
        self.id = id
        self.role = role
        self.text = text
        self.created = created
        self.state = state
        self.providerID = providerID
        self.modelName = modelName
        self.usage = usage
        self.used = used
        self.marked = marked
    }
}

/// "Stays here": the words of this answer go to no model outside this Mac, also in a later turn. It is stored in front of
/// the provider, as it is today, so no new column is needed.
extension ChatMessage {
    private static let mark = "here:"
    public static func here(_ provider: String) -> String { mark + provider }
    public static func staysHere(_ providerID: String?) -> Bool { providerID?.hasPrefix(mark) == true }
    public var staysHere: Bool { Self.staysHere(providerID) }
    /// The provider that was chosen when it was written.
    public var chosenProvider: String? { providerID.map { staysHere ? String($0.dropFirst(Self.mark.count)) : $0 } }
}

/// A failed answer has no words, so the sentence that says why is kept where they would be, marked, and no new column is
/// needed. It is no answer: a later turn, a search and an export do not read it. A store that searches the texts of
/// messages in its own way leaves out each one with a `failureReason`.
extension ChatMessage {
    private static let failureMark = "\u{E000}failed:"
    public static func failure(_ reason: String) -> String { failureMark + reason }
    /// Why this answer failed. Nil for every other message.
    public var failureReason: String? {
        role == .model && state == .failed && text.hasPrefix(Self.failureMark)
            ? String(text.dropFirst(Self.failureMark.count)) : nil
    }
}

/// An answer that code wrote keeps the name of its plug-in as its model, marked, so no new column is needed.
extension ChatMessage {
    private static let codeMark = "code:"
    public static func byCode(_ plugin: String) -> String { codeMark + plugin }
    public static func codedBy(_ modelName: String) -> String? {
        modelName.hasPrefix(codeMark) ? String(modelName.dropFirst(codeMark.count)) : nil
    }
    public var writtenByCode: String? { modelName.flatMap(Self.codedBy) }
}

public struct ChatSummary: Identifiable, Hashable, Sendable {
    public let id: ChatID
    public var title: String
    public var created: Date
    public var updated: Date
    public var messages: Int
    /// The chat that this one was branched from.
    public var parent: ChatID?
    public var isArchived: Bool

    public init(id: ChatID, title: String, created: Date, updated: Date, messages: Int, parent: ChatID? = nil,
                isArchived: Bool = false) {
        self.id = id
        self.title = title
        self.created = created
        self.updated = updated
        self.messages = messages
        self.parent = parent
        self.isArchived = isArchived
    }
}

/// One question of a person, without its answer.
public struct ChatQuestion: Hashable, Sendable {
    public let chat: ChatID
    public var text: String
    public var time: Date
    public init(chat: ChatID, text: String, time: Date) { self.chat = chat; self.text = text; self.time = time }
}

public enum ChatStoreError: Error, Equatable, Sendable {
    /// The chat was deleted meanwhile. An answer that arrives after that is not stored.
    case gone(ChatID)
    /// The store has no place for a source of this kind. Nothing of the message is stored.
    case cannotKeep(SourceKind)
}

/// Where chats are kept. A store promises six things:
/// 1. A message is stored whole, with the sources that it used, or not at all.
/// 2. When a source that lives in this store is erased, every answer that used it, cited or not, loses its words, its
///    marks and its sources in the same transaction and gets the state `removed`. The store does this by itself. For a
///    source that lives elsewhere, `sourcesErased` does the same.
/// 3. An answer that arrives after one of its sources was erased is stored as `removed`, without words.
/// 4. `highestNumber` never goes down, also when answers are removed or deleted.
/// 5. A source of a kind that the store does not know is kept like the others, or the whole message is refused with
///    `cannotKeep`. It is never dropped in silence, because then its answer would keep its words after the erase.
/// 6. Nothing is stored in a chat that was deleted: `append` throws `gone`.
public protocol ChatStoring: Sendable {
    /// The kinds of the sources that live in this store, so that it takes the words out by itself when one is erased.
    /// For every other kind the engine asks the owner when a chat opens. There is no default.
    var ownedKinds: Set<SourceKind> { get }
    func create(_ chat: ChatID, title: String, at time: Date) async throws
    func append(_ message: ChatMessage, to chat: ChatID) async throws
    /// The one that was used last comes first. No words give all.
    func chats(matching words: String, updatedBefore: Date?, limit: Int) async throws -> [ChatSummary]
    func messages(of chat: ChatID) async throws -> [ChatMessage]
    func questions(since: Date) async throws -> [ChatQuestion]
    /// These sources lived outside of this store and are gone. The engine calls it when their owner says so.
    func sourcesErased(_ sources: Set<SourceRef>) async throws
    func highestNumber(of chat: ChatID) async throws -> Int
    func rename(_ chat: ChatID, to title: String) async throws
    func remove(_ message: UUID, from chat: ChatID) async throws
    func delete(_ chat: ChatID) async throws
    func deleteAllChats() async throws
}
