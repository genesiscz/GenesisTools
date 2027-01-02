// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatProposalCard.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatProposalCard.swift
//
//  The words of an answer, to read and change before the chat keeps them as a note.
//

import GenesisKitAIBorder
import SwiftUI

public struct ChatProposalCard: View {
    @Binding var draft: MemoryDraft
    /// The groups that can be picked instead of typed, by name. Empty: the card offers none.
    var groups: [String]
    /// The words of the note whose place this one takes.
    var old: String?
    var problem: String?
    /// True: keep the note as it stands. False: drop it.
    var answer: (Bool) -> Void
    @Environment(\.assistantLook) private var look

    public init(draft: Binding<MemoryDraft>, groups: [String] = [], old: String? = nil, problem: String? = nil,
                answer: @escaping (Bool) -> Void = { _ in }) {
        _draft = draft
        self.groups = groups
        self.old = old
        self.problem = problem
        self.answer = answer
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            Text("Remember")
                .font(look.font(.headline, size: 13))
                .foregroundColor(look.colors.textPrimary)
                .accessibilityAddTraits(.isHeader)
            if let old {
                Text("Now: \(old)")
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            TextEditor(text: $draft.text)
                .frame(height: 84)
                .appEditor()
                .accessibilityLabel(String(localized: "What to remember"))
            TextField(String(localized: "Project (empty: every question)"), text: group)
                .accessibilityLabel(String(localized: "Project (empty: every question)"))
                .appField()
                .font(look.font(.body, size: 12))
            if !groups.isEmpty {
                Menu(String(localized: "Project")) {
                    ForEach(groups, id: \.self) { name in Button(name) { draft.group = name } }
                }
                .font(look.font(.body, size: 12))
            }
            Toggle(String(localized: "Only on this Mac"), isOn: $draft.staysHere)
                .toggleStyle(.checkbox)
                .tint(look.colors.accent)
                .font(look.font(.caption, size: 12, weight: .regular))
            if let problem {
                Text(verbatim: problem)
                    .font(look.font(.caption, size: 11, weight: .regular))
                    .foregroundColor(look.colors.error)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Spacer()
                Button(String(localized: "Cancel"), role: .cancel) { answer(false) }
                Button(String(localized: "Remember")) { answer(true) }
                    .buttonStyle(FieldButtonStyle(isMain: true))
                    .keyboardShortcut(.return, modifiers: [.command, .shift])
            }
        }
        .buttonStyle(FieldButtonStyle())
        .padding(look.sizes.md)
        .background(look.colors.surface, in: RoundedRectangle(cornerRadius: look.corners.md))
        .overlay(RoundedRectangle(cornerRadius: look.corners.md).stroke(look.colors.glassBorder, lineWidth: 1))
        .padding(.horizontal, look.sizes.md)
        .padding(.bottom, look.sizes.sm)
    }

    /// An empty field is a note that counts for every question.
    private var group: Binding<String> {
        Binding(get: { draft.group ?? "" }, set: { draft.group = $0.isEmpty ? nil : $0 })
    }
}
