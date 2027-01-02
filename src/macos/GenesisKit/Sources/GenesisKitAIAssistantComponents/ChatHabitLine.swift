// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatHabitLine.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatHabitLine.swift
//
//  The offer to run a question every day, as one line. It takes values and closures.
//

import SwiftUI

public struct ChatHabitLine: View {
    @Environment(\.assistantLook) private var look
    /// On how many days the question came.
    public let days: Int
    /// The hour to offer, in minutes after midnight.
    public let minutes: Int
    public var run: () -> Void = {}
    public var notNow: () -> Void = {}

    public init(days: Int, minutes: Int, run: @escaping () -> Void = {}, notNow: @escaping () -> Void = {}) {
        self.days = days
        self.minutes = minutes
        self.run = run
        self.notNow = notNow
    }

    public var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: look.sizes.md) {
                words.lineLimit(1).fixedSize()
                buttons
            }
            VStack(alignment: .leading, spacing: look.sizes.xs) {
                words.fixedSize(horizontal: false, vertical: true)
                HStack(spacing: look.sizes.md) { buttons }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var words: some View {
        Text("Asked on \(days) days. Run it every weekday at \(time)?")
            .font(look.font(.caption, size: 12, weight: .regular))
            .foregroundColor(look.colors.textSecondary)
    }

    private var time: String {
        let midnight = Calendar.current.startOfDay(for: Date())
        return midnight.addingTimeInterval(TimeInterval(minutes * 60))
            .formatted(date: .omitted, time: .shortened)
    }

    @ViewBuilder private var buttons: some View {
        ChatLinkButton(title: String(localized: "Make It a Routine…"), action: run).fixedSize()
        Button(action: notNow) {
            Text("Not Now")
                .font(look.font(.caption, size: 12))
                .foregroundColor(look.colors.textSecondary)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
    }
}
