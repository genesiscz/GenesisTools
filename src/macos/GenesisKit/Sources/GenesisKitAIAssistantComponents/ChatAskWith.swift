// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatAskWith.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatAskWith.swift
//
//  "Ask Again With": the models of the field, for the same question once more.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatAskWithButton: View {
    @Environment(\.assistantLook) private var look
    public let askWith: ChatAskWith
    @State private var isOpen = false

    public init(askWith: ChatAskWith) {
        self.askWith = askWith
    }

    public var body: some View {
        Button { isOpen = true } label: {
            HStack(spacing: look.sizes.xs) {
                Image(systemName: "arrow.triangle.2.circlepath")
                    .font(.system(size: 11))
                    .frame(width: 14)
                Text("Ask Again With…")
                    .font(look.font(.caption, size: 12))
            }
            .foregroundColor(look.colors.textSecondary)
            .frame(minHeight: 20)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $isOpen, arrowEdge: .top) {
            ChatAskWithList(choices: askWith.choices, chosen: askWith.chosen) { id in
                isOpen = false
                askWith.choose(id)
            } setUp: {
                isOpen = false
                askWith.setUp()
            }
            .task { await askWith.opened?() }
        }
        .takesEscape(askWith.panel, whileOpen: isOpen) { isOpen = false }
    }
}

extension View {
    /// Escape closes a panel over the chat before anything else. Without this the key goes to the chat behind the panel, which
    /// stops its answer or closes its window.
    public func takesEscape(_ panel: (((() -> Void)?) -> Void)?, whileOpen isOpen: Bool, close: @escaping () -> Void) -> some View {
        onChange(of: isOpen) { panel?(isOpen ? close : nil) }
    }
}

/// "Hand to Another Model": the same list of models, and what a choice does there.
public struct ChatHandOverList: View {
    public let askWith: ChatAskWith
    public let close: () -> Void

    public init(askWith: ChatAskWith, close: @escaping () -> Void) {
        self.askWith = askWith
        self.close = close
    }

    public var body: some View {
        var list = ChatAskWithList(choices: askWith.choices, chosen: nil) { id in
            close()
            askWith.choose(id)
        } setUp: {
            close()
            askWith.setUp()
        }
        list.head = String(localized: "A new chat with this model. You pick what goes along first.")
        return list.task { await askWith.opened?() }
    }
}

public struct ChatAskWithList: View {
    @Environment(\.assistantLook) private var look
    public let choices: [ChatChoice]
    public var chosen: ChatChoice.ID?
    public let choose: (ChatChoice.ID) -> Void
    public let setUp: () -> Void
    /// The line over the models, which says what a choice does.
    public var head = String(localized: "For this answer only. The chat keeps its model.")

    public init(choices: [ChatChoice], chosen: ChatChoice.ID? = nil, choose: @escaping (ChatChoice.ID) -> Void,
                setUp: @escaping () -> Void) {
        self.choices = choices
        self.chosen = chosen
        self.choose = choose
        self.setUp = setUp
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: head)
                .font(look.font(.caption, size: 12, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, look.sizes.md)
                .padding(.vertical, look.sizes.sm)
            Divider().overlay(look.colors.glassBorder)
            ChatModelPicker(choices: choices, chosen: chosen, choose: choose, setUp: setUp)
        }
        .frame(width: ChatModelPicker.width)
        .background(look.colors.surface)
    }
}
