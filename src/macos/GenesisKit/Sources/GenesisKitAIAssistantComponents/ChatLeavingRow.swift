//
//  ChatLeavingRow.swift
//
//  One row of the settings: what may happen with the words of one source. The app names the source and keeps the choice.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatLeavingRow: View {
    let title: String
    @Binding var choice: LeavingChoice
    @Environment(\.assistantLook) private var look

    public init(title: String, choice: Binding<LeavingChoice>) {
        self.title = title
        _choice = choice
    }

    /// The words of a choice, as the row and a card show them.
    public static func words(_ choice: LeavingChoice) -> String {
        switch choice {
        case .always: String(localized: "Cloud models may read it")
        case .ask: String(localized: "Ask me each time")
        case .never: String(localized: "Stays on this Mac")
        }
    }

    public var body: some View {
        HStack(spacing: look.sizes.md) {
            Text(verbatim: title)
                .font(look.font(.body, size: 13))
                .foregroundColor(look.colors.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: look.sizes.sm)
            Picker(title, selection: $choice) {
                ForEach(LeavingChoice.allCases, id: \.self) { Text(verbatim: Self.words($0)).tag($0) }
            }
            .labelsHidden()
            .fixedSize()
        }
    }
}
