// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatPalette.swift at 2027-01-02T03:57:04+01:00 at commit hash 2eeb1d458093db3b4aad15eebb51e6770034df35
//
//  ChatPalette.swift
//
//  Command-K: one list of actions, a time to go to, chats, saved answers, projects and calls. Return runs the lit row.
//

import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Combine
import Foundation
import SwiftUI

nonisolated struct ChatPaletteRow: Identifiable, Equatable {
    enum Target: Equatable {
        case newChat, newPrivateChat, commands, notes
        case time(Date)
        case chat(ChatSummary)
        case saved(String)
        case project(String)
        case call(UUID)
    }

    var target: Target
    var symbol: String
    var title: String
    var detail = ""

    var id: String {
        switch target {
        case .newChat: "new"
        case .newPrivateChat: "private"
        case .commands: "commands"
        case .notes: "notes"
        case .time: "time"
        case .chat(let chat): "chat " + chat.id.uuid.uuidString
        case .saved: "saved " + title + detail
        case .project(let name): "project " + name
        case .call(let id): "call " + id.uuidString
        }
    }
}

nonisolated enum ChatPalette {
    /// Of each kind, so that the list stays short while nothing is typed.
    static let perKind = 6

    struct Contents: Equatable {
        var chats: [ChatSummary] = []
        var saved: [String] = []
        var projects: [String] = []
        var calls: [ChatCall] = []
    }

    /// Every typed word has to stand in the row. A time that the words name is the first row.
    static func rows(for query: String, in contents: Contents, now: Date = Date(), calendar: Calendar = .current,
                     readTime: ChatTimeReading) -> [ChatPaletteRow] {
        let words = folded(query).split(separator: " ")
        func fits(_ row: ChatPaletteRow) -> Bool {
            let text = folded(row.title + " " + row.detail)
            return words.allSatisfy { text.contains($0) }
        }
        var rows: [ChatPaletteRow] = []
        if let time = readTime(query, now, calendar) {
            rows.append(ChatPaletteRow(target: .time(time.start), symbol: "clock.arrow.circlepath",
                                       title: String(localized: "Go to \(time.label)")))
        }
        let actions = [
            ChatPaletteRow(target: .newChat, symbol: "square.and.pencil", title: String(localized: "New Chat")),
            ChatPaletteRow(target: .newPrivateChat, symbol: "lock", title: String(localized: "New Private Chat")),
            ChatPaletteRow(target: .commands, symbol: "bolt", title: String(localized: "What the Chat May Do")),
            ChatPaletteRow(target: .notes, symbol: "brain", title: String(localized: "What the Chat Remembers")),
        ]
        let kinds: [[ChatPaletteRow]] = [
            actions,
            contents.chats.map {
                ChatPaletteRow(target: .chat($0), symbol: "bubble.left", title: $0.title,
                               detail: String(localized: "Chat \u{00B7} \(ChatWords.when($0.updated, now: now))"))
            },
            contents.saved.map {
                ChatPaletteRow(target: .saved($0), symbol: "bookmark", title: $0, detail: String(localized: "Saved"))
            },
            contents.projects.map {
                ChatPaletteRow(target: .project($0), symbol: "folder", title: $0, detail: String(localized: "Project"))
            },
            contents.calls.map {
                ChatPaletteRow(target: .call($0.id), symbol: "phone",
                               title: $0.title.isEmpty ? String(localized: "Call") : $0.title,
                               detail: String(localized: "Call \u{00B7} \(ChatWords.when($0.start, now: now))"))
            },
        ]
        return rows + kinds.flatMap { $0.filter(fits).prefix(perKind) }
    }

    private static func folded(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }
}

@MainActor final class ChatPaletteModel: ObservableObject {
    @Published var query = "" {
        didSet { if query != oldValue { selected = 0 } }
    }
    @Published private(set) var selected = 0
    @Published private(set) var contents = ChatPalette.Contents()
    private let desk: AssistantDesk

    init(_ desk: AssistantDesk) {
        self.desk = desk
    }

    var rows: [ChatPaletteRow] { ChatPalette.rows(for: query, in: contents, readTime: desk.setup.places.readTime) }

    func load() async {
        async let projects = desk.setup.places.projects()
        async let calls = desk.setup.places.calls()
        contents = await ChatPalette.Contents(chats: desk.allChats(), saved: desk.savedTitles(),
                                              projects: projects, calls: calls)
    }

    func move(_ step: Int) {
        let count = rows.count
        if count > 0 { selected = (selected + step + count) % count }
    }

    /// Returns when it is done. False: there was no row.
    @discardableResult
    func run(_ row: ChatPaletteRow? = nil) async -> Bool {
        let rows = rows
        guard let row = row ?? (rows.indices.contains(selected) ? rows[selected] : nil) else { return false }
        switch row.target {
        case .newChat: desk.newChat()
        case .newPrivateChat: desk.newChat(isPrivate: true)
        case .commands: desk.open.showCommands()
        case .notes: desk.setup.places.openNotes()
        case .time(let time): desk.setup.places.openTime(time)
        case .chat(let chat): await desk.open(chat)
        case .saved(let title): desk.setup.places.openSaved(title)
        case .project(let name):
            desk.open.narrow(to: ChatNarrow(group: name), label: name)
            desk.focus()
        case .call(let id): desk.setup.places.openCall(id)
        }
        return true
    }
}

struct ChatPaletteView: View {
    @Environment(\.assistantLook) private var look
    @StateObject private var model: ChatPaletteModel
    let close: () -> Void
    @FocusState private var isTyping: Bool

    static let rowHeight: CGFloat = 30

    init(model: @autoclosure @escaping () -> ChatPaletteModel, close: @escaping () -> Void) {
        _model = StateObject(wrappedValue: model())
        self.close = close
    }

    var body: some View {
        VStack(spacing: 0) {
            TextField(String(localized: "Action, time, chat, project or call"), text: $model.query)
                .accessibilityLabel(String(localized: "Action, time, chat, project or call"))
                .textFieldStyle(.plain)
                .font(look.font(.body, size: 15))
                .foregroundColor(look.colors.textPrimary)
                .padding(look.sizes.md)
                .focused($isTyping)
                .onSubmit { run(nil) }
                .onKeyPress(.upArrow) { model.move(-1); return .handled }
                .onKeyPress(.downArrow) { model.move(1); return .handled }
                .onKeyPress(.escape) { close(); return .handled }
                .accessibilityIdentifier("chat.palette")
            Divider().overlay(look.colors.glassBorder)
            list
        }
        .frame(width: 440, height: 360)
        .background(look.colors.background)
        .preferredColorScheme(look.scheme)
        .task {
            isTyping = true
            await model.load()
        }
    }

    private var list: some View {
        let rows = model.rows
        return ScrollViewReader { scroll in
            ScrollView {
                LazyVStack(spacing: 0) {
                    if rows.isEmpty {
                        Text("Nothing fits")
                            .font(look.font(.body, size: 13))
                            .foregroundColor(look.colors.textSecondary)
                            .frame(maxWidth: .infinity)
                            .padding(look.sizes.lg)
                    }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        line(row, isSelected: index == model.selected).id(row.id)
                    }
                }
                .padding(look.sizes.sm)
            }
            .onChange(of: model.selected) { _, place in
                if rows.indices.contains(place) { scroll.scrollTo(rows[place].id) }
            }
        }
    }

    private func line(_ row: ChatPaletteRow, isSelected: Bool) -> some View {
        Button { run(row) } label: {
            HStack(spacing: look.sizes.sm) {
                Image(systemName: row.symbol)
                    .font(.system(size: 12))
                    .foregroundColor(look.colors.accent)
                    .frame(width: 18)
                    .accessibilityHidden(true)
                Text(verbatim: row.title)
                    .font(look.font(.body, size: 13))
                    .foregroundColor(look.colors.textPrimary)
                    .lineLimit(1)
                Spacer(minLength: look.sizes.sm)
                Text(verbatim: row.detail)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textTertiary)
                    .lineLimit(1)
            }
            .padding(.horizontal, look.sizes.sm)
            .frame(height: Self.rowHeight)
            .background(isSelected ? look.colors.accentSubtle : Color.clear,
                        in: RoundedRectangle(cornerRadius: look.corners.sm))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func run(_ row: ChatPaletteRow?) {
        Task {
            if await model.run(row) { close() }
        }
    }
}
