// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatSkeleton.swift at 2027-01-02T01:04:36+01:00 at commit hash 07b62469e74d5081749d5ae5179b488246cf2efe
//
//  ChatSkeleton.swift
//
//  A stored chat while its answers are read. The questions are known at once. An answer keeps a place of about its size,
//  with as many empty cards as it has sources, so nothing jumps when it comes.
//

import GenesisKitAIBorder
import SwiftUI

/// The size of a place, counted without a view.
nonisolated enum ChatGap {
    /// How many lines of text stand for so many characters. A column holds about 95 of them in a line.
    static func lines(for characters: Int) -> Int { min(max((characters + 94) / 95, 1), 12) }

    /// The cards that the answer will show, as `ChatSourcesView` counts them.
    static func cards(of message: ChatOutline) -> Int {
        min(message.cited > 0 ? message.cited : message.sources, ChatSourcesView.shownFirst)
    }
}

public struct ChatGapView<Question: View>: View {
    let message: ChatOutline
    /// Draws a question as the chat does.
    @ViewBuilder let question: (String) -> Question

    public init(message: ChatOutline, @ViewBuilder question: @escaping (String) -> Question) {
        self.message = message
        self.question = question
    }

    @Environment(\.assistantLook) private var look

    public var body: some View {
        if let text = message.question {
            question(text)
        } else {
            answer
        }
    }

    private var answer: some View {
        let lines = ChatGap.lines(for: message.characters), cards = ChatGap.cards(of: message)
        return VStack(alignment: .leading, spacing: look.sizes.md) {
            HStack(spacing: look.sizes.sm) {
                Circle().fill(look.colors.surfaceElevated).frame(width: 22, height: 22)
                bar(width: 130)
            }
            VStack(alignment: .leading, spacing: look.sizes.sm) {
                ForEach(0..<lines, id: \.self) { line in
                    // The last line of a text is seldom full.
                    bar().scaleEffect(x: line == lines - 1 ? 0.45 : 0.95, anchor: .leading)
                }
            }
            if cards > 0 {
                VStack(alignment: .leading, spacing: look.sizes.sm) {
                    HStack(spacing: look.sizes.xs) {
                        Text("Sources")
                            .font(look.font(.caption, size: 12).weight(.semibold))
                            .foregroundColor(look.colors.textTertiary)
                        Text(verbatim: "\(message.sources)")
                            .font(look.font(.mono, size: 11, weight: .regular))
                            .foregroundColor(look.colors.textTertiary)
                    }
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: ChatSourcesView.cardWidth), spacing: 10, alignment: .top)],
                              alignment: .leading, spacing: 10) {
                        ForEach(0..<cards, id: \.self) { _ in card }
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .shimmer()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(String(localized: "The answer is loading"))
    }

    private func bar(width: CGFloat? = nil) -> some View {
        RoundedRectangle(cornerRadius: 4).fill(look.colors.surfaceElevated).frame(width: width, height: 11)
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 6) {
            RoundedRectangle(cornerRadius: look.corners.sm).fill(look.colors.surfaceElevated)
                .aspectRatio(16.0 / 10.0, contentMode: .fit)
            bar(width: 70)
            bar(width: 110)
        }
        .padding(look.sizes.xs)
        .padding(.bottom, look.sizes.xs)
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.md))
        .overlay(RoundedRectangle(cornerRadius: look.corners.md).stroke(look.colors.glassBorder, lineWidth: 1))
    }
}

extension ChatGapView where Question == Text {
    /// A question as plain text.
    public init(message: ChatOutline) {
        self.init(message: message) { Text(verbatim: $0) }
    }
}
