// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatFind.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatFind.swift
//
//  Command-F in the open chat. It looks in the text that is shown, so it reads the data and not the views, which the
//  list makes only when they are on screen.
//

import Combine
import GenesisKitAIBorder
import SwiftUI

nonisolated public enum ChatFind {
    /// The pieces of a block as they are drawn, in the order of the drawing. A rule has no text.
    public static func segments(of block: ChatBlock) -> [String] {
        func join(_ spans: [ChatSpan]) -> String { spans.map(\.text).joined() }
        return switch block {
        case .paragraph(let spans), .heading(let spans), .quote(let spans), .item(_, _, let spans),
             .code(_, let spans): [join(spans)]
        case .table(let table): table.header.map(join) + table.rows.flatMap { $0.map(join) }
        case .rule: []
        }
    }

    public static func segments(of answer: String, sources: Set<Int>) -> [String] {
        ChatMarkup.blocks(answer, sources: sources).flatMap(segments(of:))
    }

    /// Without diacritics and case.
    public static func ranges(of words: String, in text: String) -> [Range<String.Index>] {
        guard !words.isEmpty else { return [] }
        var found: [Range<String.Index>] = []
        var from = text.startIndex
        while from < text.endIndex,
              let range = text.range(of: words, options: [.caseInsensitive, .diacriticInsensitive],
                                     range: from..<text.endIndex), !range.isEmpty {
            found.append(range)
            from = range.upperBound
        }
        return found
    }

    public static func hits(of words: String, in messages: [ChatFindMessage]) -> [ChatFindHit] {
        messages.flatMap { message in
            message.segments.enumerated().flatMap { segment, text in
                ranges(of: words, in: text).indices.map {
                    ChatFindHit(anchor: ChatFindAnchor(key: message.key, segment: segment), occurrence: $0)
                }
            }
        }
    }

    /// What the chat shows, the answer that grows at its end.
    public static func messages(_ entries: [ChatEntry], live: ChatReply?) -> [ChatFindMessage] {
        var found = entries.map { entry in
            let isQuestion = entry.message.role == .person
            return ChatFindMessage(
                key: ChatFindKey(message: entry.id, isQuestion: isQuestion),
                segments: isQuestion ? [entry.message.text]
                    : segments(of: entry.message.text, sources: Set(entry.sources.map(\.number))))
        }
        if let live {
            found.append(ChatFindMessage(key: ChatFindKey(message: live.id, isQuestion: true), segments: [live.question]))
            found.append(ChatFindMessage(key: ChatFindKey(message: live.id, isQuestion: false),
                                         segments: segments(of: live.text, sources: Set(live.sources.map(\.number)))))
        }
        return found
    }

    /// The finds of one piece of text, the one that the person stands on stronger.
    public static func lit(_ text: AttributedString, _ mark: ChatFindMark?, segment: Int, look: AssistantLook) -> AttributedString {
        guard let mark else { return text }
        var text = text
        let plain = String(text.characters)
        let current = mark.current(in: segment)
        for (index, range) in ranges(of: mark.words, in: plain).enumerated() {
            let start = plain.distance(from: plain.startIndex, to: range.lowerBound)
            let length = plain.distance(from: range.lowerBound, to: range.upperBound)
            guard start + length <= text.characters.count else { continue }
            let lower = text.characters.index(text.startIndex, offsetBy: start)
            let part = lower..<text.characters.index(lower, offsetBy: length)
            text[part].backgroundColor = index == current ? look.colors.accent : look.colors.accent.opacity(0.28)
            if index == current { text[part].foregroundColor = look.colors.background }
        }
        return text
    }
}

/// The find line of one chat: what is typed, what was found and where the person stands.
public final class ChatFindModel: ObservableObject {
    @Published public private(set) var isOpen = false
    @Published public private(set) var words = ""
    @Published public private(set) var hits: [ChatFindHit] = []
    @Published public private(set) var current: ChatFindHit?
    /// Counts up when the line should take the keys.
    @Published public private(set) var focusRequest = 0
    private var messages: [ChatFindMessage] = []

    public init() {}

    public func open() {
        isOpen = true
        focusRequest += 1
    }

    public func close() {
        guard isOpen else { return }
        isOpen = false
        (words, hits, current, messages) = ("", [], nil, [])
    }

    public func search(_ words: String) {
        guard words != self.words else { return }
        self.words = words
        hits = ChatFind.hits(of: words, in: messages)
        current = hits.first
    }

    /// The chat changed, for example because an answer grew. The person stays on the same hit while it is there.
    public func read(_ messages: [ChatFindMessage]) {
        self.messages = messages
        let found = ChatFind.hits(of: words, in: messages)
        if found != hits { hits = found }
        if let current, found.contains(current) { return }
        if current != found.first { current = found.first }
    }

    /// How far down a find is in a piece that can be taller than the window, from 0 to 1. Nil for a short piece: all of
    /// it fits.
    public func share(of hit: ChatFindHit) -> CGFloat? {
        guard let message = messages.first(where: { $0.key == hit.anchor.key }),
              message.segments.indices.contains(hit.anchor.segment) else { return nil }
        let text = message.segments[hit.anchor.segment]
        let found = ChatFind.ranges(of: words, in: text)
        let lines = text.count(where: \.isNewline)
        guard lines >= 12 || text.count > 900, found.indices.contains(hit.occurrence) else { return nil }
        let before = text[..<found[hit.occurrence].lowerBound]
        return lines >= 12 ? CGFloat(before.count(where: \.isNewline)) / CGFloat(lines)
            : CGFloat(before.count) / CGFloat(text.count)
    }

    public func next() { step(1) }
    public func back() { step(-1) }

    private func step(_ by: Int) {
        guard !hits.isEmpty else { return }
        let at = current.flatMap(hits.firstIndex(of:)) ?? 0
        current = hits[(at + by + hits.count) % hits.count]
    }

    public var position: String {
        if words.isEmpty { return "" }
        guard let at = current.flatMap(hits.firstIndex(of:)) else { return String(localized: "Not found") }
        return String(localized: "\(at + 1) of \(hits.count)")
    }

    public func mark(of message: UUID, isQuestion: Bool) -> ChatFindMark? {
        guard isOpen, !words.isEmpty else { return nil }
        let key = ChatFindKey(message: message, isQuestion: isQuestion)
        return ChatFindMark(key: key, words: words, current: current?.anchor.key == key ? current : nil)
    }
}

/// Under the head of the chat. Return goes to the next hit, Shift-Return to the one before, Escape closes.
public struct ChatFindBar: View {
    @Environment(\.assistantLook) private var look
    @Binding var words: String
    /// Such as "2 of 5". Empty while nothing is typed.
    let position: String
    var hasHits = false
    /// Counts up when the line should take the keys.
    var focusRequest = 0
    /// One step on, or back with -1.
    let move: (Int) -> Void
    let close: () -> Void
    @FocusState private var typing: Bool

    public init(words: Binding<String>, position: String, hasHits: Bool = false, focusRequest: Int = 0,
                move: @escaping (Int) -> Void = { _ in }, close: @escaping () -> Void = {}) {
        _words = words
        self.position = position
        self.hasHits = hasHits
        self.focusRequest = focusRequest
        self.move = move
        self.close = close
    }

    public var body: some View {
        HStack(spacing: look.sizes.sm) {
            Image(systemName: "magnifyingglass")
                .foregroundColor(look.colors.textTertiary)
                .accessibilityHidden(true)
            TextField(String(localized: "Find in this chat"),
                      text: $words)
                .accessibilityLabel(String(localized: "Find in this chat"))
                .textFieldStyle(.plain)
                .font(look.font(.body, size: 13))
                .focused($typing)
                .onKeyPress(.return, phases: .down) { press in
                    move(press.modifiers.contains(.shift) ? -1 : 1)
                    return .handled
                }
                .onExitCommand(perform: close)
                .accessibilityLabel(String(localized: "Find in this chat"))
            Text(verbatim: position)
                .font(look.font(.caption, size: 11, weight: .regular))
                .monospacedDigit()
                .foregroundColor(look.colors.textSecondary)
                .fixedSize()
            ChatIcon("chevron.up", String(localized: "Find the one before (Shift Return)")) { move(-1) }
                .disabled(!hasHits)
            ChatIcon("chevron.down", String(localized: "Find the next one (Return)")) { move(1) }
                .disabled(!hasHits)
            ChatIcon("xmark", String(localized: "Close the find line (Esc)")) { close() }
        }
        .padding(.horizontal, look.sizes.md)
        .frame(height: 36)
        .background(look.colors.surface)
        // In the window in front, a field that has just come takes the keys only a moment later. Asked too early, they
        // went to the first field of the window, which is the search of the list. On a busy Mac the answer comes late too:
        // it counts once it has stayed.
        .task(id: focusRequest) {
            var held = 0
            for _ in 0..<60 where held < 4 && !Task.isCancelled {
                if typing { held += 1 } else {
                    held = 0
                    typing = true
                }
                try? await Task.sleep(for: .milliseconds(40))
            }
        }
    }
}
