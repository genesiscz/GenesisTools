// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Chat/ChatEngineDoors.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import GenesisKitAIBorder
import Foundation

// What the screens ask of this engine, and the doors that it has. `OrderActing` is declared with the orders.

extension ChatEngine: ChatTalking, ChatKeeping, ModelPicking, SkillOffering {
    public nonisolated var doors: ChatDoors { ChatDoors(chats: self, models: self, orders: self, skills: self) }

    public nonisolated func send(_ ask: ChatAsk, in chat: ChatID) -> AsyncStream<ChatReply> {
        if ask.replaces != nil {
            return askAgain(in: chat, with: ask.model, attachments: ask.attachments, skill: ask.skill, writes: ask.writes,
                            byItself: ask.byItself)
        }
        return send(ask.text, in: chat, with: ask.attachments, skill: ask.skill, model: ask.model, writes: ask.writes,
                    byItself: ask.byItself)
    }

    // MARK: - Stored chats

    public nonisolated var allows: Set<ChatListAction> { [.rename, .delete, .branch, .askAgain] }

    public func chats(matching words: String, archived: Bool, after cursor: String?, limit: Int) async throws -> ChatPage {
        try await chats.page(matching: words, archived: archived, after: cursor, limit: limit)
    }

    public func rename(_ chat: ChatID, to title: String) async throws { try await chats.rename(chat, to: title) }

    public func delete(_ gone: Set<ChatID>) async throws {
        for chat in gone {
            forgetHandovers(of: chat)
            try await chats.delete(chat)
        }
    }

    public func archive(_ chats: Set<ChatID>, _ isArchived: Bool) async throws { throw NotOffered() }

    /// The store knows which chats are private.
    public func keepPrivate(_ chat: ChatID) async {}

    // MARK: - Models

    public func refresh(for chat: ChatID, all: Bool) async { await refreshChoices(for: chat, all: all) }
}
