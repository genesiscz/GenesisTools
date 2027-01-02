// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantTestHelpers/ChatMemory.swift at 2027-01-02T02:04:54+01:00 at commit hash ac5f0406837f3cdb071c5a3bcb994da8f43bd8dd
//
//  ChatMemory.swift
//  AssistantTestHelpers
//
//  Chats that live as long as the app runs. Nothing of them is written to disk.
//

import Foundation

public actor ChatMemory: ChatStoring {
    private struct Stored {
        var title: String
        let created: Date
        var updated: Date
        var messages: [ChatMessage] = []
        var highest = 0
    }

    private var stored: [ChatID: Stored] = [:]
    /// What was erased while this app runs. An answer that still grew at the erase is appended after it.
    private var erased: Set<SourceRef> = []

    public nonisolated let ownedKinds: Set<SourceKind>

    /// `ownedKinds`: the kinds that the one who erases them reports here by itself.
    public init(ownedKinds: Set<SourceKind> = []) { self.ownedKinds = ownedKinds }

    public func create(_ chat: ChatID, title: String, at time: Date) {
        stored[chat] = Stored(title: title, created: time, updated: time)
    }

    public func append(_ message: ChatMessage, to chat: ChatID) throws {
        guard let highest = stored[chat]?.highest else { throw ChatStoreError.gone(chat) }
        stored[chat]?.highest = max(highest, message.used.map(\.number).max() ?? 0)
        var message = message
        if message.used.contains(where: { erased.contains($0.source) }) {
            (message.text, message.state, message.marked, message.used) = ("", .removed, nil, [])
        }
        stored[chat]?.messages.append(message)
        let updated = max(stored[chat]?.updated ?? message.created, message.created)
        stored[chat]?.updated = updated
    }

    /// Each word is in the title or in a message. Case and accents do not count.
    public func chats(matching words: String, updatedBefore: Date?, limit: Int) -> [ChatSummary] {
        let wanted = words.split(whereSeparator: \.isWhitespace)
        let found = stored.filter { _, chat in
            if let updatedBefore, chat.updated >= updatedBefore { return false }
            // Why an answer failed is no answer, so it is not searched.
            let texts = [chat.title] + chat.messages.filter { $0.failureReason == nil }.map(\.text)
            return wanted.allSatisfy { word in
                texts.contains { $0.range(of: word, options: [.caseInsensitive, .diacriticInsensitive]) != nil }
            }
        }
        return found.sorted { $0.value.updated > $1.value.updated }.prefix(limit).map { id, chat in
            ChatSummary(id: id, title: chat.title, created: chat.created, updated: chat.updated,
                        messages: chat.messages.count)
        }
    }

    public func messages(of chat: ChatID) -> [ChatMessage] { stored[chat]?.messages ?? [] }

    public func questions(since: Date) -> [ChatQuestion] {
        stored.flatMap { id, chat in
            chat.messages.filter { $0.role == .person && $0.created >= since }
                .map { ChatQuestion(chat: id, text: $0.text, time: $0.created) }
        }
    }

    public func highestNumber(of chat: ChatID) -> Int { stored[chat]?.highest ?? 0 }

    public func rename(_ chat: ChatID, to title: String) throws {
        guard stored[chat] != nil else { throw ChatStoreError.gone(chat) }
        stored[chat]?.title = title
    }

    public func remove(_ message: UUID, from chat: ChatID) throws {
        guard stored[chat] != nil else { throw ChatStoreError.gone(chat) }
        stored[chat]?.messages.removeAll { $0.id == message }
    }

    /// The sources of every answer that is held here.
    public var sources: Set<SourceRef> { Set(stored.values.flatMap(\.messages).flatMap(\.used).map(\.source)) }

    /// An answer that used one of these loses its words, its marks and its sources, and keeps its place.
    public func sourcesErased(_ sources: Set<SourceRef>) {
        empty(Set(sources)) { message in
            message.marked = nil
            message.used = []
        }
    }

    /// An answer that used one of these loses its text and keeps its place, its marks and its sources.
    public func takeWords(of sources: Set<SourceRef>) { empty(sources) { _ in } }

    private func empty(_ sources: Set<SourceRef>, also: (inout ChatMessage) -> Void) {
        erased.formUnion(sources)
        for chat in stored.keys {
            for index in stored[chat]?.messages.indices ?? 0..<0
            where stored[chat]?.messages[index].used.contains(where: { sources.contains($0.source) }) == true {
                stored[chat]?.messages[index].text = ""
                stored[chat]?.messages[index].state = .removed
                also(&stored[chat]!.messages[index])
            }
        }
    }

    public func delete(_ chat: ChatID) { stored[chat] = nil }

    public func deleteAllChats() { stored = [:] }
}
