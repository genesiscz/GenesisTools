// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatSourcesView.swift at 2027-01-02T02:58:53+01:00 at commit hash 67987bd0001b972292c53a1e01119d1a3ecb638b
//
//  ChatSourcesView.swift
//
//  The sources behind an answer, as cards with their picture, or as compact rows when the app asks for them and no
//  source has one. The ones that the answer cites come first.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatSourcesView: View {
    let answer: UUID
    let sources: [ChatSource]
    private let givenFolds: ChatFolds?
    @State private var ownFolds = ChatFolds()
    private var folds: ChatFolds { givenFolds ?? ownFolds }
    /// The cards of a short answer are the answer, so they can be large.
    let isShortAnswer: Bool
    /// The answer is a card that waits for a press: the pictures stay closed, so that it is not pushed out of view.
    let startsClosed: Bool
    let screens: PluginScreens

    /// Without `folds` the view remembers by itself what was opened. A list gives its own, because it forgets its rows.
    public init(answer: UUID, sources: [ChatSource], screens: PluginScreens = PluginScreens(), folds: ChatFolds? = nil,
         isShortAnswer: Bool = false, startsClosed: Bool = false) {
        self.answer = answer
        self.sources = sources
        self.screens = screens
        givenFolds = folds
        self.isShortAnswer = isShortAnswer
        self.startsClosed = startsClosed
    }

    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words

    /// So many are shown first. More would push the answer out of view.
    nonisolated static let shownFirst = 6
    /// Three beside each other in the smallest window.
    nonisolated static let cardWidth: CGFloat = 150

    /// The first cited ones, or the first ones when none is cited. One source under a short answer gets a large card.
    nonisolated static func shown(of sources: [ChatSource], showsAll: Bool,
                                  isShortAnswer: Bool = true) -> (sources: [ChatSource], large: Bool) {
        let cited = sources.filter(\.isCited)
        let first = Array((cited.isEmpty ? sources : cited).prefix(shownFirst))
        let shown = showsAll ? first + sources.filter { one in !first.contains { $0.number == one.number } } : first
        return (shown, isShortAnswer && first.count == 1)
    }

    public var body: some View {
        let key = "\(answer)/sources"
        let (shown, large) = Self.shown(of: sources, showsAll: folds.isOpen(key),
                                        isShortAnswer: isShortAnswer)
        let picturesKey = "\(answer)/pictures"
        let closes = startsClosed
        let isOpen = !closes || folds.isOpen(picturesKey)
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if closes {
                Button { folds.set(picturesKey, !isOpen) } label: {
                    HStack(spacing: look.sizes.xs) {
                        heading
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundColor(look.colors.textTertiary)
                            .rotationEffect(.degrees(isOpen ? 90 : 0))
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(title), \(sources.count)")
                .accessibilityValue(isOpen ? String(localized: "Open") : String(localized: "Closed"))
            } else {
                heading.accessibilityAddTraits(.isHeader)
            }
            if isOpen { cards(shown, large: large) }
            if isOpen, shown.count < sources.count {
                ChatLinkButton(title: String(localized: "Show \(sources.count - shown.count) more")) {
                    folds.set(key, true)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(title)
    }

    /// A small model writes no numbers, so nobody knows which of these its answer used. An app can say that in the title.
    private var title: String {
        (sources.contains(where: \.isCited) ? nil : words.sourcesWithoutNumbers) ?? String(localized: "Sources")
    }

    private var heading: some View {
        HStack(spacing: look.sizes.xs) {
            Text(verbatim: title)
                .font(look.font(.caption, size: 12).weight(.semibold))
                .foregroundColor(look.colors.textSecondary)
            Text(verbatim: "\(sources.count)")
                .font(look.font(.digits, size: 11, weight: .regular))
                .foregroundColor(look.colors.textTertiary)
        }
    }

    @ViewBuilder private func cards(_ shown: [ChatSource], large: Bool) -> some View {
        if look.rowsWithoutPicture, shown.allSatisfy({ screens.picture(of: $0, isLarge: true) == nil }) {
            VStack(alignment: .leading, spacing: look.sizes.xs) {
                ForEach(shown) { source in
                    ChatSourceCard(source: source, screens: screens, isRow: true)
                }
            }
        } else {
            grid(shown, large: large)
        }
    }

    private func grid(_ shown: [ChatSource], large: Bool) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: large ? 300 : Self.cardWidth, maximum: large ? 360 : .infinity),
                                     spacing: 10, alignment: .top)],
                  alignment: .leading, spacing: 10) {
            ForEach(shown) { source in
                ChatSourceCard(source: source, screens: screens)
            }
        }
    }
}

private struct ChatSourceCard: View {
    let source: ChatSource
    let screens: PluginScreens
    var isRow = false

    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words
    @State private var isHovered = false
    @State private var read: (any Sendable)?

    /// A row costs no picture, so it reads at once what its menu says. A card waits for the pointer.
    private var loads: Bool { isRow || isHovered || Self.isUsedWithoutPointer }

    /// VoiceOver and the keyboard open the menu of a card that no pointer was on.
    private static var isUsedWithoutPointer: Bool {
        NSWorkspace.shared.isVoiceOverEnabled || NSApplication.shared.isFullKeyboardAccessEnabled
    }

    var body: some View {
        ZStack(alignment: isRow ? .topTrailing : .bottomTrailing) {
            // lint-rules-ignore: short list (the sources of one answer, drawn lazily)
            Button { screens.open(source) } label: {
                if isRow { row } else { card }
            }
                .buttonStyle(.plain)
                .help(source.item.title ?? words.openSource)
                .accessibilityLabel(String(localized: "Source \(source.number), \(words.sourceLabel(source))"))
            Menu { screens.menu(of: source, loaded: read) } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(look.colors.textSecondary)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .padding(.trailing, look.sizes.xs)
            .padding(.vertical, look.sizes.xs)
            .help(String(localized: "Actions for this source"))
            .accessibilityLabel(String(localized: "Actions for source \(source.number)"))
        }
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.md))
        .overlay(
            RoundedRectangle(cornerRadius: look.corners.md)
                .stroke(isHovered ? look.colors.accent.opacity(0.4) : look.colors.glassBorder, lineWidth: 1)
        )
        .onHover { isHovered = $0 }
        .task(id: loads ? source.item.ref.id : nil) {
            guard loads, let found = await screens.load(source), !Task.isCancelled else { return }
            read = found
        }
        .contextMenu { screens.menu(of: source, loaded: read) }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 0) {
            Color.clear
                .aspectRatio(16.0 / 10.0, contentMode: .fit)
                .overlay {
                    screens.picture(of: source, isLarge: true)
                }
                .clipShape(RoundedRectangle(cornerRadius: look.corners.sm))
                .overlay(alignment: .topLeading) {
                    Text(verbatim: "\(source.number)")
                        .font(look.font(.mono, size: 11, weight: .bold))
                        .foregroundColor(look.colors.accent)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.black.opacity(0.75), in: Capsule())
                        .padding(6)
                }
                .padding(look.sizes.xs)
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: words.sourceLabel(source))
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
                HStack(spacing: look.sizes.xs) {
                    Text(verbatim: source.item.title ?? source.item.place ?? "")
                        .font(look.font(.caption, size: 12))
                        .foregroundColor(look.colors.textPrimary)
                        .lineLimit(1)
                    screens.badge(of: source)
                }
                // The ellipsis lies here.
                .padding(.trailing, look.sizes.xl)
            }
            .padding(.horizontal, look.sizes.sm)
            .padding(.bottom, look.sizes.sm)
            .padding(.top, 2)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .contentShape(Rectangle())
    }

    /// Number, place, title, one line of the text and the address. Nothing is kept free for a picture.
    private var row: some View {
        HStack(alignment: .top, spacing: look.sizes.sm) {
            Text(verbatim: "\(source.number)")
                .font(look.font(.mono, size: 11, weight: .bold))
                .foregroundColor(look.colors.accent)
                .frame(minWidth: 18, minHeight: 18)
                .background(look.colors.accentSubtle, in: Capsule())
            VStack(alignment: .leading, spacing: 1) {
                Text(verbatim: words.sourceLabel(source))
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .lineLimit(1)
                HStack(spacing: look.sizes.xs) {
                    Text(verbatim: source.item.title ?? source.item.place ?? "")
                        .font(look.font(.caption, size: 12).weight(.semibold))
                        .foregroundColor(look.colors.textPrimary)
                        .lineLimit(1)
                    screens.badge(of: source)
                }
                if let line = Self.oneLine(source.item.text) {
                    Text(verbatim: line)
                        .font(look.font(.caption, size: 12, weight: .regular))
                        .foregroundColor(look.colors.textSecondary)
                        .lineLimit(1)
                }
                if let link = Self.link(source.item.address) {
                    Text(verbatim: link)
                        .font(look.font(.caption, size: 11, weight: .regular))
                        .foregroundColor(look.colors.accent)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(look.sizes.sm)
        // The ellipsis lies here.
        .padding(.trailing, look.sizes.xl)
        .contentShape(Rectangle())
    }

    private static func oneLine(_ text: String) -> String? {
        let line = text.split(whereSeparator: \.isWhitespace).prefix(40).joined(separator: " ")
        return line.isEmpty ? nil : line
    }

    /// A web page without its scheme. Another address says nothing to a person.
    private static func link(_ address: URL?) -> String? {
        guard let address, ["http", "https"].contains(address.scheme?.lowercased()), let host = address.host() else { return nil }
        return host + address.path()
    }
}
