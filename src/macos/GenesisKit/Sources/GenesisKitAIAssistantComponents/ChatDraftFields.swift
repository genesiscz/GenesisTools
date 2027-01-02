// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatDraftFields.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  ChatDraftFields.swift
//
//  The fields of a mail, an event or a reminder on its card. The person changes each one before it opens.
//

import GenesisKitAIBorder
import SwiftUI

public enum ChatDraftField: Hashable {
    case to, subject, place, body
}

public struct ChatDraftFields: View {
    @Environment(\.assistantLook) private var look
    public let draft: Draft
    public let edit: (Draft) -> Void
    public var focus: FocusState<ChatDraftField?>.Binding
    @State private var picksStart = false

    /// The warnings and the problem come from the draft itself, so no card can leave them out.
    public init(draft: Draft, edit: @escaping (Draft) -> Void, focus: FocusState<ChatDraftField?>.Binding) {
        self.draft = draft
        self.edit = edit
        self.focus = focus
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: look.sizes.sm) {
            if draft.kind == .mail {
                row(String(localized: "To")) {
                    line(\.to, .to, prompt: String(localized: "name@example.com"))
                }
                ForEach(draft.readWarnings, id: \.self) { warning in note(warning, symbol: "exclamationmark.triangle.fill", tint: look.colors.warning) }
            }
            row(draft.kind == .mail ? String(localized: "Subject") : String(localized: "Name")) {
                line(\.subject, .subject, prompt: "")
            }
            if draft.kind == .event {
                row(String(localized: "Starts")) { time }
                row(String(localized: "Length")) { length }
                row(String(localized: "Place")) { line(\.place, .place, prompt: "") }
            }
            if draft.kind == .reminder {
                row(String(localized: "When")) { reminderTime }
            }
            HStack(alignment: .top, spacing: look.sizes.sm) {
                // On the first line of the text, which has a margin of 6.
                name(draft.kind == .mail ? String(localized: "Text") : String(localized: "Notes")).padding(.top, 6)
                text
            }
            ForEach(draft.notes, id: \.self) { note($0, symbol: "info.circle", tint: look.colors.textSecondary) }
            if let problem = draft.problem { note(problem, symbol: "exclamationmark.circle.fill", tint: look.colors.error) }
        }
    }

    private func row(_ label: String, @ViewBuilder content: () -> some View) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
            name(label)
            content()
        }
    }

    private func name(_ label: String) -> some View {
        Text(verbatim: label)
            .font(look.font(.caption, size: 12, weight: .regular))
            .foregroundColor(look.colors.textSecondary)
            .frame(width: 58, alignment: .leading)
    }

    private func binding<Value>(_ path: WritableKeyPath<Draft, Value>) -> Binding<Value> {
        Binding(get: { draft[keyPath: path] }, set: {
            var next = draft
            next[keyPath: path] = $0
            edit(next)
        })
    }

    private func line(_ path: WritableKeyPath<Draft, String>, _ field: ChatDraftField, prompt: String) -> some View {
        TextField(prompt, text: binding(path))
            .focused(focus, equals: field)
            .appField()
            .foregroundColor(look.colors.textPrimary)
            .accessibilityLabel(label(field))
    }

    private func label(_ field: ChatDraftField) -> String {
        switch field {
        case .to: String(localized: "To")
        case .subject: draft.kind == .mail ? String(localized: "Subject") : String(localized: "Name")
        case .place: String(localized: "Place")
        case .body: draft.kind == .mail ? String(localized: "Text") : String(localized: "Notes")
        }
    }

    private var text: some View {
        TextEditor(text: binding(\.body))
            .focused(focus, equals: .body)
            .frame(height: draft.kind == .mail ? 96 : 52)
            .appEditor()
            .accessibilityLabel(label(.body))
    }

    private var startBinding: Binding<Date> {
        Binding(get: { draft.start ?? Date() }, set: {
            var next = draft
            next.start = $0
            edit(next)
        })
    }

    /// One date as the rest of the chat writes it. The date field of AppKit pads the day and the month to two places,
    /// which leaves holes in the line.
    nonisolated static func dateWords(_ date: Date, locale: Locale = .current) -> String {
        date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: locale))
    }

    private var picker: some View {
        let words = Self.dateWords(startBinding.wrappedValue)
        return Button { picksStart.toggle() } label: {
            HStack(spacing: look.sizes.xs) {
                Text(verbatim: words)
                Image(systemName: "calendar").accessibilityHidden(true)
            }
        }
        .buttonStyle(ChatOrderButtonStyle())
        // An edge, as the other fields of the card have, so that it reads as one to change.
        .overlay(RoundedRectangle(cornerRadius: look.corners.sm).stroke(look.colors.glassBorder))
        .accessibilityLabel(String(localized: "Starts"))
        .accessibilityValue(words)
        .popover(isPresented: $picksStart, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: look.sizes.sm) {
                DatePicker(String(localized: "Starts"), selection: startBinding, displayedComponents: .date)
                    .datePickerStyle(.graphical)
                    .labelsHidden()
                DatePicker(String(localized: "Time"), selection: startBinding, displayedComponents: .hourAndMinute)
                    .datePickerStyle(.stepperField)
                    .fixedSize()
            }
            .padding(look.sizes.md)
        }
    }

    private var time: some View {
        HStack(spacing: look.sizes.sm) {
            picker
            Spacer(minLength: 0)
        }
    }

    private var reminderTime: some View {
        HStack(spacing: look.sizes.sm) {
            Toggle(String(localized: "At a time"), isOn: Binding(get: { draft.start != nil }, set: {
                var next = draft
                next.start = $0 ? Calendar.current.dateInterval(of: .hour, for: Date())?.end : nil
                edit(next)
            }))
            .toggleStyle(.checkbox)
            .font(look.font(.body, size: 12.5))
            .foregroundColor(look.colors.textPrimary)
            if draft.start != nil { picker }
            Spacer(minLength: 0)
        }
    }

    private var length: some View {
        HStack(spacing: look.sizes.sm) {
            Text(verbatim: DayText.duration(TimeInterval(draft.minutes * 60)))
                .font(look.font(.body, size: 13))
                .foregroundColor(look.colors.textPrimary)
                .monospacedDigit()
            Stepper(String(localized: "Length"), value: binding(\.minutes), in: 15...1_440, step: 15)
                .labelsHidden()
            Spacer(minLength: 0)
        }
    }

    private func note(_ words: String, symbol: String, tint: Color) -> some View {
        Label { Text(verbatim: words).fixedSize(horizontal: false, vertical: true) } icon: { Image(systemName: symbol) }
            .font(look.font(.caption, size: 12, weight: .regular))
            .foregroundColor(tint)
    }
}
