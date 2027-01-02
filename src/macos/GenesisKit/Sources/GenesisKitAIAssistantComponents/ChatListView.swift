// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatListView.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatListView.swift
//
//  The list of chats at the left of the window: newest first, by age, with a search, rename and delete.
//

import GenesisKitAIBorder
import SwiftUI

/// Chats under one heading.
nonisolated public struct ChatListGroup: Identifiable {
    public var title: String
    public var chats: [ChatSummary]
    public var id: String { title }

    /// Today, Yesterday, the six days before, then months. The chats come newest first.
    public static func of(_ chats: [ChatSummary], now: Date = Date(), calendar: Calendar = .current) -> [ChatListGroup] {
        var groups: [ChatListGroup] = []
        let today = calendar.startOfDay(for: now)
        var month = Date.FormatStyle.dateTime.month(.wide)
        month.timeZone = calendar.timeZone
        month.locale = calendar.locale ?? .current
        for chat in chats {
            let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: chat.updated), to: today).day ?? 0
            let title = switch days {
            case ...0: String(localized: "Today")
            case 1: String(localized: "Yesterday")
            case 2...7: String(localized: "Previous 7 days")
            default: chat.updated.formatted(
                calendar.isDate(chat.updated, equalTo: now, toGranularity: .year) ? month : month.year())
            }
            if groups.last?.title == title { groups[groups.count - 1].chats.append(chat) }
            else { groups.append(ChatListGroup(title: title, chats: [chat])) }
        }
        return groups
    }
}

/// The questions that a rename and a delete ask, for the list and for the head of the chat.
public struct ChatEdits: ViewModifier {
    @Binding var renaming: ChatSummary?
    @Binding var deleting: ChatSummary?
    public var rename: @MainActor (ChatSummary, String) -> Void = { _, _ in }
    public var delete: @MainActor (ChatSummary) -> Void = { _ in }
    @State private var name = ""
    @Environment(\.assistantWords) private var words

    public init(renaming: Binding<ChatSummary?>, deleting: Binding<ChatSummary?>,
                rename: @escaping @MainActor (ChatSummary, String) -> Void = { _, _ in },
                delete: @escaping @MainActor (ChatSummary) -> Void = { _ in }) {
        _renaming = renaming
        _deleting = deleting
        self.rename = rename
        self.delete = delete
    }

    public func body(content: Content) -> some View {
        content
            .onChange(of: renaming) { _, chat in name = chat?.title ?? "" }
            .alert(String(localized: "Rename Chat"), isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
                   presenting: renaming) { chat in
                TextField(String(localized: "Name"), text: $name)
                Button(String(localized: "Rename")) { rename(chat, name) }
                Button(String(localized: "Cancel"), role: .cancel) {}
            }
            .alert(String(localized: "Delete this chat?"), isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                   presenting: deleting) { chat in
                Button(String(localized: "Delete"), role: .destructive) { delete(chat) }
                Button(String(localized: "Cancel"), role: .cancel) {}
            } message: { chat in
                Text(verbatim: words.chatGoes(chat.title))
            }
    }
}

/// One more row or menu entry that an app gives to the list.
public struct ChatListEntry: Identifiable {
    public var title: String
    public var symbol = ""
    public var help = ""
    /// Not nil: the entry is a switch, and `run` turns it.
    public var isOn: Bool?
    public var isDestructive = false
    public var isDisabled = false
    public var run: @MainActor () -> Void = {}

    public init(title: String, symbol: String = "", help: String = "", isOn: Bool? = nil, isDestructive: Bool = false,
                isDisabled: Bool = false, run: @escaping @MainActor () -> Void = {}) {
        self.title = title
        self.symbol = symbol
        self.help = help
        self.isOn = isOn
        self.isDestructive = isDestructive
        self.isDisabled = isDisabled
        self.run = run
    }
    public var id: String { title }
}

/// The chats, newest first, by age, with a search. A press goes to the one who holds the chats.
public struct ChatListView: View {
    @Environment(\.assistantLook) private var look
    public let chats: [ChatSummary]
    public let open: ChatID?
    public var busy: Set<ChatID> = []
    /// Which of rename and delete a row offers.
    public let allows: Set<ChatListAction>
    @Binding var search: String
    public let select: @MainActor (ChatID) -> Void
    public let act: @MainActor (ChatListAction, ChatSummary) -> Void
    /// Nil: the list holds every chat, and no button asks for more.
    public var more: (@MainActor () -> Void)?
    /// Nil: no row makes a new chat.
    public var newChat: (@MainActor () -> Void)?
    /// Rows that show under "New Chat" while the pointer is on it. Its menu and its accessibility actions hold them too.
    public var newChatMore: [ChatListEntry] = []
    /// They carry a lock.
    public var privateChats: Set<ChatID> = []
    /// More entries of a row's menu, between "Rename…" and "Delete…".
    public var entries: @MainActor (ChatSummary) -> [ChatListEntry] = { _ in [] }
    /// A line at the foot of the list.
    public var notice: ChatListEntry?
    /// The menu at the foot of the list.
    public var footMenu: [ChatListEntry] = []
    public var footHelp = String(localized: "More for the list")
    public var rowHelp = String(localized: "Rename or delete this chat")
    @State private var hovered: ChatID?
    @State private var overNewChat = false
    @Environment(\.assistantNow) private var fixedNow

    public init(chats: [ChatSummary], open: ChatID?, busy: Set<ChatID> = [], allows: Set<ChatListAction> = [],
                search: Binding<String>, select: @escaping @MainActor (ChatID) -> Void,
                act: @escaping @MainActor (ChatListAction, ChatSummary) -> Void = { _, _ in },
                more: (@MainActor () -> Void)? = nil, newChat: (@MainActor () -> Void)? = nil,
                newChatMore: [ChatListEntry] = [], privateChats: Set<ChatID> = [],
                entries: @escaping @MainActor (ChatSummary) -> [ChatListEntry] = { _ in [] },
                notice: ChatListEntry? = nil, footMenu: [ChatListEntry] = [],
                footHelp: String = String(localized: "More for the list"),
                rowHelp: String = String(localized: "Rename or delete this chat")) {
        self.chats = chats
        self.open = open
        self.busy = busy
        self.allows = allows
        _search = search
        self.select = select
        self.act = act
        self.more = more
        self.newChat = newChat
        self.newChatMore = newChatMore
        self.privateChats = privateChats
        self.entries = entries
        self.notice = notice
        self.footMenu = footMenu
        self.footHelp = footHelp
        self.rowHelp = rowHelp
    }

    public var body: some View {
        VStack(spacing: look.sizes.sm) {
            searchField
            if let newChat { newChatRow(newChat) }
            list
            if notice != nil || !footMenu.isEmpty { foot }
        }
        .padding(.top, look.sizes.sm)
        .background(look.colors.surface)
    }

    private var searchField: some View {
        TextField(String(localized: "Search chats"), text: $search)
            .accessibilityLabel(String(localized: "Search chats"))
            .searchField($search)
            .padding(.horizontal, look.sizes.sm)
    }

    /// The rest shows while the pointer is on these rows. The menu and the accessibility actions always reach it.
    private func newChatRow(_ newChat: @escaping @MainActor () -> Void) -> some View {
        VStack(spacing: look.sizes.xxs) {
            newRow("square.and.pencil", String(localized: "New Chat"), action: newChat)
                .contextMenu {
                    ForEach(newChatMore) { entry in Button(entry.title, action: entry.run) }
                }
                .accessibilityActions {
                    ForEach(newChatMore) { entry in Button(entry.title, action: entry.run) }
                }
            if overNewChat {
                ForEach(newChatMore) { entry in
                    newRow(entry.symbol, entry.title, action: entry.run)
                        .help(entry.help)
                }
            }
        }
        .onHover { overNewChat = $0 }
        .padding(.horizontal, look.sizes.sm)
    }

    private func newRow(_ symbol: String, _ title: String, action: @escaping @MainActor () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: look.sizes.sm) {
                Image(systemName: symbol).foregroundColor(look.colors.accent).frame(width: 16)
                Text(verbatim: title).foregroundColor(look.colors.textPrimary)
                Spacer(minLength: 0)
            }
            .font(look.font(.body, size: 13))
            .padding(.horizontal, look.sizes.sm)
        }
        .buttonStyle(ChatRowButtonStyle(isSelected: false))
        .accessibilityLabel(title)
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: look.sizes.xxs) {
                ForEach(ChatListGroup.of(chats, now: fixedNow ?? Date())) { group in
                    Text(verbatim: group.title)
                        .font(look.font(.caption, size: 11, weight: .semibold))
                        .foregroundColor(look.colors.textTertiary)
                        .padding(.horizontal, look.sizes.sm)
                        .padding(.top, look.sizes.sm)
                        .padding(.bottom, look.sizes.xxs)
                        .accessibilityAddTraits(.isHeader)
                    ForEach(group.chats) { chat in row(chat) }
                }
                if chats.isEmpty {
                    Text(verbatim: search.isEmpty
                         ? String(localized: "No chats yet") : String(localized: "No chat matches"))
                        .font(look.font(.body, size: 13))
                        .foregroundColor(look.colors.textSecondary)
                        .padding(look.sizes.sm)
                }
                if let more {
                    Button(String(localized: "Show More Chats"), action: more)
                        .buttonStyle(.link)
                        .padding(look.sizes.sm)
                }
            }
            .padding(.horizontal, look.sizes.sm)
        }
        // The arrows open the chat above or below, and the Delete key asks as the menu does.
        .focusable()
        .focusEffectDisabled()
        .onMoveCommand(perform: move)
        .onDeleteCommand {
            if allows.contains(.delete), let chat = chats.first(where: { $0.id == open }) { act(.delete, chat) }
        }
    }

    private func move(_ direction: MoveCommandDirection) {
        guard direction == .up || direction == .down, !chats.isEmpty else { return }
        let step = direction == .down ? 1 : -1
        let at = chats.firstIndex { $0.id == open } ?? (step > 0 ? -1 : chats.count)
        select(chats[min(max(at + step, 0), chats.count - 1)].id)
    }

    private func row(_ chat: ChatSummary) -> some View {
        let selected = chat.id == open
        // Also without a right click, for the keyboard and for VoiceOver.
        let shown = selected || chat.id == hovered
        return Button { select(chat.id) } label: {
            VStack(alignment: .leading, spacing: look.sizes.xxs) {
                Text(verbatim: chat.title)
                    .font(look.font(.body, size: 13))
                    .foregroundColor(look.colors.textPrimary)
                    .multilineTextAlignment(.leading)
                    .lineLimit(2)
                HStack(spacing: look.sizes.xs) {
                    if privateChats.contains(chat.id) {
                        Image(systemName: "lock.fill")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundColor(look.colors.accent)
                            .accessibilityLabel(String(localized: "Private, not saved"))
                    }
                    Text(verbatim: ChatWords.inList(chat.updated, now: fixedNow ?? Date()))
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(selected ? look.colors.textSecondary : look.colors.textTertiary)
                    if busy.contains(chat.id) {
                        ProgressView().controlSize(.mini).accessibilityLabel(String(localized: "Answering"))
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.leading, look.sizes.sm)
            .padding(.trailing, 30)
            .padding(.vertical, 6)
        }
        .buttonStyle(ChatRowButtonStyle(isSelected: selected))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .overlay(alignment: .topTrailing) {
            // The room stays, so that a title does not wrap anew under the pointer.
            Menu { actions(chat) } label: {
                Image(systemName: "ellipsis").foregroundStyle(look.colors.textSecondary)
            }
            .menuStyle(.button)
            .buttonStyle(ChatToolButtonStyle())
            .menuIndicator(.hidden)
            .fixedSize()
            .help(rowHelp)
            .accessibilityLabel(String(localized: "Actions for \(chat.title)"))
            .opacity(shown ? 1 : 0)
            .disabled(!shown)
            .accessibilityHidden(!shown)
        }
        .onHover { inside in
            if inside { hovered = chat.id } else if hovered == chat.id { hovered = nil }
        }
        .contextMenu { actions(chat) }
    }

    @ViewBuilder
    private func actions(_ chat: ChatSummary) -> some View {
        if allows.contains(.rename) { Button(String(localized: "Rename…")) { act(.rename, chat) } }
        ForEach(entries(chat)) { entry in item(entry) }
        if allows.contains(.delete) { Button(String(localized: "Delete…"), role: .destructive) { act(.delete, chat) } }
    }

    @ViewBuilder
    private func item(_ entry: ChatListEntry) -> some View {
        if let isOn = entry.isOn {
            Toggle(entry.title, isOn: Binding(get: { isOn }, set: { _ in entry.run() }))
                .disabled(entry.isDisabled)
        } else {
            Button(entry.title, role: entry.isDestructive ? .destructive : nil, action: entry.run)
                .disabled(entry.isDisabled)
        }
    }

    private var foot: some View {
        VStack(spacing: 0) {
            Divider().overlay(look.colors.glassBorder)
            HStack(spacing: look.sizes.sm) {
                if let notice {
                    Image(systemName: notice.symbol).accessibilityHidden(true)
                    Text(verbatim: notice.title)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                if !footMenu.isEmpty {
                    Menu {
                        ForEach(footMenu) { entry in item(entry) }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .font(.system(size: 14))
                            .foregroundStyle(look.colors.textSecondary)
                    }
                    .menuStyle(.button)
                    .buttonStyle(ChatToolButtonStyle())
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .help(footHelp)
                    .accessibilityLabel(String(localized: "List options"))
                }
            }
            .font(look.font(.caption, size: 12, weight: .regular))
            .foregroundColor(look.colors.textSecondary)
            .padding(.horizontal, look.sizes.md)
            .frame(height: 36)
        }
    }
}
