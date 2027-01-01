import GenesisKit
import SwiftUI

/// The sentence of a copy that speaks on a rented GPU, its state and its two buttons. Drawing it asks nothing of the GPU.
struct RentedListen: View {
    @Bindable var model: VoicesModel
    let state: VoicesState
    let voice: VoicesState.Voice
    let rented: VoicesState.Rented

    private var starting: VoicesState.Learning? { model.waking?.name == voice.id ? model.waking : nil }
    private var isBusy: Bool { model.playingRented == voice.id }
    private var isPlaying: Bool { model.player.playing == voice.id }

    var body: some View {
        let _ = RenderProbe.hit("voices.rented")
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: starting?.words ?? rented.words).accessibilityIdentifier("voices.rented.state")
            if starting == nil { Text(verbatim: Self.playWords(rented)).font(.callout).foregroundStyle(.secondary) }
        }
        .fixedSize(horizontal: false, vertical: true)
        if let starting {
            if let share = starting.share { ProgressView(value: share) } else { ProgressView().controlSize(.small) }
        }
        TextField("Sentence", text: $model.sentence, axis: .vertical).lineLimit(2...8).labelsHidden().accessibilityLabel("The sentence that the voice says")
        HStack {
            Picker("Language", selection: Binding(get: { model.spokenLanguage }, set: { model.speak(in: $0) })) {
                ForEach(state.reading, id: \.language) { Text(verbatim: $0.title).tag($0.language) }
            }
            .labelsHidden().fixedSize().accessibilityLabel("The language of the sentence")
            Spacer()
            if isBusy {
                Button("Stop") { Task { await model.stopRented() } }.accessibilityIdentifier("voices.rented.stop")
            }
            if let wake = rented.wake, rented.canWake {
                Button("Wake and play (\(wake.words))") { Task { await model.playRented(voice, wake: true) } }
                    .disabled(isBusy)
                    .accessibilityIdentifier("voices.rented.wake")
            }
            Button { Task { await model.playRented(voice, wake: false) } } label: {
                Label(isPlaying ? "Stop" : "Play", systemImage: isPlaying ? "stop.fill" : "play.fill").frame(minWidth: 64)
            }
            .buttonStyle(.kit(.primary, hue: .play)).disabled(isBusy)
            .accessibilityIdentifier("voices.rented.play")
        }
        if let note = model.voiceNote { VoiceNoteLine(note: note) }
    }

    /// What "Play" does now, said before the press.
    static func playWords(_ rented: VoicesState.Rented) -> String {
        let standIn = rented.standIn ?? "macOS"
        switch rented.state {
        case "awake": return "Play speaks with the rented GPU."
        case "asleep": return "The GPU sleeps, so Play speaks now with \(standIn) on this Mac."
        case "limit": return "Play speaks with \(standIn) on this Mac. Change the limit in Settings, AI accounts."
        case "starts": return "Play speaks with \(standIn) on this Mac until the GPU is awake."
        default: return "Play speaks with \(standIn) on this Mac. Set up the rented GPU in Settings, AI accounts."
        }
    }
}

/// Asks before a voice is copied: its name, what leaves this Mac, and what a start costs.
struct GpuCopySheet: View {
    @Bindable var model: VoicesModel
    /// What the sheet held when it opened; the model's own is newer.
    let sheet: VoicesModel.CopySheet

    private var now: VoicesModel.CopySheet { model.copySheet ?? sheet }

    var body: some View {
        let _ = RenderProbe.hit("voices.copySheet")
        VStack(alignment: .leading, spacing: 12) {
            Text("Make a copy for a rented GPU").font(.headline)
            if let plan = now.plan {
                LabeledContent("Name") {
                    TextField("Name", text: Binding(get: { now.name }, set: { model.copySheet?.name = $0 }))
                        .labelsHidden().accessibilityLabel("The name of the copy").accessibilityIdentifier("voices.copy.name")
                }
                Text(verbatim: plan.question).fixedSize(horizontal: false, vertical: true)
                Text(verbatim: "\(plan.company) (\(plan.site)). Nothing is sent now: the codes go with each sentence that is spoken there.")
                    .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                Text(verbatim: plan.money).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            } else if now.note == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Looking at the voice…").foregroundStyle(.secondary)
                }
            }
            if let note = now.note { VoiceNoteLine(note: note) }
            HStack {
                Spacer()
                Button("Cancel", role: .cancel) { model.copySheet = nil }.keyboardShortcut(.cancelAction)
                Button("Make the copy") { Task { await model.makeCopy() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(now.plan == nil || now.isMaking || now.name.trimmingCharacters(in: .whitespaces).isEmpty)
                    .accessibilityIdentifier("voices.copy.make")
            }
        }
        .padding(20)
        .frame(width: 440)
    }
}
