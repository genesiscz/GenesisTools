// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ProposalLine.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ProposalLine.swift
//
//  "Remember this?" as one line with its three answers. It takes values and closures.
//

import SwiftUI

public struct ProposalLine: View {
    @Environment(\.assistantLook) private var look
    public let text: String
    /// The note that says otherwise, which a yes changes. Nil: the text is new.
    public var old: String?
    public var remember: () -> Void = {}
    public var change: () -> Void = {}
    public var refuse: () -> Void = {}

    public init(text: String, old: String? = nil, remember: @escaping () -> Void = {}, change: @escaping () -> Void = {},
                refuse: @escaping () -> Void = {}) {
        self.text = text
        self.old = old
        self.remember = remember
        self.change = change
        self.refuse = refuse
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.xs) {
            if let old {
                words("Change what I remember?", look.colors.textPrimary)
                words("Now: \(old)", look.colors.textSecondary)
                words("New: \(text)", look.colors.textPrimary)
            } else {
                words("Remember this? \(text)", look.colors.textPrimary)
            }
            ChatFlow(spacing: look.sizes.md) {
                ChatLinkButton(title: String(localized: "Remember"), action: remember)
                button(String(localized: "Change…"), change)
                button(String(localized: "No"), refuse)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(String(localized: "Proposed note"))
    }

    private func words(_ words: LocalizedStringKey, _ color: Color) -> some View {
        Text(words)
            .font(look.font(.caption, size: 12, weight: .regular))
            .foregroundColor(color)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func button(_ title: String, _ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(verbatim: title)
                .font(look.font(.caption, size: 12))
                .foregroundColor(look.colors.textSecondary)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
