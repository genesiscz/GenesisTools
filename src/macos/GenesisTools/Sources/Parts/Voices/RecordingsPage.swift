import SwiftUI

/// The library of spoken recordings: hear one, learn a voice from it again, or take it away.
struct RecordingsPage: View {
    @Bindable var model: VoicesModel
    let state: VoicesState
    @State private var asksToRemove: VoicesState.Recording?

    var body: some View {
        let _ = RenderProbe.hit("voices.recordings")
        Form {
            if let note = model.voiceNote { VoiceNoteLine(note: note) }
            if state.recordings.isEmpty {
                Text("No recording yet. Each recording that a voice is learned from is kept here.").foregroundStyle(.secondary)
            }
            ForEach(state.recordings) { recording in
                Section {
                    RecordingEntry(model: model, recording: recording) { asksToRemove = recording }
                }
            }
            ForEach(state.voiceSends) { voice in
                Section("\(voice.name), older than the library") {
                    ForEach(voice.sends, id: \.site) { SendRow(model: model, send: $0, subject: "voice", id: voice.voiceId) }
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Recordings")
        .navigationSubtitle("")
        .confirmationDialog(
            "Remove this recording of \(asksToRemove?.person ?? "")?",
            isPresented: Binding(get: { asksToRemove != nil }, set: { if !$0 { asksToRemove = nil } }),
            presenting: asksToRemove
        ) { recording in
            Button("Remove it", role: .destructive) { Task { await model.remove(recording) } }
        } message: { _ in
            Text("It goes to the trash, so it can be undone for a while. The voices that were learned from it stay.")
        }
    }
}

private struct RecordingEntry: View {
    let model: VoicesModel
    let recording: VoicesState.Recording
    let remove: () -> Void

    var body: some View {
        let _ = RenderProbe.hit("voices.recordingEntry")
        HStack(spacing: 12) {
            // lint-rules-ignore: short list (<10 rows: one for each recording that a person made)
            Button { model.play(recording) } label: {
                Label(isPlaying ? "Stop" : "Play", systemImage: isPlaying ? "stop.fill" : "play.fill").frame(minWidth: 64)
            }
            .buttonStyle(.kit(.tinted, hue: .play))
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: recording.person).fontWeight(.medium).lineLimit(1)
                Text(verbatim: details).font(.callout).monospacedDigit().foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer(minLength: 0)
        }
        Text(verbatim: recording.text.isEmpty ? "Nobody knows what is said in it." : recording.text)
            .font(.callout)
            .foregroundStyle(recording.text.isEmpty ? .secondary : .primary)
            .lineLimit(3)
            .textSelection(.enabled)
        ForEach(recording.sends, id: \.site) { SendRow(model: model, send: $0, subject: "recording", id: recording.id) }
        HStack {
            if recording.fromMeetings { Text("Holds lines of meetings.").font(.callout).foregroundStyle(.secondary) }
            Spacer()
            Button("Remove…", action: remove).buttonStyle(.kit(.tinted, hue: .danger)).fixedSize().disabled(model.isBusy)
            Button("Learn a voice from it") { model.learn(from: recording) }.buttonStyle(.kit(.soft)).fixedSize().disabled(model.isMaking)
        }
    }

    private var isPlaying: Bool { model.player.playing == recording.id }

    private var details: String {
        let parts = [Self.day(recording.recordedAt), RecordingClock.text(recording.seconds), recording.from, recording.language]
        return parts.joined(separator: " · ")
    }

    fileprivate static func day(_ written: String) -> String {
        let format = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        guard let date = try? format.parse(written) else { return written }
        // The app speaks English: the day of a Czech Mac gave "30. 12. 2026 at 17:18".
        return date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened, locale: Locale(identifier: "en_GB")))
    }
}

/// One yes that stands, and the key that takes it back.
private struct SendRow: View {
    let model: VoicesModel
    let send: VoicesState.Send
    let subject: String
    let id: String

    var body: some View {
        let _ = RenderProbe.hit("voices.sendRow")
        HStack {
            Text(verbatim: "May go to \(send.site), since \(RecordingEntry.day(send.at))").font(.callout).help("Account: \(send.account)")
            Spacer()
            Button("Take back") { Task { await model.takeBack(send, subject: subject, id: id) } }
                .buttonStyle(.kit(.soft)).fixedSize().disabled(model.isBusy)
        }
    }
}

/// Minutes and seconds, as "2:05".
enum RecordingClock {
    static func text(_ seconds: Double) -> String { String(format: "%d:%02d", Int(seconds) / 60, Int(seconds) % 60) }
}
