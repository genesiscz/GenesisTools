import SwiftUI

/// The wake word on Clicky's page. It takes values, so a test can draw it.
struct WakeSettingsCard: View {
    static let explanation = "Say the phrase and Clicky dictates, as if you held the dictation key. The microphone stays "
        + "open, macOS shows its orange dot, and the phrase is heard on this Mac only. What it hears while it waits is not "
        + "kept."

    static func detail(usesServer: Bool) -> String {
        explanation + " The words after the phrase are an ordinary dictation and stand in its history"
            + (usesServer ? ", and your dictation setting sends them to Apple's server." : ".")
    }

    @Binding var settings: WakeSettings
    /// Nil: this process has no dictation to ask.
    var status: WakeStatus?
    /// The languages with an on-device model, and how many macOS lists; nil while they are read.
    var languages: [String]?
    var listed = 0
    /// Dictation is set to Apple's server.
    var usesServer = false
    var play: () -> Void
    @State private var phrase = ""
    @FocusState private var editingPhrase: Bool

    var body: some View {
        NativeSettingsCard {
            NativeSettingsToggle("Wake word", detail: Self.detail(usesServer: usesServer), identifier: "clicky.wake.enabled",
                                 isOn: $settings.enabled)
            if settings.enabled {
                Text(statusSentence)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(status?.state == .listening || status?.state == .heard ? Color.mint : Color.orange)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("clicky.wake.status")
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            NativeSettingsRow("Phrase", detail: "Whole words, anywhere in a sentence.") {
                TextField(WakeSettings.defaultPhrase, text: $phrase)
                    .textFieldStyle(.roundedBorder).frame(width: 180)
                    .focused($editingPhrase)
                    .onSubmit(commitPhrase)
                    .onChange(of: editingPhrase) { _, editing in if !editing { commitPhrase() } }
                    .accessibilityIdentifier("clicky.wake.phrase")
            }
            NativeSettingsRow("Language", detail: languageDetail) {
                Picker("Language", selection: $settings.localeIdentifier) {
                    ForEach(choices, id: \.self) { Text(WakeRest.languageName($0)).tag($0) }
                }
                .labelsHidden().frame(width: 220, alignment: .trailing)
                .accessibilityIdentifier("clicky.wake.language")
            }
            NativeSettingsToggle("Rest on battery", detail: "The microphone stays closed while the Mac is unplugged.",
                                 identifier: "clicky.wake.battery", isOn: $settings.restOnBattery)
            NativeSettingsRow("Stop after silence", detail: "Quiet after your last word ends the dictation.") {
                NativeSettingsNumberPicker(
                    "Stop after silence",
                    range: WakeSettings.silenceRange.lowerBound..<WakeSettings.silenceRange.upperBound + 1,
                    identifier: "clicky.wake.silence", suffix: .counted("second"), value: $settings.silenceSeconds)
            }
            NativeSettingsRow("Short sound", detail: "Plays when the phrase is heard.") {
                HStack(spacing: 10) {
                    IconButton(systemName: "play.fill", tooltip: "Play the sound", action: play)
                    Toggle("Short sound", isOn: $settings.sound).labelsHidden().toggleStyle(.switch).controlSize(.small)
                        .accessibilityIdentifier("clicky.wake.sound")
                }
            }
        }
        .onAppear { phrase = settings.phrase }
        .onChange(of: settings.phrase) { _, next in if !editingPhrase { phrase = next } }
    }

    private var statusSentence: String {
        guard let status, status.state != .off else { return "Dictation is not running, so nothing listens." }
        return status.sentence
    }

    private var choices: [String] {
        let local = languages ?? []
        return local.contains(settings.localeIdentifier) ? local : [settings.localeIdentifier] + local
    }

    private var languageDetail: String {
        guard let languages else { return "Looking for languages with an on-device model…" }
        let why = "The wake word never uses Apple's server."
        if !languages.contains(settings.localeIdentifier) {
            return "\(WakeRest.languageName(settings.localeIdentifier)) has no on-device model on this Mac. \(why)"
        }
        return "\(languages.count) of \(listed) languages have an on-device model on this Mac. \(why)"
    }

    private func commitPhrase() {
        let next = phrase.trimmingCharacters(in: .whitespacesAndNewlines)
        if WakePhrase.normalize(next).isEmpty {
            phrase = settings.phrase
        } else if next != settings.phrase {
            settings.phrase = next
        }
    }
}

/// The card with the live model, the owner's status and this Mac's languages.
struct ClickyWakeSection: View {
    @ObservedObject var model: ClickyModel
    @State private var languages: [String]?
    @State private var listed = 0

    var body: some View {
        Group {
            if let session = model.wakeSession {
                Observed(session: session) { card(status: $0.wakeStatus, usesServer: $0.config.forceServerRecognition) }
            } else {
                card(status: nil, usesServer: false)
            }
        }
        // A grant given while this window was away shows now.
        .onAppear { model.wakeSession?.reloadWake(model.preferences.wakeWord) }
    }

    private func card(status: WakeStatus?, usesServer: Bool) -> some View {
        WakeSettingsCard(settings: binding, status: status, languages: languages, listed: listed,
                         usesServer: usesServer, play: { WakeChime.play() })
            .task {
                let found = await Task.detached { AppleWakeRecognizer.onDeviceLanguages() }.value
                languages = found.identifiers
                listed = found.listed
            }
    }

    private var binding: Binding<WakeSettings> {
        Binding(
            get: { model.preferences.wakeWord },
            set: { next in
                let turnedOn = next.enabled && !model.preferences.wakeWord.enabled
                model.preferences.wakeWord = next
                if turnedOn { askForGrants() }
            })
    }

    /// Turning the switch on is the one moment that may ask; the listener itself only rests without the grants.
    private func askForGrants() {
        guard model.wakeSession != nil else { return }
        let kind: PermissionKind? = !CompanionSpeechRecognizer.micAuthorized()
            ? .microphone
            : (!CompanionSpeechRecognizer.speechAuthorized() ? .speechRecognition : nil)
        guard let kind else { return }
        let reason = "The wake word listens for your phrase on this Mac. What it hears while it waits is not kept or sent."
        PermissionCenter.shared.require(PermissionNeed(kind, reason: reason, onGranted: {
            model.wakeSession?.reloadWake(model.preferences.wakeWord)
            askForGrants()
        }))
    }

    private struct Observed<Content: View>: View {
        @ObservedObject var session: FlowSession
        @ViewBuilder var content: (FlowSession) -> Content

        var body: some View { content(session) }
    }
}
