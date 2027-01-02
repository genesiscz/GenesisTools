// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatMentions.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatMentions.swift
//
//  What the "@" at the end of the field asks for. A part of the file of the app.
//

import Foundation
import GenesisKitAIBorder

nonisolated extension NamedThing {
    /// What a thing holds the question to, when that is what it does.
    public var filter: ChatNarrow? { if case .narrow(let filter)? = chip?.attachment { filter } else { nil } }

    /// What the chip above the field says.
    public var label: String { chip?.label ?? "" }
}

nonisolated public enum ChatMentions {
    private static let longest = 40
    private static let perKind = 5

    /// What was typed after the "@" at the end of the field. An "@" inside a word, as in an address, is none.
    public static func typed(in draft: String) -> String? {
        guard !draft.hasPrefix("/"), let at = draft.lastIndex(of: "@"),
              at == draft.startIndex || draft[draft.index(before: at)].isWhitespace else { return nil }
        let typed = String(draft[draft.index(after: at)...])
        guard typed.count <= longest, !typed.contains(where: \.isNewline),
              typed.first?.isWhitespace != true else { return nil }
        return typed
    }

    /// The field without the "@" and what was typed after it.
    public static func removing(from draft: String) -> String {
        guard typed(in: draft) != nil, let at = draft.lastIndex(of: "@") else { return draft }
        return String(draft[..<at])
    }

    /// The names that start with the typed words come first, then those that hold them.
    /// The things without a filter were found by their own search, so they only keep their order and come last.
    public static func matching(_ typed: String, among mentions: [NamedThing]) -> [NamedThing] {
        let outside = mentions.filter { $0.filter == nil }
        let mentions = mentions.filter { $0.filter != nil }
        let wanted = folded(typed).trimmingCharacters(in: .whitespaces)
        var taken: [String: Int] = [:]
        let starting = mentions.filter { folded($0.title).hasPrefix(wanted) }
        let holding = wanted.isEmpty ? [] : mentions.filter {
            !folded($0.title).hasPrefix(wanted) && folded($0.title + " " + $0.detail).contains(wanted)
        }
        return (starting + holding).filter { mention in
            // Things of one kind can differ in their detail, so the kind is the symbol.
            taken[mention.symbol, default: 0] += 1
            return taken[mention.symbol, default: 0] <= perKind
        } + outside
    }

    private static func folded(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }
}
