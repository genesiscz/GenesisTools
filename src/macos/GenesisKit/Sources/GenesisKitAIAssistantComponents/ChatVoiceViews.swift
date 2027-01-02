// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Voice/ChatVoiceViews.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  ChatVoiceViews.swift
//
//  The microphone in the field, the row that says what it does, and Read Aloud under an answer.
//

import SwiftUI

/// At the end of the empty field.
public struct DictationButton: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var dictation: ChatDictation

    public init(dictation: ChatDictation) { self.dictation = dictation }

    private var words: String {
        if dictation.isBusy { return dictation.busyWords }
        return dictation.isActive
            ? String(localized: "Stop Listening (Shift Command L)")
            : String(localized: "Speak (Shift Command L, hold to record)")
    }

    public var body: some View {
        Button { dictation.press() } label: {
            Image(systemName: dictation.isActive ? "stop.circle.fill"
                  : dictation.isBusy ? "mic.slash" : "mic")
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(dictation.isActive ? look.colors.accent
                                 : dictation.isBusy ? look.colors.textTertiary : look.colors.textSecondary)
                .frame(width: 24, height: ChatField.lineHeight)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(dictation.isBusy)
        .help(words)
        .accessibilityLabel(words)
        .accessibilityIdentifier("chat.dictate")
        .task {
            // The microphone can become busy or free while the field is on screen.
            while !Task.isCancelled {
                dictation.refresh()
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }
}

/// The field with the microphone beside it while it is empty. Without a dictation there is the field alone.
public struct DictationField<Field: View>: View {
    @Environment(\.assistantLook) private var look
    private let isDraftEmpty: Bool
    private let dictation: ChatDictation?
    private let field: Field

    public init(isDraftEmpty: Bool, dictation: ChatDictation?, @ViewBuilder field: () -> Field) {
        self.isDraftEmpty = isDraftEmpty
        self.dictation = dictation
        self.field = field()
    }

    public var body: some View {
        HStack(alignment: .top, spacing: look.sizes.xs) {
            field
            if let dictation { Beside(isDraftEmpty: isDraftEmpty, dictation: dictation) }
        }
    }

    private struct Beside: View {
        let isDraftEmpty: Bool
        @ObservedObject var dictation: ChatDictation

        var body: some View {
            if isDraftEmpty || dictation.isActive { DictationButton(dictation: dictation) }
        }
    }
}

/// Above the field: that it listens and what it heard, or why it cannot.
public struct DictationRow: View {
    @Environment(\.assistantLook) private var look
    @ObservedObject var dictation: ChatDictation

    public init(dictation: ChatDictation) { self.dictation = dictation }

    public var body: some View {
        if dictation.isActive {
            row(symbol: "waveform", tint: look.colors.accent, text: status, detail: dictation.preview)
        } else if let problem = dictation.problem {
            HStack(alignment: .top, spacing: look.sizes.sm) {
                VStack(alignment: .leading, spacing: look.sizes.sm) {
                    row(symbol: "exclamationmark.circle", tint: look.colors.warning, text: problem.text, detail: "")
                    if problem.opensSettings { settingsLink.padding(.leading, look.sizes.xl) }
                }
                ChatIcon("xmark", String(localized: "Dismiss"), action: dictation.dismissProblem)
            }
        }
    }

    private var settingsLink: some View {
        Button(String(localized: "Open Settings")) {
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
                NSWorkspace.shared.open(url)
            }
        }
        .controlSize(.small)
    }

    private var status: String {
        switch dictation.phase {
        case .starting: String(localized: "Opening the microphone…")
        case .writing: String(localized: "Writing the words…")
        case .listening, .idle:
            String(localized: "Listening. Press the microphone again, or stop speaking. Esc drops it.")
        }
    }

    private func row(symbol: String, tint: Color, text: String, detail: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: look.sizes.sm) {
            Image(systemName: symbol)
                .font(.system(size: 12))
                .foregroundColor(tint)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: look.sizes.xs) {
                Text(verbatim: text)
                    .font(look.font(.caption, size: 12, weight: .regular))
                    .foregroundColor(look.colors.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                if !detail.isEmpty {
                    Text(verbatim: detail)
                        .font(look.font(.body, size: 13))
                        .foregroundColor(look.colors.textPrimary)
                        .lineLimit(3)
                        .truncationMode(.head)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, look.sizes.xs)
        .accessibilityElement(children: .combine)
    }
}

/// Read Aloud under one answer, as values.
public struct ChatReading {
    public let isReading: Bool
    /// Why nothing is read, such as a language without a voice.
    public var missing: String?
    public let toggle: () -> Void

    public init(isReading: Bool, missing: String? = nil, toggle: @escaping () -> Void) {
        self.isReading = isReading
        self.missing = missing
        self.toggle = toggle
    }
}

public struct ReadAloudButton: View {
    @Environment(\.assistantLook) private var look
    let reading: ChatReading

    public init(reading: ChatReading) { self.reading = reading }

    public var body: some View {
        let isReading = reading.isReading
        Button { reading.toggle() } label: {
            ChatActionLabel(title: isReading ? String(localized: "Stop Reading") : String(localized: "Read Aloud"),
                            symbol: isReading ? "stop.fill" : "speaker.wave.2")
        }
        .buttonStyle(.plain)
        .help(String(localized: "Read this answer with a voice of macOS (Shift Command S for the last one)"))
        if let missing = reading.missing {
            Text(verbatim: missing)
                .font(look.font(.caption, size: 11, weight: .regular))
                .foregroundColor(look.colors.textSecondary)
                .frame(minHeight: 20)
        }
    }
}

/// Draws its content again while a voice reads.
public struct ChatVoiceWatch<Content: View>: View {
    @ObservedObject var voice: ChatVoice
    /// Called again for each change of the voice. A finished view would keep what the voice did before.
    private let content: () -> Content

    public init(voice: ChatVoice, @ViewBuilder content: @escaping () -> Content) {
        self.voice = voice
        self.content = content
    }

    public var body: some View { content() }
}
