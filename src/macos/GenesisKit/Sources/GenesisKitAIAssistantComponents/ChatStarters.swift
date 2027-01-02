// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatStarters.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatStarters.swift
//
//  The empty chat: what it is for, and questions to start with.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatStarters: View {
    @Environment(\.assistantLook) private var look
    @Environment(\.assistantWords) private var words
    public let starters: [ReadyQuestion]
    public var isBlocked = false
    public let ask: (String) -> Void

    @State private var width: CGFloat = 560

    private var isNarrow: Bool { width < 420 }

    public init(starters: [ReadyQuestion], isBlocked: Bool = false, ask: @escaping (String) -> Void) {
        self.starters = starters
        self.isBlocked = isBlocked
        self.ask = ask
    }

    public var body: some View {
        // A small window leaves out the symbol first, then some of the starters.
        ViewThatFits(in: .vertical) {
            content(showsSymbol: true, count: isNarrow ? 4 : 6, cardHeight: 52)
            content(showsSymbol: false, count: isNarrow ? 4 : 6, cardHeight: 40)
            content(showsSymbol: false, count: isNarrow ? 2 : 4, cardHeight: 36)
        }
        .frame(maxWidth: 560)
        .onGeometryChange(for: CGFloat.self, of: \.size.width) { width = $0 }
        .frame(maxWidth: .infinity)
        // In the middle of the room above the field.
        .containerRelativeFrame(.vertical) { height, _ in max(height - look.sizes.md * 2, 180) }
    }

    private func content(showsSymbol: Bool, count: Int, cardHeight: CGFloat) -> some View {
        let columns = Array(repeating: GridItem(.flexible(), spacing: look.sizes.sm), count: isNarrow ? 1 : 2)
        return VStack(spacing: look.sizes.sm) {
            if showsSymbol {
                Image(systemName: "sparkles")
                    .font(.system(size: 30, weight: .medium))
                    .foregroundColor(look.colors.accent)
                    .accessibilityHidden(true)
            }
            Text(verbatim: words.emptyTitle)
                .font(look.font(.headline, size: showsSymbol ? 20 : 17))
                .foregroundColor(look.colors.textPrimary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityAddTraits(.isHeader)
            Text(verbatim: words.emptyWords)
                .font(look.font(.body, size: 13))
                .foregroundColor(look.colors.textSecondary)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            LazyVGrid(columns: columns, spacing: look.sizes.sm) {
                ForEach(starters.prefix(count)) { starter in card(starter, height: cardHeight) }
            }
            .padding(.top, look.sizes.sm)
        }
    }

    private func card(_ starter: ReadyQuestion, height: CGFloat) -> some View {
        Button { ask(starter.text) } label: {
            HStack(spacing: look.sizes.md) {
                if let symbol = starter.symbol {
                    Image(systemName: symbol)
                        .font(.system(size: 15))
                        .foregroundColor(look.colors.accent)
                        .frame(width: 20)
                        .accessibilityHidden(true)
                }
                Text(verbatim: starter.text)
                    .font(look.font(.body, size: 13))
                    .foregroundColor(look.colors.textPrimary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, look.sizes.md)
            .frame(maxWidth: .infinity, minHeight: height)
        }
        .buttonStyle(ChatCardButtonStyle())
        .disabled(isBlocked)
        .accessibilityLabel(starter.text)
    }
}

private struct ChatCardButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Card(configuration: configuration) }

    private struct Card: View {
        @Environment(\.assistantLook) private var look
        let configuration: Configuration
        @State private var hovered = false
        @Environment(\.isEnabled) private var isEnabled

        var body: some View {
            let lit = isEnabled && (hovered || configuration.isPressed)
            configuration.label
                .background(lit ? look.colors.surfaceElevated : look.colors.surface,
                            in: RoundedRectangle(cornerRadius: look.corners.lg))
                .overlay(RoundedRectangle(cornerRadius: look.corners.lg)
                    .stroke(lit ? look.colors.accent.opacity(0.45) : look.colors.glassBorder, lineWidth: 1))
                .opacity(isEnabled ? 1 : 0.5)
                .contentShape(RoundedRectangle(cornerRadius: look.corners.lg))
                .onHover { hovered = $0 }
        }
    }
}
