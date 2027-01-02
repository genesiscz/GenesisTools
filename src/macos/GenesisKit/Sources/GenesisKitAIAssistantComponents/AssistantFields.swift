// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/UI/Settings/SettingsParts.swift at 2027-01-02T02:35:04+01:00 at commit hash 2a105984efd0dab30e22ccd9f794c2e780754456
//
//  AssistantFields.swift
//
//  The fields of the assistant's cards and sheets. A part of the file of the app, with the colors of the look.
//

import SwiftUI

private struct AppField: ViewModifier {
    @Environment(\.assistantLook) private var look
    @FocusState private var isFocused: Bool

    func body(content: Content) -> some View {
        content
            .textFieldStyle(.plain)
            .font(look.font(.body, size: 13))
            .focused($isFocused)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(look.colors.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isFocused ? look.colors.accent.opacity(0.4) : look.colors.glassBorder, lineWidth: 1)
            }
    }
}

/// A field for several lines. The system's own is a grey box.
private struct AppEditor: ViewModifier {
    @Environment(\.assistantLook) private var look
    @FocusState private var isFocused: Bool

    func body(content: Content) -> some View {
        content
            .scrollContentBackground(.hidden)
            .font(look.font(.body, size: 13))
            .foregroundStyle(look.colors.fieldText ?? look.colors.textPrimary)
            .focused($isFocused)
            // The text has a margin of 5 of its own, so that it stands under the text of a field.
            .padding(.horizontal, 5)
            .padding(.vertical, 6)
            .background(look.colors.background.opacity(0.6), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(isFocused ? look.colors.accent.opacity(0.4) : look.colors.glassBorder, lineWidth: 1)
            }
    }
}

/// A field that looks for something. A cross empties it.
private struct SearchField: ViewModifier {
    @Environment(\.assistantLook) private var look
    @Binding var text: String

    func body(content: Content) -> some View {
        content
            .padding(.leading, 20)
            .padding(.trailing, text.isEmpty ? 0 : 20)
            .appField()
            .overlay(alignment: .leading) {
                Image(systemName: "magnifyingglass")
                    .font(look.font(.body, size: 12))
                    .foregroundStyle(look.colors.fieldMark ?? look.colors.textTertiary)
                    .padding(.leading, 9)
                    .allowsHitTesting(false)
                    .accessibilityHidden(true)
            }
            .overlay(alignment: .trailing) {
                ClearButton(text: $text).padding(.trailing, 8)
            }
    }
}

/// The cross at the end of a field that looks for something. An empty field has none.
struct ClearButton: View {
    @Environment(\.assistantLook) private var look
    @Binding var text: String

    var body: some View {
        if !text.isEmpty {
            Button { text = "" } label: {
                Image(systemName: "xmark.circle.fill").foregroundStyle(look.colors.fieldMark ?? look.colors.textTertiary).contentShape(.circle)
            }
            .buttonStyle(.plain)
            .help(String(localized: "Clear the search"))
            .accessibilityLabel("Clear the search")
        }
    }
}

/// A button of a card or a sheet: a word on a little of its color. The main one has the accent, and the others do not stand
/// out.
struct FieldButtonStyle: ButtonStyle {
    var isMain = false

    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration, isMain: isMain) }

    private struct Face: View {
        @Environment(\.isEnabled) private var isEnabled
        @Environment(\.assistantLook) private var look
        @State private var isHovered = false
        let configuration: Configuration
        let isMain: Bool

        var body: some View {
            let color = isMain ? look.colors.accent : look.colors.quietGround ?? look.colors.textPrimary
            // How much of the color lies behind the word while nothing is pressed.
            let strength = isMain ? 0.12 : 0.06
            configuration.label
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(isMain ? color : (look.colors.fieldText ?? look.colors.textPrimary).opacity(0.9))
                .lineLimit(1)
                .padding(.horizontal, 12)
                .frame(minHeight: 28)
                .background(color.opacity(strength * (configuration.isPressed ? 2 : isHovered && isEnabled ? 1.5 : 1)),
                            in: RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(color.opacity(isMain ? 0.3 : 0.1), lineWidth: 1)
                }
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .opacity(isEnabled ? 1 : 0.45)
                .onHover { isHovered = $0 }
        }
    }
}

extension View {
    func appField() -> some View { modifier(AppField()) }

    /// A field that looks for something, with a cross that empties it.
    func searchField(_ text: Binding<String>) -> some View { modifier(SearchField(text: text)) }

    /// For a `TextEditor`, after its height.
    func appEditor() -> some View { modifier(AppEditor()) }

    /// Escape closes a sheet that has no Cancel.
    func closesOnEscape(_ close: @escaping () -> Void) -> some View {
        background {
            Button(String(localized: "Close"), action: close).keyboardShortcut(.cancelAction).opacity(0).accessibilityHidden(true)
        }
    }
}

nonisolated enum DayText {
    static func duration(_ seconds: TimeInterval) -> String {
        let minutes = max(Int((seconds / 60).rounded()), seconds > 0 ? 1 : 0)
        if minutes < 60 { return String(localized: "\(minutes) min") }
        if minutes % 60 == 0 { return String(localized: "\(minutes / 60) h") }
        return String(localized: "\(minutes / 60) h \(minutes % 60) min")
    }

    static func time(_ date: Date, _ calendar: Calendar) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened, timeZone: calendar.timeZone))
    }

    static func day(_ date: Date, _ calendar: Calendar) -> String {
        date.formatted(Date.FormatStyle(timeZone: calendar.timeZone).weekday(.wide).day().month(.wide).year())
    }

    /// A day in a list: by its name while it is near, and without the year in the last months.
    static func near(_ date: Date, _ calendar: Calendar, now: Date) -> String {
        func isDay(_ offset: Int) -> Bool {
            calendar.date(byAdding: .day, value: offset, to: now).map { calendar.isDate(date, inSameDayAs: $0) } ?? false
        }
        if isDay(0) { return String(localized: "Today") }
        if isDay(-1) { return String(localized: "Yesterday") }
        if isDay(1) { return String(localized: "Tomorrow") }
        guard abs(now.timeIntervalSince(date)) < 300 * 86_400 else { return day(date, calendar) }
        return date.formatted(Date.FormatStyle(timeZone: calendar.timeZone).weekday(.wide).day().month(.wide))
    }

    /// A time inside a sentence: "9:30", "yesterday at 18:19", "Thursday 31 December at 14:00".
    static func said(_ date: Date, _ calendar: Calendar = .autoupdatingCurrent, now: Date = Date()) -> String {
        let clock = time(date, calendar)
        if calendar.isDate(date, inSameDayAs: now) { return clock }
        if calendar.date(byAdding: .day, value: -1, to: now).map({ calendar.isDate(date, inSameDayAs: $0) }) == true {
            return String(localized: "yesterday at \(clock)")
        }
        if calendar.date(byAdding: .day, value: 1, to: now).map({ calendar.isDate(date, inSameDayAs: $0) }) == true {
            return String(localized: "tomorrow at \(clock)")
        }
        return String(localized: "\(near(date, calendar, now: now)) at \(clock)")
    }

    /// A time that stays true in a text that leaves the app.
    static func whole(_ date: Date, _ calendar: Calendar = .autoupdatingCurrent) -> String {
        "\(day(date, calendar)), \(time(date, calendar))"
    }
}
