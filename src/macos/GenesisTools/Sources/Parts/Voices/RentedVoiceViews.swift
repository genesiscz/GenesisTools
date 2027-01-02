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
            if starting == nil {
                Text(verbatim: Self.playWords(rented)).font(.callout).foregroundStyle(.secondary)
                if let step = Self.settingsStep(rented) {
                    Button(step) { FeatureSettingsLaunch.open(pageID: UsageSettingsPages.accountsPageID) }
                        .controlSize(.small).padding(.top, 4)
                        .instantTooltip("Opens Settings, AI accounts")
                        .accessibilityIdentifier("voices.rented.settings")
                }
            }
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
        if let other = rented.otherAccount { return "\(other). Play speaks with \(standIn) on this Mac." }
        switch rented.state {
        case "awake": return "Play speaks with the rented GPU."
        case "asleep": return "The GPU sleeps, so Play speaks now with \(standIn) on this Mac."
        case "starts": return "Play speaks with \(standIn) on this Mac until the GPU is awake."
        default: return "Play speaks with \(standIn) on this Mac."
        }
    }

    /// What only the settings can change, as the words of the button that goes there.
    static func settingsStep(_ rented: VoicesState.Rented) -> String? {
        guard rented.otherAccount == nil else { return nil }
        switch rented.state {
        case "limit": return "Change the limit…"
        case "not-set-up": return "Set up the rented GPU…"
        default: return nil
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
            LabeledContent("Name") {
                TextField("Name", text: Binding(get: { now.name }, set: { model.copySheet?.name = $0 }))
                    .labelsHidden().accessibilityLabel("The name of the copy").accessibilityIdentifier("voices.copy.name")
            }
            Text(verbatim: sheet.plan.send?.text ?? sheet.plan.question).fixedSize(horizontal: false, vertical: true)
            Text(verbatim: "\(sheet.plan.company) (\(sheet.plan.site)). Nothing is sent now: the codes go with each sentence that is spoken there.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            Text(verbatim: sheet.plan.money).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if let note = now.note { VoiceNoteLine(note: note) }
            HStack {
                Spacer()
                Button(sheet.plan.send?.decline ?? "Cancel", role: .cancel) { model.copySheet = nil }.keyboardShortcut(.cancelAction)
                Button(sheet.plan.send?.confirm ?? "Make the copy") { Task { await model.makeCopy() } }
                    .buttonStyle(.borderedProminent)
                    .disabled(now.isMaking || now.name.trimmingCharacters(in: .whitespaces).isEmpty)
                    .accessibilityIdentifier("voices.copy.make")
            }
        }
        .padding(20)
        .frame(width: 440)
    }
}
