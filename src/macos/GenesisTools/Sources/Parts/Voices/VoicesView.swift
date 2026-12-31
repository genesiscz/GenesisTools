import SwiftUI

/// The Voices window: the learned voices at the left, and at the right one of them, a new one, or the services.
struct VoicesView: View {
    @Bindable var model: VoicesModel

    var body: some View {
        let _ = RenderProbe.hit("voices.root")
        NavigationSplitView {
            VoicesSidebar(model: model).navigationSplitViewColumnWidth(min: 190, ideal: 220, max: 300)
        } detail: {
            detail.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .navigationSplitViewStyle(.balanced)
    }

    @ViewBuilder private var detail: some View {
        if let failure = model.loadFailure {
            FailureInline(failure, identifier: "voices.failure") { Task { await model.read() } }
        } else if let state = model.state {
            switch model.place {
            case .voice: if let voice = model.voice { VoicePage(model: model, state: state, voice: voice).id(voice.id) }
            case .settings: VoiceServicesPage(model: model, state: state)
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
                            Text(verbatim: "\(voice.language), \(voice.way)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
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
                Label("Services and files", systemImage: "gearshape").tag(VoicesModel.Place.settings)
            }
        }
        .listStyle(.sidebar)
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
            Section { listen } header: { Text("Listen") }
            Section {
                ForEach(state.profiles) { profile in ProfileRow(model: model, voice: voice, profile: profile) }
            } header: {
                Text("Speaks for")
            } footer: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("These are the profiles of tools say. To use it once in a terminal:")
                    HStack(spacing: 4) {
                        Text(verbatim: command).monospaced().lineLimit(1).truncationMode(.middle).textSelection(.enabled)
                        IconButton(systemName: "doc.on.doc", tooltip: "Copy the command") { Clipboard.copy(command, what: "command") }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            Section {
                HStack {
                    Text(verbatim: "Learned by \(voice.learner). \(voice.heldAt.map { "It is held at \($0)." } ?? "It is only on this Mac.")").foregroundStyle(.secondary)
                    Spacer()
                    Button("Forget this voice…") { asksToForget = true }.buttonStyle(.kit(.tinted, hue: .danger)).disabled(model.isBusy)
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle(voice.name)
        .navigationSubtitle("\(voice.language), \(voice.way)")
        .confirmationDialog("Forget \(voice.name)?", isPresented: $asksToForget) {
            Button("Forget it", role: .destructive) { Task { await model.forget(voice) } }
        } message: {
            Text(verbatim: "\(voice.heldAt.map { "It is deleted at \($0) too." } ?? "It is deleted from this Mac.") That cannot be undone. Each profile that speaks with it gets its earlier voice back. Sounds that were made with it stay.")
        }
    }

    private var command: String { state.command(for: voice) }

    @ViewBuilder private var listen: some View {
        if voice.canListen {
            TextField("Sentence", text: $model.sentence, axis: .vertical).lineLimit(2...5).labelsHidden().accessibilityLabel("The sentence that the voice says")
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

// MARK: - Services and files

private struct VoiceServicesPage: View {
    let model: VoicesModel
    let state: VoicesState
    @State private var asksToRemove = false

    var body: some View {
        let _ = RenderProbe.hit("voices.services")
        Form {
            Section {
                ForEach(state.services) { service in
                    Toggle(isOn: Binding(get: { service.on }, set: { on in Task { await model.set(service, on: on) } })) {
                        Text(verbatim: "Learn a voice at \(service.title)")
                        Text(verbatim: service.why ?? "The recording is sent to \(service.site). Each voice still waits for your yes.")
                    }
                    .toggleStyle(.switch)
                    .disabled(model.isBusy || (!service.on && service.why != nil))
                }
            } header: {
                Text("Services")
            } footer: {
                Text("Without a service every voice is learned on this Mac, and the recording never leaves it.").frame(maxWidth: .infinity, alignment: .leading)
            }
            Section {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Files that only learn a voice")
                        Text(verbatim: state.learningFiles.map { "\($0.size) on this Mac. The next voice loads them again." } ?? "None are on this Mac.").font(.callout).foregroundStyle(.secondary)
                    }
                    Spacer()
                    if state.learningFiles != nil {
                        Button("Remove…") { asksToRemove = true }.buttonStyle(.kit(.soft)).disabled(model.isBusy || model.learning != nil)
                    }
                }
                if let note = model.voiceNote { VoiceNoteLine(note: note) }
            } header: {
                Text("Files")
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Services and files")
        .navigationSubtitle("")
        .confirmationDialog("Remove the files that learn a voice?", isPresented: $asksToRemove) {
            Button("Remove them", role: .destructive) { Task { await model.removeLearningFiles() } }
        } message: {
            Text("The voices that you have stay and speak.")
        }
    }
}
