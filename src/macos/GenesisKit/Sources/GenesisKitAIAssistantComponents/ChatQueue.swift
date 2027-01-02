// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatQueue.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatQueue.swift
//
//  The questions that wait while an answer is written, and how they look above the field.
//

import GenesisKitAIBorder
import SwiftUI

/// A question that waits for the answer before it, with what was put into it.
nonisolated public struct ChatWaiting: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public var question: String
    public var chips: [ChatChip]
    public var skill: ChatSkill?

    public init(question: String, chips: [ChatChip] = [], skill: ChatSkill? = nil) {
        self.question = question
        self.chips = chips
        self.skill = skill
    }
}

/// The questions that wait, for each chat by itself. They are kept in memory only.
nonisolated public struct ChatQueue: Equatable, Sendable {
    public static let room = 3
    /// How many may wait in one chat.
    public let most: Int

    private var waiting: [ChatID: [ChatWaiting]] = [:]
    /// Chats whose first one goes also after a stopped or a failed answer, because the person asked for it.
    private var forced: Set<ChatID> = []

    public init(most: Int = ChatQueue.room) { self.most = most }

    public subscript(chat: ChatID) -> [ChatWaiting] { waiting[chat] ?? [] }

    public var chats: Set<ChatID> { Set(waiting.keys) }

    /// False when there is no room.
    public mutating func add(_ item: ChatWaiting, to chat: ChatID) -> Bool {
        guard self[chat].count < most else { return false }
        waiting[chat, default: []].append(item)
        return true
    }

    /// Goes first, and goes whatever the answer before it does.
    public mutating func jump(_ item: ChatWaiting, in chat: ChatID) {
        waiting[chat, default: []].insert(item, at: 0)
        forced.insert(chat)
    }

    public mutating func take(_ id: ChatWaiting.ID, from chat: ChatID) -> ChatWaiting? {
        guard let index = self[chat].firstIndex(where: { $0.id == id }) else { return nil }
        if index == 0 { forced.remove(chat) }
        let item = waiting[chat]?.remove(at: index)
        if self[chat].isEmpty { waiting[chat] = nil }
        return item
    }

    /// The question that goes after an answer that ended like this. Nil: the person decides.
    public mutating func next(for chat: ChatID, after state: ChatReply.State) -> ChatWaiting? {
        guard let first = self[chat].first, state == .complete || forced.contains(chat) else { return nil }
        return take(first.id, from: chat)
    }

    public mutating func drop(_ chat: ChatID) {
        waiting[chat] = nil
        forced.remove(chat)
    }
}

/// The waiting questions, grey, above the field.
public struct ChatWaitingList: View {
    @Environment(\.assistantLook) private var look
    let items: [ChatWaiting]
    let sendNow: (ChatWaiting.ID) -> Void
    let takeBack: (ChatWaiting.ID) -> Void

    public init(items: [ChatWaiting], sendNow: @escaping (ChatWaiting.ID) -> Void,
                takeBack: @escaping (ChatWaiting.ID) -> Void) {
        self.items = items
        self.sendNow = sendNow
        self.takeBack = takeBack
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.xs) {
            Text("Waiting")
                .font(look.font(.caption, size: 11))
                .foregroundColor(look.colors.textTertiary)
                .accessibilityAddTraits(.isHeader)
            ForEach(items) { item in row(item) }
        }
        .padding(.horizontal, look.sizes.xs)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(String(localized: "Waiting questions"))
    }

    private func row(_ item: ChatWaiting) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
            if item.skill != nil {
                Image(systemName: "wand.and.stars").accessibilityLabel(String(localized: "With a skill"))
            }
            if !item.chips.isEmpty {
                Image(systemName: "paperclip").accessibilityLabel(String(localized: "With attachments"))
            }
            Text(verbatim: item.question)
                .font(look.font(.body, size: 13))
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: look.sizes.sm) {
                    ChatLinkButton(title: String(localized: "Send Now")) { sendNow(item.id) }.fixedSize()
                    ChatLinkButton(title: String(localized: "Back to the Field")) { takeBack(item.id) }.fixedSize()
                }
                HStack(spacing: look.sizes.xs) {
                    ChatIcon("arrow.up.circle", String(localized: "Send Now")) { sendNow(item.id) }
                    ChatIcon("arrow.uturn.down", String(localized: "Back to the Field")) { takeBack(item.id) }
                }
            }
        }
        .foregroundColor(look.colors.textSecondary)
    }
}
