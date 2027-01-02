import SwiftUI

/// The Voices window: the learned voices at the left, and at the right one of them, a new one, or the models and services.
struct VoicesView: View {
    @Bindable var model: VoicesModel

    private static let sidebarWidth: CGFloat = 300
    private static let pageWidth = VoicesWindow.minimumSize.width - sidebarWidth

    var body: some View {
        let _ = RenderProbe.hit("voices.root")
        NavigationSplitView {
            VoicesSidebar(model: model).navigationSplitViewColumnWidth(min: 190, ideal: 220, max: Self.sidebarWidth)
        } detail: {
            // The split view asks how small this column can be. Without a least width a long sentence wrapped letter by letter there,
            // and the whole window content became as tall as that: the list at the left and the sentence were out of sight.
            detail.frame(minWidth: Self.pageWidth, maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationSplitViewStyle(.balanced)
    }

    @ViewBuilder private var detail: some View {
        if let failure = model.loadFailure {
            FailureInline(failure, identifier: "voices.failure") { Task { await model.read() } }
        } else if let state = model.state {
            switch model.place {
            case .voice: if let voice = model.voice { VoicePage(model: model, state: state, voice: voice).id(voice.id) }
            case .recordings: RecordingsPage(model: model, state: state)
            case .settings: ModelsPage(model: model, state: state)
            case .new, nil: NewVoicePage(model: model, state: state)
            }
        } else {
            PulsingDots(color: .secondary).accessibilityLabel("The voices load")
        }
    }
}

private struct VoicesSidebar: View {
    @Bindable var model: VoicesModel

    var body: some View {
        let _ = RenderProbe.hit("voices.sidebar")
        List(selection: Binding(get: { model.place }, set: { if let next = $0 { model.go(next) } })) {
            if let voices = model.state?.voices, !voices.isEmpty {
                Section("Voices") {
                    ForEach(voices) { voice in
                        VStack(alignment: .leading, spacing: 1) {
                            Text(verbatim: voice.name).lineLimit(1)
                            if let other = voice.rented?.otherAccount {
                                Text(verbatim: "\(other).").font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
                            } else {
                                Text(verbatim: voice.rented.map { "\(voice.language), rented GPU: \($0.shortWords)" } ?? "\(voice.language), \(voice.way)")
                                    .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                            }
                        }
                        .padding(.vertical, 2)
                        .tag(VoicesModel.Place.voice(voice.id))
                        .accessibilityElement(children: .combine)
                    }
                }
            }
            Section {
                HStack {
                    Label("New voice", systemImage: "plus")
                    Spacer(minLength: 0)
                    if model.learning != nil { PulsingDots(color: .secondary).accessibilityLabel("A voice is being made") }
                }
                .tag(VoicesModel.Place.new)
                Label("Recordings", systemImage: "waveform").tag(VoicesModel.Place.recordings)
                HStack {
                    Label("Models and services", systemImage: "gearshape")
                    Spacer(minLength: 0)
                    if model.loading != nil { PulsingDots(color: .secondary).accessibilityLabel("A part of a model is being loaded") }
                }
                .tag(VoicesModel.Place.settings)
            }
        }
        .listStyle(.sidebar)
    }
}

extension View {
    /// Words under a section. A grouped form puts a second line at the right edge unless it is told not to.
    func footerWords() -> some View { multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading) }
}

/// The question before something goes to a service: what goes, to whom, and two keys.
struct SendCard: View {
    let model: VoicesModel
    let question: SendQuestion

    var body: some View {
        let _ = RenderProbe.hit("voices.send")
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: question.title).font(.headline)
            Text(verbatim: question.text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            HStack {
                Spacer()
                Button(question.decline) { model.keepItHere() }.buttonStyle(.kit(.soft)).fixedSize()
                    .accessibilityIdentifier("voices.send.keep")
                Button(question.confirm) { Task { await model.sendIt() } }.buttonStyle(.kit(.primary, hue: .play)).fixedSize()
                    .accessibilityIdentifier("voices.send.confirm")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// One sentence under a part of a page.
struct VoiceNoteLine: View {
    let note: VoicesModel.Note

    var body: some View {
        let _ = RenderProbe.hit("voices.note")
        if let failure = note.failure {
            FailureInline(failure, form: .compact, identifier: "voices.note")
        } else {
            Label {
                Text(verbatim: note.words).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
            } icon: {
                Image(systemName: note.isProblem ? "exclamationmark.triangle.fill" : "info.circle").foregroundStyle(note.isProblem ? AnyShapeStyle(KitHue.danger.ink) : AnyShapeStyle(.secondary))
            }
            .font(.callout)
            .accessibilityIdentifier("voices.note")
        }
    }
}

// MARK: - One voice

private struct VoicePage: View {
    @Bindable var model: VoicesModel
    let state: VoicesState
    let voice: VoicesState.Voice
    @State private var asksToForget = false

    var body: some View {
        let _ = RenderProbe.hit("voices.voice")
        Form {
            Section {
                if let rented = voice.rented { RentedListen(model: model, state: state, voice: voice, rented: rented) } else { listen }
            } header: { Text("Listen") }
            if let ask = model.sendAsk, case .play(voice.id, _) = ask.after, let question = ask.questions.first {
                Section { SendCard(model: model, question: question) }
            }
            if voice.canCopy {
                Section {
                    HStack {
                        Button("Make a copy for a rented GPU…") { Task { await model.askCopy(voice) } }
                            .disabled(model.asksCopy != nil)
                            .accessibilityIdentifier("voices.copyToGpu")
                        Spacer()
                        if model.asksCopy == voice.id { Text("Looking at the voice…").font(.callout).foregroundStyle(.secondary) }
                    }
                    if let note = model.copyNote { VoiceNoteLine(note: note) }
                } footer: {
                    Text("The copy speaks on a fast graphics card that a company rents by the second. You see what leaves this Mac before it is made.")
                        .footerWords()
                }
            }
            Section {
                ForEach(state.profiles) { profile in ProfileRow(model: model, voice: voice, profile: profile) }
            } header: {
                Text("Speaks for")
            } footer: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(voice.rented == nil ? "These are the profiles of tools say. To use it once in a terminal:" : "These are the profiles of tools say. A message never starts the GPU by itself. To use it once in a terminal, with --wake to start the GPU:")
                    HStack(spacing: 4) {
                        Text(verbatim: command).monospaced().lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                        IconButton(systemName: "doc.on.doc", tooltip: "Copy the command") { Clipboard.copy(command, what: "command") }
                    }
                }
                .footerWords()
            }
            Section {
                HStack {
                    Text(verbatim: voice.rented.map { "A copy for the rented GPU at \($0.company). Its codes stay on this Mac and go there with each sentence." }
                        ?? "Learned by \(voice.learner). \(voice.heldAt.map { "It is held at \($0)." } ?? "It is only on this Mac.")").foregroundStyle(.secondary)
                    Spacer()
                    Button("Forget this voice…") { asksToForget = true }.buttonStyle(.kit(.tinted, hue: .danger)).disabled(model.isBusy)
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle(voice.name)
        .navigationSubtitle("\(voice.language), \(voice.way)")
        .sheet(item: $model.copySheet) { sheet in GpuCopySheet(model: model, sheet: sheet) }
        .confirmationDialog("Forget \(voice.name)?", isPresented: $asksToForget) {
            Button("Forget it", role: .destructive) { Task { await model.forget(voice) } }
        } message: {
            Text(verbatim: "\(voice.rented != nil ? "Only the copy on this Mac goes, to the trash. Nothing of it is kept at the company." : voice.heldAt.map { "It is deleted at \($0) too, and that cannot be undone." } ?? "It goes to the trash, so it can be undone for a while.") Each profile that speaks with it gets its earlier voice back. Sounds that were made with it stay. Its recording stays under Recordings, where you can remove it.")
        }
    }

    private var command: String { state.command(for: voice) }

    @FocusState private var isTyping: Bool

    @ViewBuilder private var listen: some View {
        if voice.canListen {
            TextField("Sentence", text: $model.sentence, axis: .vertical).lineLimit(2...8).labelsHidden().accessibilityLabel("The sentence that the voice says").focused($isTyping)
            CueBar(cues: model.cues, text: $model.sentence) { isTyping = true }.buttonStyle(.kit(.soft))
            if let failure = model.cuesFailure {
                FailureInline(failure, form: .compact, identifier: "voices.cues") { Task { await model.readCuesAgain() } }
            }
            HStack {
                Picker("Language", selection: Binding(get: { model.spokenLanguage }, set: { model.speak(in: $0) })) {
                    ForEach(state.reading, id: \.language) { Text(verbatim: $0.title).tag($0.language) }
                }
                .labelsHidden().fixedSize().accessibilityLabel("The language of the sentence")
                Spacer()
                if model.isSpeaking { Text("It speaks the sentence…").font(.callout).foregroundStyle(.secondary) }
                Button { Task { await model.listen() } } label: {
                    Label(isPlaying ? "Stop" : "Listen", systemImage: isPlaying ? "stop.fill" : "play.fill").frame(minWidth: 64)
                }
                .buttonStyle(.kit(.primary, hue: .play)).disabled(model.isSpeaking)
            }
        } else {
            Text(verbatim: voice.problem ?? "Each sentence of this voice costs money at \(voice.heldAt ?? "the service"), so it is not played here.").foregroundStyle(.secondary)
        }
        if let note = model.voiceNote { VoiceNoteLine(note: note) }
    }

    private var isPlaying: Bool { model.player.playing == voice.id }
}

private struct ProfileRow: View {
    let model: VoicesModel
    let voice: VoicesState.Voice
    let profile: VoicesState.Profile

    /// A profile that has no voice of its own follows the default one, so there is nothing here to turn off.
    private var isInherited: Bool { profile.asDefault && profile.voiceId == voice.id }

    var body: some View {
        let _ = RenderProbe.hit("voices.profile")
        Toggle(isOn: Binding(get: { profile.voiceId == voice.id }, set: { on in Task { await model.use(voice, for: profile, on: on) } })) {
            Text(verbatim: profile.isDefault ? "Every other tool" : profile.app)
            Text(verbatim: words)
        }
        .toggleStyle(.switch)
        .disabled(isInherited || model.busyProfiles.contains(profile.app) || voice.problem != nil)
    }

    private var words: String {
        if isInherited { return "As every other tool" }
        return profile.voiceId == voice.id ? "Speaks with this voice" : "Speaks with \(profile.speaksWith)"
    }
}
