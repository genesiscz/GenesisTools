// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatNext.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatNext.swift
//
//  The questions that may come next, under the last answer. The app makes them.
//

import Foundation
import GenesisKitAIBorder
import SwiftUI

public struct ChatNextList: View {
    @Environment(\.assistantLook) private var look
    public let questions: [ReadyQuestion]
    /// The first question says that the Tab key takes it. Only an app that takes the key sets it.
    public var showsTabKey = false
    public let take: (ReadyQuestion) -> Void

    public init(questions: [ReadyQuestion], showsTabKey: Bool = false, take: @escaping (ReadyQuestion) -> Void) {
        self.questions = questions
        self.showsTabKey = showsTabKey
        self.take = take
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.xs) {
            ForEach(Array(questions.enumerated()), id: \.element.id) { index, next in
                Button { take(next) } label: {
                    HStack(spacing: look.sizes.sm) {
                        Image(systemName: "arrow.turn.down.right")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundColor(look.colors.accent)
                            .accessibilityHidden(true)
                        Text(verbatim: next.text)
                            .font(look.font(.body, size: 13))
                            .foregroundColor(look.colors.textSecondary)
                            .multilineTextAlignment(.leading)
                        if index == 0, showsTabKey {
                            Text("Tab")
                                .font(look.font(.mono, size: 10))
                                .foregroundColor(look.colors.textTertiary)
                                .accessibilityLabel(String(localized: "The Tab key takes it"))
                        }
                    }
                    .padding(.vertical, look.sizes.xs)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(String(localized: "Next questions"))
    }
}
