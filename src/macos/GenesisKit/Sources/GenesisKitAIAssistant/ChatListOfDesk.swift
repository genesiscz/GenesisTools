// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatListOfDesk.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatListOfDesk.swift
//
//  The list of chats, filled from the desk, with what only this app has: export, delete all, the switch that saves no
//  chat, and the private chat.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import AppKit
import SwiftUI
import UniformTypeIdentifiers

struct ChatListOfDesk: View {
    @ObservedObject var desk: AssistantDesk
    @State private var renaming: ChatSummary?
    @State private var deleting: ChatSummary?
    @State private var deletingAll = false
    /// The window gives the store of the app's settings.
    @AppStorage private var doNotSave: Bool
    @Environment(\.assistantWords) private var words

    init(desk: AssistantDesk) {
        self.desk = desk
        _doNotSave = AppStorage(wrappedValue: false, desk.setup.keys.doNotSave)
    }

    var body: some View {
        ChatListView(
            chats: desk.chats, open: desk.open.id, allows: [.rename, .delete], search: $desk.search,
            select: { id in
                if let chat = desk.chats.first(where: { $0.id == id }) { Task { await desk.open(chat) } }
            },
            act: { action, chat in
                if action == .rename { renaming = chat } else if action == .delete { deleting = chat }
            },
            newChat: { desk.newChat() },
            newChatMore: [ChatListEntry(title: String(localized: "New Private Chat"), symbol: "lock",
                                        help: String(localized: "Not saved (Shift Command N)"),
                                        run: { desk.newChat(isPrivate: true) })],
            privateChats: desk.privateChats,
            entries: { chat in
                [ChatListEntry(title: String(localized: "Export as Text…"), run: { ChatEditsOfDesk.export(chat, of: desk) })]
            },
            notice: doNotSave ? ChatListEntry(title: String(localized: "New chats are not saved"), symbol: "eye.slash") : nil,
            footMenu: [
                ChatListEntry(title: String(localized: "Do Not Save Chats"), isOn: doNotSave, run: { doNotSave.toggle() }),
                ChatListEntry(title: String(localized: "Delete All Chats…"), isDestructive: true,
                              isDisabled: desk.chats.isEmpty, run: { deletingAll = true }),
            ],
            footHelp: String(localized: "Saving and deleting chats"),
            rowHelp: String(localized: "Rename, export or delete this chat"))
        .onChange(of: desk.search) { Task { await desk.reloadList() } }
        .modifier(ChatEditsOfDesk(desk: desk, renaming: $renaming, deleting: $deleting))
        .alert(String(localized: "Delete all chats?"), isPresented: $deletingAll) {
            Button(String(localized: "Delete All"), role: .destructive) { Task { await desk.deleteAll() } }
            Button(String(localized: "Cancel"), role: .cancel) {}
        } message: {
            Text(verbatim: words.everyChatGoes)
        }
    }
}

/// What the window of the chat holds: the list of chats and the chat.
public struct ChatWindowView: View {
    @Environment(\.assistantLook) private var look
    let desk: AssistantDesk
    let openSource: (ChatSource) -> Void
    let openAnswers: () -> Void
    @AppStorage private var showsList: Bool

    static let listWidth: CGFloat = 240

    public init(desk: AssistantDesk, openSource: @escaping (ChatSource) -> Void = { _ in },
                openAnswers: @escaping () -> Void = {}) {
        self.desk = desk
        self.openSource = openSource
        self.openAnswers = openAnswers
        _showsList = AppStorage(wrappedValue: true, desk.setup.keys.showsList)
    }

    public var body: some View {
        HStack(spacing: 0) {
            if showsList {
                ChatListOfDesk(desk: desk).frame(width: Self.listWidth)
                Divider().overlay(look.colors.glassBorder)
            }
            ChatView(desk: desk, openSource: openSource, openAnswers: openAnswers,
                     toggleList: { showsList.toggle() })
        }
        .preferredColorScheme(look.scheme)
    }
}
