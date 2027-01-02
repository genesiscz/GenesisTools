// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatModelPicker.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatModelPicker.swift
//
//  Every provider and every model, with what each one can do now.
//

import GenesisKitAIBorder
import SwiftUI

/// Whether a provider can answer now, as the picker says it.
nonisolated public enum ProviderState: Equatable {
    case ready, needsKey, notRunning, unavailable

    /// A provider is ready when one of its models is. The reason is that of the first one that is not.
    public static func of(_ choices: [ChatChoice]) -> (state: ProviderState, reason: String?) {
        if choices.contains(where: { $0.destination.problem == nil }) { return (.ready, nil) }
        guard let first = choices.first, let reason = first.destination.problem else { return (.unavailable, nil) }
        // The engine says why in words only, so the words are read.
        if reason.contains("API key") { return (.needsKey, reason) }
        if case .program = first.destination.place, reason.contains("not answer") { return (.notRunning, reason) }
        return (.unavailable, reason)
    }

    public var word: String {
        switch self {
        case .ready: String(localized: "Ready")
        case .needsKey: String(localized: "Needs a key")
        case .notRunning: String(localized: "Not running")
        case .unavailable: String(localized: "Not available")
        }
    }
}

/// The models of one provider.
nonisolated public struct ProviderGroup: Identifiable, Equatable {
    public var id: String
    public var name: String
    public var choices: [ChatChoice]

    /// In the order the providers came in. Every word of the search stands in the name of the provider or the model.
    public static func of(_ choices: [ChatChoice], matching search: String = "") -> [ProviderGroup] {
        let words = search.split(separator: " ")
        var groups: [ProviderGroup] = []
        for choice in choices {
            let text = "\(choice.provider) \(choice.model ?? "")"
            guard words.allSatisfy({ text.localizedStandardContains($0) }) else { continue }
            if let index = groups.firstIndex(where: { $0.id == choice.id.provider }) {
                groups[index].choices.append(choice)
            } else {
                groups.append(ProviderGroup(id: choice.id.provider, name: choice.provider, choices: [choice]))
            }
        }
        return groups
    }
}

nonisolated public enum ChatModelWords {
    /// A provider that has no symbol of its own gets the one of the place where it runs.
    public static func symbol(provider: String, place: ChatDestination.Place) -> String {
        switch provider {
        case "apple": "apple.logo"
        case "line": "text.quote"
        default:
            switch place {
            case .thisMac: "desktopcomputer"
            case .program: "server.rack"
            case .internet: "cloud"
            }
        }
    }

    /// What a line of the picker says about where the text goes. Only the model of this Mac keeps it here.
    public static func reach(_ place: ChatDestination.Place) -> String {
        switch place {
        case .thisMac: String(localized: "stays on this Mac")
        case .program: String(localized: "goes to a program")
        case .internet: String(localized: "leaves this Mac")
        }
    }

    /// The model without the company, for a narrow place: "Claude Opus 5.6" of "Claude (Anthropic)" is "Opus 5.6".
    /// A word is only dropped when the provider names it and a name is left, so a version number is never cut.
    public static func short(_ model: String, provider: String) -> String {
        let words = model.split(separator: " ")
        guard words.count > 1, words[1].first?.isLetter == true else { return model }
        let company = provider.split { !$0.isLetter }.map { $0.lowercased() }
        guard company.contains(words[0].lowercased()) else { return model }
        return words.dropFirst().joined(separator: " ")
    }

    /// The small line under a model: how much it reads, that it thinks, and where the text goes. The words that say it
    /// leaves this Mac are apart, because they stand in the accent, and they bring their own separator.
    static func tags(contextTokens: Int?, thinks: Bool, place: ChatDestination.Place) -> (plain: String, leaves: String?) {
        let leaves = if case .internet = place { true } else { false }
        let size = window(contextTokens).map { String(localized: "\($0) tokens") }
        let thinking = thinks ? String(localized: "thinks before it answers") : nil
        let plain = [size, thinking, leaves ? nil : reach(place)].compactMap { $0 }.joined(separator: " · ")
        return (plain, leaves ? (plain.isEmpty ? "" : " · ") + reach(place) : nil)
    }

    /// Such as "1M" or "128K".
    public static func window(_ tokens: Int?) -> String? {
        guard let tokens, tokens >= 1_000 else { return nil }
        if tokens >= 1_000_000 {
            return (Double(tokens) / 1_000_000).formatted(.number.precision(.fractionLength(0...1))) + "M"
        }
        return "\(tokens / 1_000)K"
    }
}

public struct ChatModelPicker: View {
    @Environment(\.assistantLook) private var look
    public let choices: [ChatChoice]
    public let chosen: ChatChoice.ID?
    public let choose: (ChatChoice.ID) -> Void
    public let setUp: () -> Void
    /// False: nothing was given to `setUp`, so the list has no button for it.
    public let hasSetUp: Bool

    @State private var search = ""
    /// The row that Return takes. The arrows move it.
    @State private var marked: ChatChoice.ID?
    @State private var listHeight: CGFloat = 0
    @FocusState private var searching: Bool

    public static let width: CGFloat = 380
    private static let height: CGFloat = 460
    private static let searchHeight: CGFloat = 52

    private var groups: [ProviderGroup] { ProviderGroup.of(choices, matching: search) }
    private var choosable: [ChatChoice.ID] {
        groups.flatMap(\.choices).filter { $0.destination.problem == nil }.map(\.id)
    }

    public init(choices: [ChatChoice], chosen: ChatChoice.ID?, choose: @escaping (ChatChoice.ID) -> Void,
                setUp: (() -> Void)?) {
        self.choices = choices
        self.chosen = chosen
        self.choose = choose
        self.setUp = setUp ?? {}
        hasSetUp = setUp != nil
    }

    public var body: some View {
        VStack(spacing: 0) {
            searchField
            Divider().overlay(look.colors.glassBorder)
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: look.sizes.sm) {
                        ForEach(groups) { group in section(group) }
                        if groups.isEmpty {
                            Text("No model matches.")
                                .font(look.font(.body, size: 13))
                                .foregroundColor(look.colors.textSecondary)
                                .padding(look.sizes.sm)
                        }
                    }
                    .padding(look.sizes.sm)
                    .onGeometryChange(for: CGFloat.self, of: \.size.height) { listHeight = $0 }
                }
                .frame(height: min(max(listHeight, 40), Self.height - Self.searchHeight))
                .onChange(of: marked) { _, id in if let id { proxy.scrollTo(id) } }
            }
        }
        .frame(width: Self.width)
        .background(look.colors.surface)
        .onAppear {
            marked = chosen
            searching = true
        }
        .onChange(of: search) { marked = search.isEmpty ? chosen : choosable.first }
    }

    private var searchField: some View {
        HStack(spacing: look.sizes.sm) {
            Image(systemName: "magnifyingglass")
                .foregroundColor(look.colors.textTertiary)
                .accessibilityHidden(true)
            TextField(String(localized: "Search models"), text: $search)
                .textFieldStyle(.plain)
                .font(look.font(.body, size: 13))
                .focused($searching)
                .onSubmit { if let marked, choosable.contains(marked) { choose(marked) } }
                .onKeyPress(.downArrow) { move(1) }
                .onKeyPress(.upArrow) { move(-1) }
                .accessibilityLabel(String(localized: "Search models"))
            ClearButton(text: $search)
        }
        .padding(.horizontal, look.sizes.md)
        .frame(height: Self.searchHeight - 1)
    }

    private func move(_ step: Int) -> KeyPress.Result {
        let ids = choosable
        guard !ids.isEmpty else { return .handled }
        let at = marked.flatMap(ids.firstIndex(of:))
        let next = at.map { min(max($0 + step, 0), ids.count - 1) } ?? (step > 0 ? 0 : ids.count - 1)
        marked = ids[next]
        return .handled
    }

    private func section(_ group: ProviderGroup) -> some View {
        let now = ProviderState.of(group.choices)
        return VStack(alignment: .leading, spacing: look.sizes.xxs) {
            HStack(spacing: look.sizes.sm) {
                Image(systemName: ChatModelWords.symbol(provider: group.id, place: group.choices[0].destination.place))
                    .frame(width: 16)
                    .accessibilityHidden(true)
                Text(verbatim: group.name)
                    .font(look.font(.caption, size: 12, weight: .semibold))
                    .lineLimit(1)
                Spacer(minLength: look.sizes.sm)
                Text(verbatim: now.state.word)
                    .font(look.font(.caption, size: 11))
                    .foregroundColor(now.state == .ready ? look.colors.textTertiary : look.colors.warning)
                    .help(now.reason ?? "")
            }
            .foregroundColor(look.colors.textSecondary)
            .padding(.horizontal, look.sizes.sm)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            if let reason = now.reason {
                Text(verbatim: reason)
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, look.sizes.sm)
                    .padding(.leading, 24)
                if hasSetUp {
                    Button(String(localized: "Set Up…"), action: setUp)
                        .controlSize(.small)
                        .padding(.horizontal, look.sizes.sm)
                        .padding(.leading, 24)
                        .padding(.vertical, look.sizes.xxs)
                        .accessibilityLabel(String(localized: "Set up \(group.name)"))
                }
            } else {
                ForEach(group.choices) { row($0) }
            }
        }
    }

    private func row(_ choice: ChatChoice) -> some View {
        let name = choice.model ?? choice.provider
        let tags = ChatModelWords.tags(contextTokens: choice.contextTokens, thinks: !choice.efforts.isEmpty,
                                       place: choice.destination.place)
        return Button { choose(choice.id) } label: {
            HStack(spacing: look.sizes.sm) {
                Image(systemName: "checkmark")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundColor(look.colors.accent)
                    .frame(width: 16)
                    .opacity(choice.id == chosen ? 1 : 0)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: name)
                        .font(look.font(.body, size: 13))
                        .foregroundColor(look.colors.textPrimary)
                        .lineLimit(1)
                    // One text, so that a long line wraps as a sentence does.
                    Text("\(Text(verbatim: tags.plain).foregroundStyle(look.colors.textTertiary))\(Text(verbatim: tags.leaves ?? "").foregroundStyle(look.colors.accent))")
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, look.sizes.sm)
            .padding(.vertical, 2)
            .frame(minHeight: 40)
            .background(marked == choice.id ? look.colors.accentSubtle : Color.clear,
                        in: RoundedRectangle(cornerRadius: look.corners.sm))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(choice.destination.problem != nil)
        .id(choice.id)
        .onHover { if $0, choice.destination.problem == nil { marked = choice.id } }
        .accessibilityLabel([name, tags.plain, tags.leaves == nil ? "" : ChatModelWords.reach(choice.destination.place)]
            .filter { !$0.isEmpty }.joined(separator: ", "))
        .accessibilityAddTraits(choice.id == chosen ? .isSelected : [])
    }
}
