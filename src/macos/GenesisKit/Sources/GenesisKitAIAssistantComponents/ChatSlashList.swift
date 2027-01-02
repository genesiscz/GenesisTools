// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatSlashList.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatSlashList.swift
//
//  The list that "/" opens above the field, and the sheet where the saved questions are renamed and deleted. The list
//  is part of the composer: a popover would take the keys from the field.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatSlashList: View {
    @Environment(\.assistantLook) private var look
    public let items: [ChatSlashItem]
    public let selected: Int
    public let take: (ChatSlashItem) -> Void

    public static let rowHeight: CGFloat = 30
    /// A skill has its description, or why it cannot be taken, on a second line.
    public static let skillHeight: CGFloat = 44
    public static let headerHeight: CGFloat = 24
    /// Past this the list scrolls.
    public static let mostHeight: CGFloat = 8 * rowHeight

    private var height: CGFloat {
        var height: CGFloat = 0
        for item in items {
            if case .skill = item { height += Self.skillHeight } else { height += Self.rowHeight }
        }
        if items.contains(where: Self.isSkill) { height += Self.headerHeight }
        return min(height, Self.mostHeight)
    }

    private nonisolated static func isSkill(_ item: ChatSlashItem) -> Bool {
        if case .skill = item { true } else { false }
    }

    public init(items: [ChatSlashItem], selected: Int, take: @escaping (ChatSlashItem) -> Void) {
        self.items = items
        self.selected = selected
        self.take = take
    }

    public var body: some View {
        ScrollViewReader { scroll in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                        if Self.isSkill(item), index == 0 || !Self.isSkill(items[index - 1]) { header }
                        row(item, isSelected: index == selected).id(item.id)
                    }
                }
            }
            .frame(height: height)
            .onChange(of: selected) { _, place in
                if items.indices.contains(place) { scroll.scrollTo(items[place].id) }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }

    private var label: String {
        if case .mention = items.first { return String(localized: "Mentions") }
        return items.contains(where: Self.isSkill)
            ? String(localized: "Ready questions and skills") : String(localized: "Ready questions")
    }

    private var header: some View {
        Text("Skills")
            .font(look.font(.caption, size: 11))
            .foregroundColor(look.colors.textTertiary)
            .padding(.horizontal, look.sizes.sm)
            .frame(maxWidth: .infinity, alignment: .leading)
            .frame(height: Self.headerHeight)
            .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder
    private func row(_ item: ChatSlashItem, isSelected: Bool) -> some View {
        if case .skill(let skill) = item {
            skillRow(skill, isSelected: isSelected) { take(item) }
        } else {
            questionRow(item, isSelected: isSelected)
        }
    }

    /// One that cannot be taken is grey and says why.
    private func skillRow(_ row: ChatSkillRow, isSelected: Bool, take: @escaping () -> Void) -> some View {
        let words = row.problem ?? row.skill.words
        return Button(action: take) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: row.skill.name)
                    .font(look.font(.body, size: 13))
                    .foregroundColor(row.problem == nil ? look.colors.textPrimary : look.colors.textSecondary)
                HStack(spacing: look.sizes.xs) {
                    if row.problem != nil {
                        Image(systemName: "exclamationmark.circle").foregroundColor(look.colors.warning).accessibilityHidden(true)
                    }
                    Text(verbatim: words)
                        .foregroundColor(row.problem == nil ? look.colors.textSecondary : look.colors.textPrimary)
                }
                .font(look.font(.caption, size: 11, weight: .regular))
            }
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, look.sizes.sm)
            .frame(height: Self.skillHeight)
            .background(isSelected ? look.colors.accentSubtle : Color.clear,
                        in: RoundedRectangle(cornerRadius: look.corners.sm))
            .contentShape(Rectangle())
        }
        // A plain button dims what is switched off, and then the reason cannot be read.
        .buttonStyle(AsDrawn())
        .help(words)
        .accessibilityLabel(String(localized: "Skill \(row.skill.name)"))
        .accessibilityValue(words)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .disabled(row.problem != nil)
    }

    private struct AsDrawn: ButtonStyle {
        func makeBody(configuration: Configuration) -> some View { configuration.label }
    }

    private func questionRow(_ item: ChatSlashItem, isSelected: Bool) -> some View {
        Button { take(item) } label: {
            HStack(spacing: look.sizes.sm) {
                switch item {
                case .ask(let shortcut):
                    Text(verbatim: "/" + shortcut.name)
                        .font(look.font(.mono, size: 12, weight: .medium))
                        .foregroundColor(look.colors.accent)
                        .lineLimit(1)
                        .frame(width: 100, alignment: .leading)
                    Text(verbatim: shortcut.question)
                        .font(look.font(.body, size: 13))
                        .foregroundColor(look.colors.textSecondary)
                        .lineLimit(1)
                case .edit:
                    Image(systemName: "pencil")
                        .font(.system(size: 11))
                        .foregroundColor(look.colors.textSecondary)
                        .frame(width: 100, alignment: .leading)
                        .accessibilityHidden(true)
                    Text("Edit Questions…")
                        .font(look.font(.body, size: 13))
                        .foregroundColor(look.colors.textPrimary)
                case .mention(let mention):
                    Image(systemName: mention.symbol)
                        .font(.system(size: 11))
                        .foregroundColor(look.colors.accent)
                        .frame(width: 18)
                        .accessibilityHidden(true)
                    Text(verbatim: mention.title)
                        .font(look.font(.body, size: 13))
                        .foregroundColor(look.colors.textPrimary)
                        .lineLimit(1)
                    Text(verbatim: mention.detail)
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(look.colors.textTertiary)
                        .lineLimit(1)
                case .skill:
                    EmptyView()
                }
                Spacer(minLength: 0)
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
}

public struct ChatShortcutsSheet: View {
    @Environment(\.assistantLook) private var look
    @State private var list: [ChatShortcut]
    private let before: [ChatShortcut]
    public let done: ([ChatShortcut]) -> Void

    public init(shortcuts: [ChatShortcut], done: @escaping ([ChatShortcut]) -> Void) {
        _list = State(initialValue: shortcuts)
        before = shortcuts
        self.done = done
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.md) {
            Text("Shortcuts")
                .font(look.font(.headline, size: 14))
                .foregroundColor(look.colors.textPrimary)
                .accessibilityAddTraits(.isHeader)
            if list.isEmpty {
                Text("Right-click a question of yours and choose Save as Shortcut. Then type / and its name.")
                    .font(look.font(.body, size: 13))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ScrollView {
                    VStack(spacing: look.sizes.sm) {
                        ForEach(Array(list.enumerated()), id: \.offset) { index, shortcut in row(index, shortcut) }
                    }
                }
                .frame(maxHeight: 280)
                .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button(String(localized: "Done"), action: finish).keyboardShortcut(.defaultAction)
            }
        }
        .padding(look.sizes.lg)
        .frame(width: 380)
        .closesOnEscape(finish)
        .background(look.colors.background)
        .preferredColorScheme(look.scheme)
    }

    private func finish() { done(ChatShortcuts.tidied(list, before: before)) }

    private func row(_ index: Int, _ shortcut: ChatShortcut) -> some View {
        HStack(spacing: look.sizes.sm) {
            Text(verbatim: "/")
                .font(look.font(.mono, size: 12))
                .foregroundColor(look.colors.accent)
            TextField(String(localized: "Name"), text: Binding(
                get: { list.indices.contains(index) ? list[index].name : "" },
                set: { if list.indices.contains(index) { list[index].name = $0 } }))
                .accessibilityLabel(String(localized: "Name"))
                .appField()
                .frame(width: 110)
            Text(verbatim: shortcut.question)
                .font(look.font(.caption, size: 12, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
            ChatIcon("trash", String(localized: "Delete /\(shortcut.name)")) {
                if list.indices.contains(index) { list.remove(at: index) }
            }
        }
    }
}

/// Asks for the name of a question that is saved.
public struct ChatShortcutNaming: ViewModifier {
    @Binding var question: String?
    public let save: (String, String) -> Void
    @State private var name = ""

    public init(question: Binding<String?>, save: @escaping (String, String) -> Void) {
        _question = question
        self.save = save
    }

    public func body(content: Content) -> some View {
        content
            .onChange(of: question) { name = "" }
            .alert(String(localized: "Save as Shortcut"),
                   isPresented: Binding(get: { question != nil }, set: { if !$0 { question = nil } }),
                   presenting: question) { asked in
                TextField(String(localized: "Name"), text: $name)
                Button(String(localized: "Save")) { save(name, asked) }
                Button(String(localized: "Cancel"), role: .cancel) {}
            } message: { asked in
                Text("Type / and this name to ask it again: “\(asked)”")
            }
    }
}
