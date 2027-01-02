// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatToolButtonStyle.swift at 2027-01-02T02:14:02+01:00 at commit hash dd0335a77497a3320ee3d2f8b2b1de2672182a5a
//
//  ChatToolButtonStyle.swift
//
//  A button in a row of tools.
//

import SwiftUI

/// A quiet button of the tool row, lit under the pointer.
public struct ChatToolButtonStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View { Tool(configuration: configuration) }

    private struct Tool: View {
        @Environment(\.assistantLook) private var look
        let configuration: Configuration
        @State private var hovered = false

        var body: some View {
            configuration.label
                .padding(.horizontal, look.sizes.sm)
                .frame(minWidth: 28, minHeight: 28, maxHeight: 28)
                .background(hovered || configuration.isPressed ? look.colors.glassFill : Color.clear,
                            in: RoundedRectangle(cornerRadius: look.corners.sm))
                .contentShape(Rectangle())
                .onHover { hovered = $0 }
        }
    }
}
