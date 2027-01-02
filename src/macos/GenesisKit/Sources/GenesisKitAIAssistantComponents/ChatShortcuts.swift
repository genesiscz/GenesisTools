// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatShortcuts.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatShortcuts.swift
//
//  The questions behind "/" in the field: ready ones and the ones that a person saved. After them the skills.
//

import Foundation
import GenesisKitAIBorder

nonisolated public struct ChatShortcut: Codable, Identifiable, Equatable, Sendable {
    public var name: String
    public var question: String

    public init(name: String, question: String) {
        self.name = name
        self.question = question
    }
    public var id: String { name }
}

nonisolated public enum ChatShortcuts {

    public static func read(_ data: Data?) -> [ChatShortcut] {
        data.flatMap { try? JSONDecoder().decode([ChatShortcut].self, from: $0) } ?? []
    }

    public static func data(_ shortcuts: [ChatShortcut]) -> Data { (try? JSONEncoder().encode(shortcuts)) ?? Data() }

    /// A name is one word after "/", so spaces become dashes.
    public static func name(_ typed: String) -> String {
        typed.lowercased().split { $0.isWhitespace || $0 == "/" }.joined(separator: "-")
    }

    /// A name that is taken is replaced by the new question.
    public static func saving(_ typed: String, question: String, into saved: [ChatShortcut]) -> [ChatShortcut] {
        let name = name(typed)
        let question = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, !question.isEmpty else { return saved }
        let shortcut = ChatShortcut(name: name, question: question)
        guard let place = saved.firstIndex(where: { $0.name == name }) else { return saved + [shortcut] }
        var list = saved
        list[place] = shortcut
        return list
    }

    /// After names were typed over: each is clean, none is empty and no two are the same.
    public static func tidied(_ edited: [ChatShortcut], before: [ChatShortcut]) -> [ChatShortcut] {
        var taken: Set<String> = []
        return edited.map { shortcut in
            var name = name(shortcut.name)
            if name.isEmpty { name = before.first { $0.question == shortcut.question }?.name ?? "shortcut" }
            while taken.contains(name) { name += "-2" }
            taken.insert(name)
            return ChatShortcut(name: name, question: shortcut.question)
        }
    }
}

/// A row of the list above the field.
nonisolated public enum ChatSlashItem: Identifiable, Equatable {
    case ask(ChatShortcut)
    case edit
    case skill(ChatSkillRow)
    case mention(NamedThing)

    public var id: String {
        switch self {
        case .ask(let shortcut): shortcut.name
        case .edit: "/"
        // A name of a shortcut holds no "/".
        case .skill(let row): "/" + row.id
        case .mention(let mention): "@" + mention.id
        }
    }
}

/// Which row is lit, and whether Escape closed the list.
nonisolated public struct ChatSlashMenu: Equatable {
    public private(set) var selected = 0
    public private(set) var isClosed = false

    public init() {}

    /// The rows for what is in the field. A "/" at its very start opens the questions, an "@" at its end the mentions.
    /// `ready`: the questions that the app offers. One of the person with the same name takes its place.
    public func items(for draft: String, saved: [ChatShortcut], ready: [ChatShortcut] = [], skills: [ChatSkillRow] = [],
                      mentions: [NamedThing] = []) -> [ChatSlashItem] {
        if !isClosed, let typed = ChatMentions.typed(in: draft) {
            return ChatMentions.matching(typed, among: mentions).map(ChatSlashItem.mention)
        }
        guard !isClosed, draft.hasPrefix("/"), !draft.contains(where: \.isNewline) else { return [] }
        let typed = Self.folded(String(draft.dropFirst())).trimmingCharacters(in: .whitespaces)
        let own = Set(saved.map(\.name))
        let all = ready.filter { !own.contains($0.name) } + saved
        let starting = all.filter { Self.folded($0.name).hasPrefix(typed) }
        let holding = all.filter { !Self.folded($0.name).hasPrefix(typed) && Self.folded($0.name).contains(typed) }
        let found = typed.isEmpty ? all : starting + holding
        let questions = found.isEmpty ? [] : found.map(ChatSlashItem.ask) + [.edit]
        return questions + Self.skills(skills, matching: typed).map(ChatSlashItem.skill)
    }

    /// Found by name first, then by description.
    private static func skills(_ rows: [ChatSkillRow], matching typed: String) -> [ChatSkillRow] {
        guard !typed.isEmpty else { return rows }
        let named = rows.filter { folded($0.skill.name).contains(typed) }
        return named + rows.filter { !folded($0.skill.name).contains(typed) && folded($0.skill.words).contains(typed) }
    }

    public mutating func typed(_ draft: String) {
        selected = 0
        if !draft.hasPrefix("/"), ChatMentions.typed(in: draft) == nil { isClosed = false }
    }

    public mutating func move(_ step: Int, among count: Int) {
        guard count > 0 else { return }
        selected = (selected + step + count) % count
    }

    public mutating func close() { isClosed = true }

    private static func folded(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }
}
