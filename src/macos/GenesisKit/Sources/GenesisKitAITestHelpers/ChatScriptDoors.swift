// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/AssistantParts/Sources/AssistantTestHelpers/ChatScriptDoors.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatScriptDoors.swift
//  AssistantTestHelpers
//
//  The chat that plays a script as an engine with doors. It has no news.
//

import GenesisKitAIBorder
import Foundation

extension ScriptedChat: ChatTalking, ChatKeeping, ModelPicking, OrderActing, SkillOffering {
    public nonisolated var doors: ChatDoors { ChatDoors(chats: self, models: self, orders: self, skills: self) }

    /// The script reads no attachment.
    public nonisolated func send(_ ask: ChatAsk, in chat: ChatID) -> AsyncStream<ChatReply> {
        if ask.replaces != nil {
            return askAgain(in: chat, with: ask.model, skill: ask.skill, writes: ask.writes)
        }
        return send(ask.text, in: chat, with: ask.attachments, skill: ask.skill, model: ask.model, writes: ask.writes)
    }

    // MARK: - Stored chats

    public nonisolated var allows: Set<ChatListAction> { [.rename, .delete, .branch, .askAgain] }

    public func chats(matching words: String, archived: Bool, after cursor: String?, limit: Int) async throws -> ChatPage {
        try await store.page(matching: words, archived: archived, after: cursor, limit: limit)
    }

    public func rename(_ chat: ChatID, to title: String) async throws { try await store.rename(chat, to: title) }

    public func delete(_ chats: Set<ChatID>) async throws {
        for chat in chats { try await store.delete(chat) }
    }

    public func archive(_ chats: Set<ChatID>, _ isArchived: Bool) async throws { throw NotOffered() }

    public func keepPrivate(_ chat: ChatID) async {}

    // MARK: - Models and cards

    public func refresh(for chat: ChatID, all: Bool) async {}

    /// Only a draft can be changed on a card of the script.
    public func revise(_ order: UUID, target: Int, to action: CommandAction, in chat: ChatID) async -> ChatOrder? {
        guard target == 0, case .draft(let draft) = action else { return nil }
        return revise(order, draft: draft, in: chat)
    }
}
