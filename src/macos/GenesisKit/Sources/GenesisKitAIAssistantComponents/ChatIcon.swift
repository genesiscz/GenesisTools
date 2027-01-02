// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatIcon.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
//
//  ChatIcon.swift
//
//  The symbol of a button, in a square that is easy to hit.
//

import SwiftUI

/// A button with a symbol only. `help` is also what VoiceOver reads.
public struct ChatIcon: View {
    @Environment(\.assistantLook) private var look
    let name: String
    let help: String
    let action: () -> Void

    public init(_ name: String, _ help: String, action: @escaping () -> Void) {
        self.name = name
        self.help = help
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            Image(systemName: name)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(look.colors.textSecondary)
        }
        .buttonStyle(ChatToolButtonStyle())
        .help(help)
        .accessibilityLabel(help)
    }
}
