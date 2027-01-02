// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatRowButtonStyle.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatRowButtonStyle.swift
//
//  A button that is a row of a list.
//

import SwiftUI

/// A row of the list, lit while it is open or under the pointer.
public struct ChatRowButtonStyle: ButtonStyle {
    public let isSelected: Bool

    public init(isSelected: Bool) { self.isSelected = isSelected }

    public func makeBody(configuration: Configuration) -> some View {
        Row(configuration: configuration, isSelected: isSelected)
    }

    private struct Row: View {
        @Environment(\.assistantLook) private var look
        let configuration: Configuration
        let isSelected: Bool
        @State private var hovered = false

        var body: some View {
            configuration.label
                .frame(minHeight: 30)
                .background(isSelected || hovered || configuration.isPressed ? look.colors.accentSubtle : Color.clear,
                            in: RoundedRectangle(cornerRadius: 8))
                .contentShape(Rectangle())
                .onHover { hovered = $0 }
        }
    }
}
