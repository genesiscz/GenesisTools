// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatUndo.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatUndo.swift
//
//  A deleted chat is hidden for ten seconds and only then erased. Its id is written down, so that a quit erases it
//  at once, and a start erases what a crash left behind.
//

import GenesisKitAIBorder
import SwiftUI

/// The chat that can still be taken back.
nonisolated public struct ChatDeleted: Equatable, Sendable {
    public let chat: ChatID
    public let title: String
    /// It was the open one, so that Undo opens it again.
    public let wasOpen: Bool

    public init(chat: ChatID, title: String, wasOpen: Bool = false) {
        self.chat = chat
        self.title = title
        self.wasOpen = wasOpen
    }
}

/// The ids of the chats that wait to be erased. Ids only, no words of a chat.
nonisolated public enum ChatDeletion {
    public static func waiting(in defaults: UserDefaults, keys: AssistantKeys) -> [ChatID] {
        (defaults.stringArray(forKey: keys.waitingToBeErased) ?? []).compactMap { UUID(uuidString: $0).map { ChatID($0) } }
    }

    public static func keep(_ chats: [ChatID], in defaults: UserDefaults, keys: AssistantKeys) {
        defaults.set(chats.map(\.uuid.uuidString), forKey: keys.waitingToBeErased)
    }

    public static func note(_ chat: ChatID, in defaults: UserDefaults, keys: AssistantKeys) {
        keep(waiting(in: defaults, keys: keys).filter { $0 != chat } + [chat], in: defaults, keys: keys)
    }

    public static func forget(_ chat: ChatID, in defaults: UserDefaults, keys: AssistantKeys) {
        keep(waiting(in: defaults, keys: keys).filter { $0 != chat }, in: defaults, keys: keys)
    }

    /// At a quit and at a start. One that cannot be erased stays written down. Says how many were erased.
    @discardableResult
    public static func finish(in store: any ChatStoring, defaults: UserDefaults, keys: AssistantKeys) async -> Int {
        var erased = 0
        for chat in waiting(in: defaults, keys: keys) {
            do {
                try await store.delete(chat)
                forget(chat, in: defaults, keys: keys)
                erased += 1
            } catch {
                continue
            }
        }
        return erased
    }
}

/// Above the field while a deleted chat can be taken back.
public struct ChatDeletedLine: View {
    @Environment(\.assistantLook) private var look
    let title: String
    let undo: () -> Void

    /// `undo` puts the deleted thing back.
    public init(title: String, undo: @escaping () -> Void) {
        self.title = title
        self.undo = undo
    }

    public init(_ deleted: ChatDeleted, undo: @escaping () -> Void) {
        self.init(title: deleted.title, undo: undo)
    }

    public var body: some View {
        HStack(spacing: look.sizes.sm) {
            Image(systemName: "trash")
                .foregroundColor(look.colors.textSecondary)
                .accessibilityHidden(true)
            Text("Deleted “\(title)”")
                .lineLimit(1)
                .truncationMode(.middle)
                .foregroundColor(look.colors.textPrimary)
            Spacer(minLength: look.sizes.sm)
            Button(String(localized: "Undo"), action: undo)
                .buttonStyle(FieldButtonStyle())
                .fixedSize()
        }
        .font(look.font(.caption, size: 12, weight: .regular))
        .padding(.horizontal, look.sizes.md)
        .padding(.vertical, look.sizes.sm)
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.sm))
        .overlay(RoundedRectangle(cornerRadius: look.corners.sm).stroke(look.colors.glassBorder, lineWidth: 1))
        .padding(.horizontal, look.sizes.md)
        .padding(.bottom, look.sizes.xs)
        .accessibilityElement(children: .contain)
    }
}
