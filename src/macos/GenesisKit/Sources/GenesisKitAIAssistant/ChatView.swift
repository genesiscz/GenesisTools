// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatView.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatView.swift
//
//  The chat itself: its head, the messages and the field. A side column and the window show the same one.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

/// The chat that the desk shows, without a list of chats. An app that shows a chat in a column of its own takes this one.
public struct ChatView: View {
    @ObservedObject private var desk: AssistantDesk
    private let openSource: (ChatSource) -> Void
    private let openAnswers: () -> Void
    private let close: (() -> Void)?
    private let toggleList: (() -> Void)?

    /// `close`: only a side column has one. `toggleList`: only a window with a list of chats has one.
    public init(desk: AssistantDesk, openSource: @escaping (ChatSource) -> Void, openAnswers: @escaping () -> Void,
                close: (() -> Void)? = nil, toggleList: (() -> Void)? = nil) {
        self.desk = desk
        self.openSource = openSource
        self.openAnswers = openAnswers
        self.close = close
        self.toggleList = toggleList
    }

    public var body: some View {
        ChatPage(session: desk.open, openSource: openSource, openAnswers: openAnswers, close: close,
                   toggleList: toggleList)
    }
}

private struct ChatPage: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var session: AssistantChat
    let openSource: (ChatSource) -> Void
    let openAnswers: () -> Void
    /// Only a side column has one.
    var close: (() -> Void)?
    /// Only the window has a list of chats.
    var toggleList: (() -> Void)?

    @State private var renaming: ChatSummary?
    @State private var deleting: ChatSummary?
    @State private var showsPalette = false
    @AppStorage private var shortcutData: Data

    init(session: AssistantChat, openSource: @escaping (ChatSource) -> Void, openAnswers: @escaping () -> Void,
         close: (() -> Void)?, toggleList: (() -> Void)?) {
        self.session = session
        self.openSource = openSource
        self.openAnswers = openAnswers
        self.close = close
        self.toggleList = toggleList
        _shortcutData = AppStorage(wrappedValue: Data(), session.desk.setup.keys.shortcuts)
    }

    var body: some View {
        VStack(spacing: 0) {
            ChatHead(session: session, toggleList: toggleList, close: close, openAnswers: openAnswers, renaming: $renaming,
                     deleting: $deleting)
            Divider().overlay(look.colors.glassBorder)
            ChatFindLine(session: session, live: session.live, find: session.find)
            ChatThreadView(session: session, live: session.live, openSource: openSource, openAnswers: openAnswers,
                         find: session.find)
            if session.factDraft != nil { ChatProposalOfSession(session: session) }
            if let deleted = session.desk.deleted {
                ChatDeletedLine(title: deleted.title) { Task { await session.desk.undoDelete() } }
            }
            ChatComposerOfSession(session: session, openAnswers: openAnswers, close: close)
        }
        .background(look.colors.background)
        .dropDestination(for: URL.self) { urls, _ in
            guard urls.contains(where: \.isFileURL) else { return false }
            session.addFiles(urls)
            return true
        }
        .background {
            Button(String(localized: "Find Anything")) { showsPalette = true }
                .keyboardShortcut("k", modifiers: .command)
                .opacity(0)
                .accessibilityHidden(true)
            Button(String(localized: "Find in Chat")) { session.find.open() }
                .keyboardShortcut("f", modifiers: .command)
                .opacity(0)
                .accessibilityHidden(true)
        }
        .sheet(isPresented: $showsPalette) {
            ChatPaletteView(model: ChatPaletteModel(session.desk)) {
                showsPalette = false
                session.focus()
            }
        }
        .modifier(ChatEditsOfDesk(desk: session.desk, renaming: $renaming, deleting: $deleting))
        .modifier(ChatShortcutNaming(question: $session.namingShortcut) { name, question in
            shortcutData = ChatShortcuts.data(ChatShortcuts.saving(name, question: question,
                                                                   into: ChatShortcuts.read(shortcutData)))
        })
        .task { await session.desk.appeared() }
        // The settings may have changed in another window meanwhile.
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didBecomeKeyNotification)) { _ in
            Task { await session.desk.appeared() }
        }
    }
}

/// The title and the buttons above the messages. The one who holds it shows what rename and delete ask.
struct ChatHead: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var session: AssistantChat
    var toggleList: (() -> Void)?
    var close: (() -> Void)?
    @Binding var renaming: ChatSummary?
    @Binding var deleting: ChatSummary?

    @AppStorage private var detail: ChatDetail
    @State private var width: CGFloat = 520
    @State private var isHandingOver = false
    /// The page of the models, from the list of "Hand to Another Model".
    var openAnswers: () -> Void

    init(session: AssistantChat, toggleList: (() -> Void)? = nil, close: (() -> Void)? = nil,
         openAnswers: @escaping () -> Void = {}, renaming: Binding<ChatSummary?>, deleting: Binding<ChatSummary?>) {
        self.session = session
        self.toggleList = toggleList
        self.close = close
        self.openAnswers = openAnswers
        _renaming = renaming
        _deleting = deleting
        _detail = AppStorage(wrappedValue: .everything, session.desk.setup.keys.detail)
    }

    /// A chat is stored once a question of it was asked.
    private var stored: ChatSummary? {
        session.entries.isEmpty && !session.isOpening ? nil : ChatSummary(id: session.id, title: session.title, created: Date(),
                                                     updated: Date(), messages: session.entries.count)
    }

    var body: some View {
        HStack(spacing: look.sizes.xs) {
            if let toggleList {
                ChatIcon("sidebar.left", String(localized: "Show or hide the list of chats"), action: toggleList)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: session.title)
                    .font(look.font(.headline, size: 14))
                    .foregroundColor(look.colors.textPrimary)
                    .lineLimit(1)
                    .onTapGesture(count: 2) { renaming = stored }
                    .accessibilityAddTraits(.isHeader)
                if session.isPrivate { privateMark }
            }
            .padding(.leading, look.sizes.xs)
            Spacer(minLength: look.sizes.sm)
            detailMenu
            moreMenu
                .popover(isPresented: $isHandingOver, arrowEdge: .bottom) {
                    ChatHandOverList(askWith: ChatAskWith(choices: session.handOverModels, choose: { model in
                        Task { await session.handOver(to: model) }
                    }, setUp: openAnswers, opened: { await session.modelMenuOpened() })) { isHandingOver = false }
                }
            ChatIcon("square.and.pencil", String(localized: "New Chat (Command N)")) { session.desk.newChat() }
                .keyboardShortcut("n", modifiers: .command)
            if let close {
                ChatIcon("xmark", String(localized: "Close (Esc)"), action: close)
            }
        }
        .padding(.horizontal, look.sizes.sm)
        .frame(height: 44)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
    }

    private var privateMark: some View {
        HStack(spacing: look.sizes.xs) {
            Image(systemName: "lock.fill")
                .font(.system(size: 9, weight: .semibold))
                .foregroundColor(look.colors.accent)
                .accessibilityHidden(true)
            Text("Private, not saved")
                .font(look.font(.caption, size: 11, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .lineLimit(1)
        }
    }

    private var detailMenu: some View {
        Menu {
            Picker(String(localized: "Detail"), selection: $detail) {
                ForEach(ChatDetail.allCases) { Label($0.title, systemImage: $0.symbol).tag($0) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            HStack(spacing: look.sizes.xs) {
                Image(systemName: detail.symbol)
                if width >= 420 { Text(verbatim: detail.title).fixedSize() }
            }
            .font(look.font(.caption, size: 12))
            .foregroundStyle(look.colors.textSecondary)
        }
        .menuStyle(.button)
        .buttonStyle(ChatToolButtonStyle())
        .menuIndicator(.hidden)
        .fixedSize()
        .help(String(localized: "How much of the work is shown (Shift Command D for the next)"))
        .accessibilityLabel(String(localized: "Detail"))
        .accessibilityValue(detail.title)
        .background {
            Button(String(localized: "Next Detail Level")) {
                let all = ChatDetail.allCases
                detail = all[((all.firstIndex(of: detail) ?? 0) + 1) % all.count]
            }
            .keyboardShortcut("d", modifiers: [.command, .shift])
            .opacity(0)
            .accessibilityHidden(true)
        }
    }

    private var moreMenu: some View {
        Menu {
            Button(String(localized: "New Private Chat")) { session.desk.newChat(isPrivate: true) }
            if !session.handOverModels.isEmpty, !session.entries.isEmpty {
                Button(String(localized: "Hand to Another Model…")) { isHandingOver = true }.disabled(session.isBusy)
            }
            Divider()
            Button(String(localized: "Export as Text…")) {
                if let stored { ChatEditsOfDesk.export(stored, of: session.desk) }
            }
            .disabled(stored == nil)
            Button(String(localized: "Rename…")) { renaming = stored }.disabled(stored == nil)
            Button(String(localized: "Delete…"), role: .destructive) { deleting = stored }.disabled(stored == nil)
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(look.colors.textSecondary)
        }
        .menuStyle(.button)
        .buttonStyle(ChatToolButtonStyle())
        .menuIndicator(.hidden)
        .fixedSize()
        .help(String(localized: "New private chat (Shift Command N), export, rename or delete"))
        .accessibilityLabel(String(localized: "Chat actions"))
        .background {
            Button(String(localized: "New Private Chat")) { session.desk.newChat(isPrivate: true) }
                .keyboardShortcut("n", modifiers: [.command, .shift])
                .opacity(0)
                .accessibilityHidden(true)
        }
    }
}
