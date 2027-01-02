import SwiftUI

/// Everything that is heard: the sound of the movie, its tracks, music and spoken files.
struct SoundPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    @AppStorage(EditorModel.soundLanesShownKey) private var soundsShown = true

    var body: some View {
        let _ = RenderProbe.hit("recorder.soundPage")
        let isSilent = model.waveform.loaded && !model.waveform.hasAudio && model.soundRows.isEmpty, audio = model.project.audio
        let row = context.chosen("sound").flatMap { id in model.soundRows.first { $0.id == id } }
        ToolPage(.sound, says: row?.title ?? Self.says(model)) {
            if audio.music != nil {
                SoundPresets(model: model)
            } else {
                HStack(spacing: 10) {
                    Button { model.chooseMusic() } label: { Label("Music\u{2026}", systemImage: "music.note") }.buttonStyle(EditorKeyStyle(height: 36, fills: true))
                        .instantTooltip("A sound file under the whole movie").accessibilityIdentifier("recorder.audio.music.choose")
                    voiceKey(height: 36)
                }
            }
        } chosen: {
            if isSilent { ToolSection { InspectorNote("The movie has no sound of its own. Music or a spoken file can play under it.") } }
            if let row, row.music == nil { SoundRowValues(model: model, row: row) }
            if let music = audio.music, row == nil || row?.music != nil {
                MusicValues(model: model, music: music)
                UnderVoiceValues(model: model)
            }
            if !isSilent {
                ToolSection("All together") {
                    ToolSlider("Loud", Loudness.db(audio.volume), in: Loudness.off...6, step: 1, id: "recorder.audio.volume", spoken: "Loudness of everything", words: Loudness.words) { db in
                        model.setAudio { $0.volume = min(2, Loudness.volume(db)) }
                    }
                    if model.waveform.hasAudio { LoudnessTarget(model: model) }
                }
                if model.waveform.hasAudio { ToolSection { NoiseReductionSection(model: model) } }
            }
            ToolSection {
                if audio.music != nil { voiceKey(height: 34).padding(.bottom, 3) }
                SwitchRow("Tracks in the timeline", isOn: $soundsShown).accessibilityIdentifier("recorder.audio.lanes")
            }
        }
        .keys {
            if !isSilent {
                Toggle(isOn: Binding(get: { model.project.audio.include }, set: { value in model.setAudio { $0.include = value } })) { EmptyView() }
                    .toggleStyle(EditorSwitchStyle()).fixedSize().accessibilityLabel("Include audio").accessibilityIdentifier("recorder.audio.include")
                    .instantTooltip("Off exports a silent movie")
            }
        }
    }

    private func voiceKey(height: CGFloat) -> some View {
        Button { model.addVoiceover() } label: { Label("A voice\u{2026}", systemImage: "waveform.badge.plus") }.buttonStyle(EditorKeyStyle(height: height, fills: true))
            .instantTooltip("A spoken file that plays from the playhead. The music goes down under it").accessibilityIdentifier("recorder.audio.voiceover.add")
    }

    static func says(_ model: EditorModel) -> String {
        let audio = model.project.audio
        guard audio.include else { return "Off" }
        let has = [model.waveform.hasAudio ? "Its own sound" : nil, audio.music == nil ? nil : "music",
                   (audio.voiceovers ?? []).isEmpty ? nil : Plural.count(audio.voiceovers?.count ?? 0, "voiceover")].compactMap { $0 }
        return has.isEmpty ? "No sound" : has.joined(separator: ", ")
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.sound, owns: ["sound"], key: RecorderTools.key(.sound), says: { _ in says(model) }, glance: { _ in AnyView(SoundPicture(peaks: model.overviewPeaks).frame(width: 86, height: 32)) },
                   list: { AnyView(SoundMixer(model: model, context: $0)) }) { AnyView(SoundPage(model: model, context: $0)) }
    }
}

/// How the music stands to the voice, as pictures of their levels.
private struct SoundPresets: View {
    let model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.soundPresets")
        let lane = model.soundRows.first { $0.music != nil }?.lane
        ToolTiles(SoundPreset.all, chosen: SoundPreset.now(model.project.audio)?.id, title: \.title, pick: { model.edit($0.ops(lane)) }) { preset in
            let voice = 0.86, music = preset.music.map { Loudness.height(Loudness.volume($0)) } ?? 0
            HStack(alignment: .bottom, spacing: 6) {
                bar(voice, ToolNames[.sound].color)
                bar(music, .white)
                bar(max(0, preset.music.map { Loudness.height(Loudness.volume($0 - preset.under)) } ?? 0), .white.opacity(0.45))
            }
            .frame(height: 34, alignment: .bottom)
        }
    }

    private func bar(_ height: Double, _ color: Color) -> some View {
        Capsule().fill(color).frame(width: 9, height: max(4, 34 * height)).opacity(height == 0 ? 0.3 : 1)
    }
}

/// The loudness of the whole movie as a number: what a place that shows videos turns everything to.
private struct LoudnessTarget: View {
    let model: EditorModel
    @AppStorage(EditorModel.loudnessTargetKey) private var target = -16.0

    var body: some View {
        let _ = RenderProbe.hit("recorder.loudnessTarget")
        ToolLine("Same loudness") {
            InspectorNumberField("Loudness in LUFS", .init(target, in: -30 ... -8, step: 0.5, words: Loudness.lufsWords) { target = $0 }, width: 76).fontWeight(.bold).fontDesign(.rounded)
                .foregroundStyle(RecorderPalette.text).frame(height: 28).padding(.horizontal, 8).background(RecorderPalette.well, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                .instantTooltip("\u{2212}14 is what YouTube and TikTok play at, \u{2212}16 is speech on the web").accessibilityIdentifier("recorder.audio.lufs")
            Button(model.isNormalizing ? "Measuring\u{2026}" : "Set it") { model.normalizeLoudness(target: target) }.buttonStyle(EditorKeyStyle(height: 28)).disabled(model.isNormalizing)
                .instantTooltip("Measures the movie and turns it to this loudness").accessibilityIdentifier("recorder.audio.normalize")
        }
        if let lufs = model.measuredLufs { InspectorNote("Before, it was \(NumberWords.plain(lufs, 1)) LUFS.") }
    }
}

/// One sound of the edit: how loud, and where it is silent.
private struct SoundRowValues: View {
    let model: EditorModel
    let row: EditorSoundRow

    var body: some View {
        let _ = RenderProbe.hit("recorder.soundRowValues")
        ToolSection(row.title, value: model.says(row)) {
            ToolSlider("Loud", Loudness.db(row.volume), in: Loudness.off...row.loudest, step: 1, id: "recorder.audio.row.level", spoken: "Loudness of \(row.title)", words: Loudness.words) { model.setLoudness(row, db: $0) }
            if EditorModel.lanePartsMute(row.lane) {
                ForEach(row.lane.mutedRanges ?? []) { part in
                    HStack {
                        Text(verbatim: "Silent \(model.mutedPartTitle(part))").font(.system(size: 12.5)).foregroundStyle(RecorderPalette.dim)
                        Spacer(minLength: 4)
                        IconButton(systemName: "speaker.wave.2.fill", tooltip: "Let this part sound again", size: 11) { model.unmutePart(row, part) }
                    }
                    .frame(minHeight: 28)
                }
                Button { model.muteSelection(row) } label: { Label("Silence the chosen stretch", systemImage: "speaker.slash.fill") }.buttonStyle(EditorKeyStyle(height: 34, fills: true)).disabled(model.soundSelection == nil)
                    .instantTooltip(model.soundSelection == nil ? "Drag over the pieces in the timeline first" : "Only this sound is silent there").accessibilityIdentifier("recorder.audio.silence").padding(.vertical, 3)
            }
            if let voice = row.voiceover {
                Button(role: .destructive) { model.removeVoiceover(voice.id) } label: { Label("Take it out", systemImage: "trash") }.buttonStyle(EditorKeyStyle(height: 34, fills: true))
                    .accessibilityIdentifier("recorder.audio.voiceover.remove").padding(.vertical, 3)
            }
        }
    }
}

/// The music: its file, how loud it is, and which part of it plays.
private struct MusicValues: View {
    let model: EditorModel
    let music: EditProject.Music
    @State private var isMissing = false
    @State private var preview = AudioPreviewPlayer()

    var body: some View {
        let _ = RenderProbe.hit("recorder.musicValues")
        ToolSection("Music") {
            HStack(spacing: 8) {
                Image(systemName: isMissing ? "exclamationmark.triangle.fill" : "music.note").foregroundStyle(isMissing ? Color.red : ToolNames[.sound].signColor)
                if isMissing {
                    Text(verbatim: URL(fileURLWithPath: music.file).lastPathComponent).font(.system(size: 13, weight: .semibold)).foregroundStyle(RecorderPalette.text).lineLimit(1).truncationMode(.middle)
                        .instantTooltip("The file is gone, so the movie plays without music: \(music.file)")
                } else {
                    PathLabel(path: music.file, font: .system(size: 13, weight: .semibold), showIcons: false, title: URL(fileURLWithPath: music.file).lastPathComponent, color: RecorderPalette.text)
                }
                Spacer(minLength: 4)
                if !isMissing {
                    IconButton(systemName: preview.isPlaying ? "stop.fill" : "play.fill", tooltip: preview.isPlaying ? "Stop" : "Hear the music alone", size: 11) { listen() }.accessibilityIdentifier("recorder.audio.music.preview")
                }
                IconButton(systemName: "trash", tooltip: "Take the music out", size: 11) {
                    preview.stop()
                    model.setAudio { $0.music = nil }
                }
                .accessibilityIdentifier("recorder.audio.music.remove")
                Button("Other") { model.chooseMusic() }.buttonStyle(EditorKeyStyle(height: 27)).instantTooltip("Another file with the same numbers").accessibilityIdentifier("recorder.audio.music.choose")
            }
            .padding(.leading, 10).padding(.trailing, 4).frame(height: 38)
            .background(RecorderPalette.well, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .fileMissing(music.file, into: $isMissing)
            ToolSlider("Loud", Loudness.db(music.volume), in: Loudness.off...0, step: 1, id: "recorder.audio.music.level", spoken: "Loudness of the music", words: Loudness.words) { db in
                model.setMusic { $0.volume = Loudness.volume(db) }
            }
            ToolNumbers([
                InspectorRow("recorder.audio.music.start", "Starts at", .number(.init(Double(music.startMs ?? 0) / 1000, in: 0...3600, step: 0.1, words: NumberWords.seconds) { value in
                    model.setMusic { $0.startMs = value <= 0 ? nil : Int((value * 1000).rounded()) }
                }), help: "The second of the file where the music begins"),
                InspectorRow("recorder.audio.music.fade", "Fades", .number(.init(Double(music.fadeMs), in: 0...20_000, step: 50, words: NumberWords.ms) { value in
                    model.setMusic { $0.fadeMs = Int(value) }
                }), help: "How long the music comes and goes at the ends of the movie"),
            ], columns: 2)
            InspectorSwitch("Again until the end", isOn: Binding(get: { music.loop != false }, set: { on in model.setMusic { $0.loop = on ? nil : false } }))
                .font(.system(size: 12.5, weight: .medium)).foregroundStyle(RecorderPalette.dim).frame(minHeight: 29).accessibilityIdentifier("recorder.audio.music.loop")
        }
        .onDisappear { preview.stop() }
    }

    private func listen() {
        if preview.isPlaying { return preview.stop() }
        do {
            try preview.play(URL(fileURLWithPath: music.file), volume: AudioPreviewPlayer.volume(of: music), from: Double(music.startMs ?? 0) / 1000)
        } catch {
            HubPerf.log("recorder.music.preview failed for \(music.file): \(error.localizedDescription)")
            model.show("The music file could not be played: \(error.localizedDescription)", error: true)
        }
    }
}

/// The music goes down while somebody talks.
private struct UnderVoiceValues: View {
    let model: EditorModel
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("recorder.underVoiceValues")
        let audio = model.project.audio, under = audio.underVoiceDb, ducking = audio.ducking
        ToolSection("Under the voice") {
            if under > 0 {
                VStack(alignment: .leading, spacing: 5) {
                ToolSlider("Goes down", -under, in: -40...0, step: 1, id: "recorder.audio.ducking.db", spoken: "How far the music goes down", words: { "\(NumberWords.whole($0)) dB" }) { value in model.setUnderVoice { $0.db = -value } }
                ToolSlider("How fast", Double(ducking?.fadeMs ?? 300), in: 0...2000, step: 10, id: "recorder.audio.ducking.fade", words: NumberWords.ms) { value in model.setUnderVoice { $0.fadeMs = Int(value) } }
                listens("The words", "recorder.audio.ducking.transcript", \.transcript)
                listens("Spoken files", "recorder.audio.ducking.voiceovers", \.voiceovers)
                if let hint = MusicDuckHint.text(model.project, hasTranscript: !model.zoom.captionLines.isEmpty, way: model.writesWords == nil ? "transcribe it under Captions" : "the tool Words can write it down") { InspectorNote(hint) }
                }
                .clipped()
                .transition(.genReveal)
            }
        } trailing: {
            Toggle(isOn: Binding(get: { under > 0 }, set: { on in model.setUnderVoice { $0.db = on ? 12 : 0 } }).disclosing(reduceMotion: reduceMotion)) { EmptyView() }.toggleStyle(EditorSwitchStyle()).fixedSize()
                .accessibilityLabel("The music goes down under the voice").accessibilityIdentifier("recorder.audio.ducking")
                .instantTooltip(under > 0 ? "The music keeps its level while somebody talks" : "The music goes down while somebody talks")
        }
    }

    private func listens(_ title: String, _ id: String, _ field: WritableKeyPath<EditProject.Ducking, Bool>) -> some View {
        InspectorSwitch("Listens to: \(title.prefix(1).lowercased() + title.dropFirst())", isOn: Binding(get: { (model.project.audio.ducking ?? .init())[keyPath: field] }, set: { on in model.setUnderVoice { $0[keyPath: field] = on } }))
            .font(.system(size: 12.5, weight: .medium)).foregroundStyle(RecorderPalette.dim).frame(minHeight: 29).accessibilityIdentifier(id)
    }
}

/// The sound of the whole edit as a small hill.
private struct SoundPicture: View {
    let peaks: [Float]

    var body: some View {
        let _ = RenderProbe.hit("recorder.soundPicture")
        Canvas { context, size in
            guard !peaks.isEmpty else { return }
            let steps = 22, part = max(1, peaks.count / steps)
            let heights = (0...steps).map { step in CGFloat(peaks[min(peaks.count - 1, step * part)..<min(peaks.count, step * part + part)].max() ?? 0) }
            let loudest = max(0.01, heights.max() ?? 1), at = { (step: Int) in CGPoint(x: size.width * CGFloat(step) / CGFloat(steps), y: size.height * (1 - 0.92 * heights[step] / loudest)) }
            var hill = Path()
            hill.move(to: CGPoint(x: 0, y: size.height))
            hill.addLine(to: at(0))
            for step in 1...steps {
                let (a, b) = (at(step - 1), at(step)), middle = (a.x + b.x) / 2
                hill.addCurve(to: b, control1: CGPoint(x: middle, y: a.y), control2: CGPoint(x: middle, y: b.y))
            }
            hill.addLine(to: CGPoint(x: size.width, y: size.height))
            context.fill(hill, with: .color(ToolNames[.sound].color))
        }
    }
}

extension Binding where Value == Bool {
    /// A switch that shows or hides controls: they come and go on the disclosure's curve, at once under Reduce Motion.
    func disclosing(reduceMotion: Bool) -> Binding<Bool> {
        Binding(get: { wrappedValue }, set: { on in
            GenMotion.perform(expanding: on, reduceMotion: reduceMotion) { wrappedValue = on }
        })
    }
}
