// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatActionLabel.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
//
//  ChatActionLabel.swift
//
//  The label of an action under an answer.
//

import SwiftUI

public struct ChatActionLabel: View {
    @Environment(\.assistantLook) private var look
    let title: String
    let symbol: String

    public init(title: String, symbol: String) {
        self.title = title
        self.symbol = symbol
    }

    public var body: some View {
        HStack(spacing: look.sizes.xs) {
            Image(systemName: symbol)
                .font(.system(size: 11))
                .frame(width: 14)
            Text(verbatim: title)
                .font(look.font(.caption, size: 12))
        }
        .foregroundColor(look.colors.textSecondary)
        .frame(minHeight: 20)
        .contentShape(Rectangle())
    }
}
