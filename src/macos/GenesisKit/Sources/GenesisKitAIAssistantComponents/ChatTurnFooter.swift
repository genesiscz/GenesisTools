// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatTurnFooter.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatTurnFooter.swift
//
//  What stands under an answer: a calm row when something went otherwise, one quiet line about the turn and its actions.
//

import AppKit
import GenesisKitAIBorder
import SwiftUI

public enum ChatPasteboard {
    @MainActor public static func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }
}


/// "Ask Again With" under the last answer, as values.
public struct ChatAskWith {
    public let choices: [ChatChoice]
    public var chosen: ChatChoice.ID?
    public let choose: (ChatChoice.ID) -> Void
    public let setUp: () -> Void
    public var opened: (() async -> Void)?
    public var panel: (((() -> Void)?) -> Void)?

    public init(choices: [ChatChoice], chosen: ChatChoice.ID? = nil, choose: @escaping (ChatChoice.ID) -> Void,
                setUp: @escaping () -> Void, opened: (() async -> Void)? = nil,
                panel: (((() -> Void)?) -> Void)? = nil) {
        self.choices = choices
        self.chosen = chosen
        self.choose = choose
        self.setUp = setUp
        self.opened = opened
        self.panel = panel
    }
}

/// Stopped, failed or a note of the answer.
public struct ChatStateRow: View {
    @Environment(\.assistantLook) private var look
    public let symbol: String
    public let text: String
    /// Nil: the colour of the second text.
    public var tint: Color?
    /// Only a failed turn offers to try again.
    public var retry: (() -> Void)?
    /// The presses that stand before "Try Again", because they can work when it cannot.
    public var first: [ScreenAction] = []

    public init(symbol: String, text: String, tint: Color? = nil, first: [ScreenAction] = [], retry: (() -> Void)? = nil) {
        self.symbol = symbol
        self.text = text
        self.tint = tint
        self.first = first
        self.retry = retry
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
            Image(systemName: symbol)
                .font(.system(size: 12))
                .foregroundColor(tint ?? look.colors.textSecondary)
                .accessibilityHidden(true)
            Text(verbatim: text)
                .font(look.font(.caption, size: 12, weight: .regular))
                .foregroundColor(look.colors.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(first) { one in
                Button(one.title, action: one.run)
                    .controlSize(.small)
                    .fixedSize()
            }
            if let retry {
                Button(String(localized: "Try Again"), action: retry)
                    .controlSize(.small)
                    .fixedSize()
            }
        }
        .padding(.horizontal, look.sizes.md)
        .padding(.vertical, look.sizes.sm)
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.sm))
        .overlay(RoundedRectangle(cornerRadius: look.corners.sm).stroke(look.colors.glassBorder, lineWidth: 1))
        .accessibilityElement(children: .contain)
    }
}

public struct ChatTurnFooter: View {
    @Environment(\.assistantWords) private var words
    @Environment(\.assistantLook) private var look
    public let line: String?
    /// Empty: there is nothing to copy.
    public let text: String
    /// Nil when there is nothing but the answer.
    public var withSteps: (() -> String)?
    public var askAgain: (() -> Void)?
    /// What this model did not get, by name.
    public var leftOut: [String] = []
    /// Shows the list of them in the settings.
    public var openKeptHere: () -> Void = {}
    /// The name of the skill that the answer was written with.
    public var skill: String?
    /// Keeps the answer. Nil: the chat offers no such thing.
    public var save: (() -> Void)?
    public var isSaved = false
    /// Makes a routine of the question.
    public var runEvery: (() -> Void)?
    public var remember: (() -> Void)?
    public var undo: (() -> Void)?
    /// Read Aloud for this answer.
    public var reading: ChatReading?
    /// Makes a new chat that ends with this answer.
    public var branch: (() -> Void)?
    /// Offers the other models, beside "Ask Again".
    public var askWith: ChatAskWith?
    /// "Hand to Another Model…" in the menu "More", with the models that the chat does not have.
    public var handOver: ChatAskWith?
    /// The rows of the plug-ins in the menu "More".
    public var extras: [ScreenAction] = []
    @State private var isHandingOver = false

    public init(line: String? = nil, text: String, withSteps: (() -> String)? = nil, askAgain: (() -> Void)? = nil,
                leftOut: [String] = [], openKeptHere: @escaping () -> Void = {}, skill: String? = nil, save: (() -> Void)? = nil,
                isSaved: Bool = false, runEvery: (() -> Void)? = nil, remember: (() -> Void)? = nil, undo: (() -> Void)? = nil,
                reading: ChatReading? = nil, branch: (() -> Void)? = nil, askWith: ChatAskWith? = nil, handOver: ChatAskWith? = nil, extras: [ScreenAction] = []) {
        self.extras = extras
        self.handOver = handOver
        self.line = line
        self.text = text
        self.withSteps = withSteps
        self.askAgain = askAgain
        self.leftOut = leftOut
        self.openKeptHere = openKeptHere
        self.skill = skill
        self.save = save
        self.isSaved = isSaved
        self.runEvery = runEvery
        self.remember = remember
        self.undo = undo
        self.reading = reading
        self.branch = branch
        self.askWith = askWith
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if let skill {
                Text("With the skill \(skill)")
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let line {
                Text(verbatim: line)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .monospacedDigit()
                    .foregroundColor(look.colors.textTertiary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !leftOut.isEmpty { leftOutRow(words.leftOut(leftOut)) }
            ChatFlow(spacing: look.sizes.md) {
                if let undo {
                    Button(action: undo) {
                        ChatActionLabel(title: String(localized: "Undo"), symbol: "arrow.uturn.backward")
                    }
                    .buttonStyle(.plain)
                }
                if !text.isEmpty {
                    ChatCopyButton(title: String(localized: "Copy"), symbol: "doc.on.doc") { text }
                }
                if let reading { ReadAloudButton(reading: reading) }
                if let save {
                    Button(action: save) {
                        ChatActionLabel(title: isSaved ? String(localized: "Saved") : String(localized: "Save"),
                                        symbol: isSaved ? "bookmark.fill" : "bookmark")
                    }
                    .buttonStyle(.plain)
                    .disabled(isSaved)
                }
                if let askAgain {
                    Button(action: askAgain) {
                        ChatActionLabel(title: String(localized: "Ask Again"), symbol: "arrow.clockwise")
                    }
                    .buttonStyle(.plain)
                    if let askWith { ChatAskWithButton(askWith: askWith) }
                }
                if withSteps != nil || remember != nil || runEvery != nil || branch != nil || handOver != nil || !extras.isEmpty {
                    more
                        .popover(isPresented: $isHandingOver, arrowEdge: .top) {
                            if let handOver { ChatHandOverList(askWith: handOver) { isHandingOver = false } }
                        }
                        .takesEscape(handOver?.panel, whileOpen: isHandingOver) { isHandingOver = false }
                }
            }
        }
    }

    /// What is used less often. A row of eight buttons hides the two that everybody presses.
    private var more: some View {
        Menu {
            if let withSteps {
                Button(String(localized: "Copy with Steps"), systemImage: "list.clipboard") {
                    ChatPasteboard.copy(withSteps())
                    AccessibilityNotification.Announcement(String(localized: "Copied")).post()
                }
            }
            if let remember { Button(String(localized: "Remember…"), systemImage: "brain", action: remember) }
            if let runEvery { Button(String(localized: "Make It a Routine…"), systemImage: "repeat", action: runEvery) }
            if let branch { Button(String(localized: "Branch from Here"), systemImage: "arrow.triangle.branch", action: branch) }
            if handOver != nil {
                Button(String(localized: "Hand to Another Model…"), systemImage: "arrowshape.turn.up.right") { isHandingOver = true }
            }
            ForEach(Array(extras.enumerated()), id: \.offset) { _, one in
                Button(one.title, systemImage: one.symbol, action: one.run)
            }
        } label: {
            ChatActionLabel(title: String(localized: "More"), symbol: "ellipsis")
        }
        .menuStyle(.button)
        .menuIndicator(.hidden)
        .buttonStyle(.plain)
        .fixedSize()
    }

    private func leftOutRow(_ note: String) -> some View {
        let text = Text(verbatim: note)
            .font(look.font(.caption, size: 11, weight: .regular))
            .foregroundColor(look.colors.textSecondary)
        let link = words.leftOutChange.map { title in
            ChatLinkButton(title: title, action: openKeptHere).help(words.leftOutHelp)
        }
        return ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
                text.lineLimit(1).fixedSize()
                link?.fixedSize()
            }
            VStack(alignment: .leading, spacing: look.sizes.xs) {
                text.fixedSize(horizontal: false, vertical: true)
                link
            }
        }
    }
}

/// Copies, and shows a check mark for one second.
public struct ChatCopyButton: View {
    public let title: String
    public var symbol = "doc.on.doc"
    public let text: () -> String

    @State private var copies = 0
    @State private var isDone = false

    public init(title: String, symbol: String = "doc.on.doc", text: @escaping () -> String) {
        self.title = title
        self.symbol = symbol
        self.text = text
    }

    public var body: some View {
        Button {
            ChatPasteboard.copy(text())
            copies += 1
            isDone = true
            // The label of a button that has the focus is not said again. The result is.
            AccessibilityNotification.Announcement(String(localized: "Copied")).post()
        } label: {
            ChatActionLabel(title: title, symbol: isDone ? "checkmark" : symbol)
        }
        .buttonStyle(.plain)
        .task(id: copies) {
            guard copies > 0 else { return }
            try? await Task.sleep(for: .seconds(1))
            if !Task.isCancelled { isDone = false }
        }
    }
}
