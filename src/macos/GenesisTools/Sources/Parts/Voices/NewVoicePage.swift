import SwiftUI
import UniformTypeIdentifiers

/// A new voice: read the text aloud, name it, say whose voice it is, choose the ways.
struct NewVoicePage: View {
    @Bindable var model: VoicesModel
    let state: VoicesState
    @State private var isOver = false

    private var isWorking: Bool { model.learning != nil }

    var body: some View {
        let _ = RenderProbe.hit("voices.new")
        Form {
            Section {
                Picker("Language", selection: $model.language) {
                    ForEach(state.reading, id: \.language) { Text(verbatim: $0.title).tag($0.language) }
                }
                .pickerStyle(.segmented)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(state.reading(in: model.language)?.lines ?? [], id: \.self) { Text(verbatim: $0).fixedSize(horizontal: false, vertical: true) }
                }
                .font(.title3)
                .lineSpacing(3)
                .textSelection(.enabled)
                .padding(.vertical, 4)
                .accessibilityElement(children: .combine)
                RecordingRow(model: model, state: state)
                if case .recorded = model.take {
                    Toggle("I read the sentences above", isOn: $model.readAloud).toggleStyle(.checkbox)
                }
            } header: {
                Text("Read this aloud")
            } footer: {
                Text(verbatim: "\(Int(state.speech.enough)) to \(Int(state.speech.atMost)) seconds in a quiet room, without music. You can drop a recording on this window too. The recording is kept under Recordings, where you can remove it.")
                    .footerWords()
            }
            if model.showsMeetings { MeetingsSection(model: model) }
            // What has no answer yet stands before the ways, which have one: so it is seen without a scroll.
            Section("The voice") {
                TextField("Name", text: $model.name, prompt: Text("Name of the voice"))
                Picker("Whose voice it is", selection: $model.consent) {
                    ForEach(VoiceConsent.allCases) { Text(verbatim: $0.title).tag(VoiceConsent?.some($0)) }
                }
                .pickerStyle(.radioGroup)
            }
            let learners = state.learners
            ForEach(learners) { learner in
                Section {
                    LearnerRow(model: model, learner: learner)
                    ForEach(learner.ways) { way in WayRowView(model: model, way: way) }
                } header: {
                    if learner.id == learners.first?.id { Text("Who learns it, and how") }
                }
            }
        }
        .formStyle(.grouped)
        .disabled(isWorking)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let ask = model.sendAsk, ask.after == .make, let question = ask.questions.first {
                SendCard(model: model, question: question).padding(.horizontal, 20).padding(.vertical, 12).background(.bar)
                    .overlay(alignment: .top) { Divider() }
            } else {
                MakeBar(model: model)
            }
        }
        .overlay { if isOver { RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Color.accentColor, lineWidth: 2).padding(6).allowsHitTesting(false) } }
        .dropDestination(for: URL.self) { urls, _ in
            guard let file = urls.first(where: \.isFileURL), !isWorking else { return false }
            model.take(file: file)
            return true
        } isTargeted: { isOver = $0 && !isWorking }
        .navigationTitle("New voice")
        .navigationSubtitle("")
    }
}

/// Record, stop, hear it, or take a file.
private struct RecordingRow: View {
    let model: VoicesModel
    let state: VoicesState
    @State private var choosesFile = false

    var body: some View {
        let _ = RenderProbe.hit("voices.recording")
        HStack(spacing: 12) {
            if model.recorder.isRecording {
                Button { Task { await model.endRecording() } } label: { Label("Stop", systemImage: "stop.fill").frame(minWidth: 64) }
                    .buttonStyle(.kit(.primary, hue: .danger))
                RecordingMeter(meter: model.recorder.meter, speech: state.speech)
                Spacer(minLength: 0)
            } else if let take = model.take {
                Button { model.playTake() } label: {
                    Label(isPlaying ? "Stop" : "Play", systemImage: isPlaying ? "stop.fill" : "play.fill").frame(minWidth: 64)
                }
                .buttonStyle(.kit(.tinted, hue: .play))
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: title(of: take)).lineLimit(1).truncationMode(.middle)
                    if let seconds = take.seconds { Text(verbatim: Self.clock(seconds)).font(.callout).monospacedDigit().foregroundStyle(.secondary) }
                }
                Spacer(minLength: 0)
                Button("Record again") { Task { await model.record() } }.buttonStyle(.kit(.soft)).fixedSize()
                IconButton(systemName: "xmark", tooltip: "Throw this recording away") { model.dropTake() }
            } else {
                Button { Task { await model.record() } } label: { Label("Record", systemImage: "mic.fill").frame(minWidth: 64) }
                    .buttonStyle(.kit(.primary, hue: .danger))
                MicrophoneMenu(model: model)
                Spacer(minLength: 0)
                Button("Choose a recording…") { choosesFile = true }.buttonStyle(.kit(.soft)).fixedSize()
                Button("From your meetings…") { Task { await model.showMeetings() } }.buttonStyle(.kit(.soft)).fixedSize()
            }
        }
        .frame(height: 38)
        .fileImporter(isPresented: $choosesFile, allowedContentTypes: [.audio, .movie]) { if case .success(let file) = $0 { model.take(file: file) } }
    }

    private var isPlaying: Bool { model.player.playing == VoicesModel.takeName }

    private func title(of take: VoicesModel.Take) -> String {
        switch take {
        case .recorded: "Your recording"
        case .file(let file, _): file.lastPathComponent
        case .library(let recording): "\(recording.from), \(recording.person)"
        }
    }

    static func clock(_ seconds: Double) -> String { String(format: "%d:%02d", Int(seconds) / 60, Int(seconds) % 60) }
}

/// Your voice out of the meetings: what is there, who is closed, and the one key that takes it.
private struct MeetingsSection: View {
    let model: VoicesModel

    var body: some View {
        let _ = RenderProbe.hit("voices.meetings")
        Section {
            if let meetings = model.meetings {
                if let problem = meetings.problem { Text(verbatim: problem).foregroundStyle(.secondary) }
                ForEach(meetings.people) { person in
                    LabeledContent {
                        Text(verbatim: "\(Plural.count(person.samples, "sample")), \(RecordingClock.text(person.seconds))").monospacedDigit()
                    } label: {
                        Text(verbatim: person.owner ? "\(person.name) (you)" : person.name)
                        if let closed = person.closed { Text(verbatim: closed) }
                    }
                    .foregroundStyle(person.owner ? .primary : .secondary)
                }
                HStack {
                    if model.isCollecting { Text("It reads the meetings…").font(.callout).foregroundStyle(.secondary) }
                    Spacer()
                    Button("Take your voice from the meetings") { Task { await model.collectFromMeetings() } }
                        .buttonStyle(.kit(.soft)).fixedSize().disabled(model.isCollecting || meetings.own == nil)
                }
            } else {
                PulsingDots(color: .secondary).accessibilityLabel("The meetings are read")
            }
        } header: {
            Text("From your meetings")
        } footer: {
            Text("Only your own confirmed voice is taken, up to 3 minutes, and kept under Recordings. Play it above. It goes to a service only after your yes.")
                .footerWords()
        }
    }
}

/// The only view that reads the level and the clock, which change many times a second.
private struct RecordingMeter: View {
    let meter: VoiceRecorder.Meter
    let speech: VoicesState.Speech
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("voices.meter")
        HStack(spacing: 12) {
            VoiceLevelBars(level: meter.level, tint: KitHue.danger.ink, reduceMotion: reduceMotion)
            Text(verbatim: "\(RecordingRow.clock(meter.seconds)) of \(RecordingRow.clock(speech.atMost))").monospacedDigit()
            Text(verbatim: meter.seconds >= speech.enough ? "That is enough. Go on, or stop." : "Read on").foregroundStyle(.secondary)
        }
    }
}

private struct MicrophoneMenu: View {
    let model: VoicesModel

    var body: some View {
        let _ = RenderProbe.hit("voices.microphone")
        // The list is read when the menu opens, so a microphone that he just put in is there.
        MenuButton(style: .genHoverPlain(), items: {
            let all = AudioDevices.inputs()
            return [.action("The microphone of this Mac", checked: model.microphone == nil) { model.microphone = nil }, .divider]
                + all.map { device in .action(device.name, checked: model.microphone == device.uid) { model.microphone = device.uid } }
        }) {
            HStack(spacing: 4) {
                Text(verbatim: name).lineLimit(1)
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .foregroundStyle(.secondary)
        }
        .instantTooltip("The microphone that records")
        .task(id: model.microphone) {
            guard let uid = model.microphone else { return name = "Microphone of this Mac" }
            name = AudioDevices.inputs().first { $0.uid == uid }?.name ?? "Microphone of this Mac"
        }
    }

    @State private var name = "Microphone of this Mac"
}

/// Who learns the voice and where the recording goes, above its ways. A service that is off can be turned on here.
private struct LearnerRow: View {
    let model: VoicesModel
    let learner: VoicesState.Learner

    var body: some View {
        let _ = RenderProbe.hit("voices.learner")
        HStack(spacing: 10) {
            Image(systemName: learner.site == nil ? "laptopcomputer" : "network").foregroundStyle(.secondary).frame(width: 20).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: learner.title).fontWeight(.medium)
                Text(verbatim: words).font(.callout).foregroundStyle(.secondary)
            }
            Spacer(minLength: 0)
            if learner.site == nil {
                // lint-rules-ignore: short list (2 rows)
                IconButton(systemName: "info.circle", tooltip: "What this model is, and its files") { model.go(.settings) }
            }
            if let service = learner.service, !service.on {
                // lint-rules-ignore: short list (2 rows)
                Button("Turn on") { Task { await model.set(service, on: true) } }
                    .buttonStyle(.kit(.soft)).fixedSize().disabled(model.isBusy || service.why != nil)
            }
        }
    }

    private var words: String {
        guard let site = learner.site else { return "On this Mac. The recording does not leave it." }
        guard let service = learner.service, !service.on else { return "A service. The recording is sent to \(site)." }
        return service.why ?? "Off. The recording would be sent to \(site), and each sentence costs money there."
    }
}

private struct WayRowView: View {
    let model: VoicesModel
    let way: VoicesState.WayRow

    var body: some View {
        let _ = RenderProbe.hit("voices.way")
        Toggle(isOn: Binding(get: { model.ways.contains(way.id) }, set: { model.choose(way.id, on: $0) })) {
            Text(verbatim: way.title)
            if let words { Text(verbatim: words) }
        }
        .toggleStyle(.checkbox)
        .disabled(way.why != nil)
    }

    private var words: String? {
        if let why = way.why { return why }
        let parts = [way.sendsTo.map { "The recording is sent to \($0)." }, way.missing.map { "Loads \($0.size) first." }, way.note]
        let said = parts.compactMap(\.self).joined(separator: " ")
        return said.isEmpty ? nil : said
    }
}

/// What is still missing, or how far it is, and the one key of the page.
private struct MakeBar: View {
    let model: VoicesModel

    var body: some View {
        let _ = RenderProbe.hit("voices.makeBar")
        HStack(spacing: 14) {
            if let learning = model.learning {
                VStack(alignment: .leading, spacing: 4) {
                    Text(verbatim: "\(learning.name): \(learning.words)").font(.callout).monospacedDigit().lineLimit(1)
                    ProgressView(value: learning.share).progressViewStyle(.linear).controlSize(.small)
                }
                Button(model.isStopping ? "Stops…" : "Stop") { Task { await model.stopMaking() } }.buttonStyle(.kit(.soft)).disabled(model.isStopping)
            } else {
                if let note = model.newNote { VoiceNoteLine(note: note).lineLimit(3) } else if let needs = model.stillNeeds { Text(verbatim: needs).font(.callout).foregroundStyle(.secondary) }
                Spacer(minLength: 0)
                Button(model.makeTitle) { Task { await model.make() } }
                    .buttonStyle(.kit(.primary, hue: .play)).keyboardShortcut(.defaultAction).fixedSize().disabled(model.stillNeeds != nil)
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 8)
        .frame(minHeight: 52)
        .background(.bar)
        .overlay(alignment: .top) { Divider() }
    }
}
