// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatLinkButton.swift at 2027-01-02T01:04:36+01:00 at commit hash 07b62469e74d5081749d5ae5179b488246cf2efe
//
//  ChatLinkButton.swift
//
//  The small button under a list.
//

import SwiftUI

/// A button that reads as a link.
public struct ChatLinkButton: View {
    let title: String
    let action: () -> Void

    @Environment(\.assistantLook) private var look

    public init(title: String, action: @escaping () -> Void) {
        self.title = title
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Text(verbatim: title)
                .font(look.font(.caption, size: 12))
                .foregroundColor(look.colors.accent)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
