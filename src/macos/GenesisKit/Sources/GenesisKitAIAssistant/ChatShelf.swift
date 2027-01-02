// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatShelf.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatShelf.swift
//
//  Where the chats of the app are kept: in the store, or, while "Do not save chats" is on, only in memory until
//  the app quits. A chat stays where it began.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Foundation

public actor ChatShelf: ChatStoring {

    private let kept: any ChatStoring
    private let unsaved = ChatMemory()
    private var unsavedIDs: Set<ChatID> = []
    /// Those that are private. A chat that is unsaved only because of the switch still remembers.
    private var privateIDs: Set<ChatID> = []
    /// Deleted by the person, not yet erased. No list shows them.
    private var hidden: Set<ChatID>
    /// Where the ids of those that the store keeps are written down.
    private let defaults: @Sendable () -> UserDefaults?
    private let doNotSave: @Sendable () -> Bool
    /// What is taken out of an answer before it is stored, when secrets are masked.
    private let mask: @Sendable (String) -> String
    /// Which of these sources the app still has. One that is not in the answer counts as gone.
    private let remaining: @Sendable (Set<SourceRef>) async -> Set<SourceRef>
    private let keys: AssistantKeys
    /// A deleted chat is still in the copies that the app made, so they go.
    private let removeOwnCopies: @Sendable () -> Void

    /// Those of the store: an erase reaches the chats in memory through `sourcesErased` as well.
    public nonisolated var ownedKinds: Set<SourceKind> { kept.ownedKinds }

    /// `doNotSave` and `mask` have no default: an app that forgets one would save what it must not, and nothing would say so.
    public init(kept: any ChatStoring, doNotSave: @escaping @Sendable () -> Bool,
         mask: @escaping @Sendable (String) -> String,
         remaining: @escaping @Sendable (Set<SourceRef>) async -> Set<SourceRef> = { $0 },
         defaults: @escaping @Sendable () -> UserDefaults? = { nil },
         removeOwnCopies: @escaping @Sendable () -> Void = {},
         keys: AssistantKeys) {
        self.keys = keys
        self.removeOwnCopies = removeOwnCopies
        self.defaults = defaults
        hidden = Set(defaults().map({ ChatDeletion.waiting(in: $0, keys: keys) }) ?? [])
        self.kept = kept
        self.remaining = remaining
        self.doNotSave = doNotSave
        self.mask = mask
    }

    private func place(of chat: ChatID) -> any ChatStoring { unsavedIDs.contains(chat) ? unsaved : kept }

    /// A private chat: everything of it stays in memory until the app quits. Said before it is first stored.
    public func keepInMemory(_ chat: ChatID) {
        unsavedIDs.insert(chat)
        privateIDs.insert(chat)
    }

    public func isPrivate(_ chat: ChatID) -> Bool { privateIDs.contains(chat) }

    /// A branch is kept where the chat that it comes from is kept. Said before it is first stored.
    public func keepBranch(_ branch: ChatID, of chat: ChatID) {
        if unsavedIDs.contains(chat) { unsavedIDs.insert(branch) }
        if privateIDs.contains(chat) { privateIDs.insert(branch) }
    }

    public func create(_ chat: ChatID, title: String, at time: Date) async throws {
        if doNotSave() { unsavedIDs.insert(chat) }
        try await place(of: chat).create(chat, title: title, at: time)
    }

    public func append(_ message: ChatMessage, to chat: ChatID) async throws {
        var message = message
        if message.role == .model {
            let masked = mask(message.text)
            // What the check marked was counted in the other text.
            if masked != message.text { (message.text, message.marked) = (masked, nil) }
        }
        try await place(of: chat).append(message, to: chat)
    }

    public func chats(matching words: String, updatedBefore: Date?, limit: Int) async throws -> [ChatSummary] {
        // As many more as are hidden, so that the limit still gives that many.
        let wanted = limit + hidden.count
        let saved = try await kept.chats(matching: words, updatedBefore: updatedBefore, limit: wanted)
        let held = await unsaved.chats(matching: words, updatedBefore: updatedBefore, limit: wanted)
        let shown = (saved + held).filter { !hidden.contains($0.id) }
        return Array(shown.sorted { $0.updated > $1.updated }.prefix(limit))
    }

    public func messages(of chat: ChatID) async throws -> [ChatMessage] { try await place(of: chat).messages(of: chat) }

    /// Of saved chats only: what is held in memory is not counted.
    public func questions(since: Date) async throws -> [ChatQuestion] {
        try await kept.questions(since: since).filter { !hidden.contains($0.chat) }
    }

    public func highestNumber(of chat: ChatID) async throws -> Int { try await place(of: chat).highestNumber(of: chat) }

    public func rename(_ chat: ChatID, to title: String) async throws { try await place(of: chat).rename(chat, to: title) }

    public func remove(_ message: UUID, from chat: ChatID) async throws {
        try await place(of: chat).remove(message, from: chat)
    }

    /// Until `delete` or `bringBack`. The chat keeps its place and its words.
    public func hide(_ chat: ChatID) {
        hidden.insert(chat)
        if !unsavedIDs.contains(chat), let defaults = defaults() { ChatDeletion.note(chat, in: defaults, keys: keys) }
    }

    public func bringBack(_ chat: ChatID) {
        hidden.remove(chat)
        if let defaults = defaults() { ChatDeletion.forget(chat, in: defaults, keys: keys) }
    }

    public func delete(_ chat: ChatID) async throws {
        try await place(of: chat).delete(chat)
        if !unsavedIDs.contains(chat) { removeOwnCopies() }
        unsavedIDs.remove(chat)
        bringBack(chat)
    }

    /// Both places are told: a private chat can hold an answer from a source that is gone.
    public func sourcesErased(_ sources: Set<SourceRef>) async throws {
        await unsaved.sourcesErased(sources)
        try await kept.sourcesErased(sources)
    }

    public func deleteAllChats() async throws {
        try await kept.deleteAllChats()
        removeOwnCopies()
        await forgetUnsaved()
        hidden = []
        if let defaults = defaults() { ChatDeletion.keep([], in: defaults, keys: keys) }
    }

    /// Whether this chat is one of those that are kept only in memory.
    public func holds(_ chat: ChatID) -> Bool { unsavedIDs.contains(chat) }

    /// A limit of the app removed sources with their words.
    public func forgetAged() async {
        let used = await unsaved.sources
        guard !used.isEmpty else { return }
        await unsaved.takeWords(of: used.subtracting(await remaining(used)))
    }

    /// Sources were erased. The store takes their words out of its chats; it cannot reach the ones held here.
    public func forgetUnsaved() async {
        await unsaved.deleteAllChats()
        hidden.subtract(unsavedIDs)
        unsavedIDs = []
    }
}
