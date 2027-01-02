import SwiftUI

/// Every sound of the edit with its level, and how the music follows the voice.
struct SoundMixer: View {
    let model: EditorModel
    let context: ToolContext
    @Environment(\.editorSkin) private var skin
    /// Not observed: it only spares the walk over the transcript while the movie plays.
    @State private var spoken = SpokenParts()

    var body: some View {
        // Beside the picture the sliders have the colour of the tool too, as on its page.
        content.environment(\.editorSkin, colored)
    }

    private var colored: EditorSkin {
        var colored = skin
        colored.colors.accent = ToolNames[.sound].color
        return colored
    }

    @ViewBuilder private var content: some View {
        if !model.soundRows.isEmpty {
            ToolSection("What sounds here") {
                VStack(spacing: 9) {
                    ForEach(model.soundRows) { row in
                        let ref = ItemRef(kind: "sound", id: row.id), isOn = context.chosen == ref
                        MixerRow(row: row, says: model.says(row), isOn: isOn, clock: model.clock, level: { model.levelNow(row, spoken: spoken) }, choose: { context.choose(isOn ? nil : ref) },
                                 mute: { model.toggleMute(row) }, set: { model.setLoudness(row, db: $0) })
                    }
                }
            }
            if let music = model.project.audio.music { MusicCurve(model: model, music: music, fileUs: model.soundRows.first { $0.music != nil }?.waveform.durationUs) }
        }
    }
}

extension EditorModel {
    /// How loud a sound is at the playhead, with everything that turns it down.
    func levelNow(_ row: EditorSoundRow, spoken: SpokenParts) -> Double {
        guard project.audio.include, !row.lane.muted else { return 0 }
        let out = clock.outUs, source = TimelineMap.sourceTime(atOutput: out, in: project)
        guard !row.silent(source: source..<(source + 1)) else { return 0 }
        let peak = Double(row.peak(source: source..<(source + 60_000), output: out..<(out + 60_000)))
        guard let music = row.music else { return peak * row.volume * project.audio.volume }
        return peak * row.lane.volume * MusicMix.gain(atUs: out, music: music, speech: spoken.parts(lines: zoom.captionLines, project: project),
                                                        lengthUs: MusicMix.stopsUs(music, fileUs: row.waveform.durationUs, lengthUs: durationUs), duck: .of(project))
    }
}

/// `MusicMix.speech` walks every transcript line and every clip, and the level under the playhead asks about 30 times
/// a second. The parts are walked again only when something that they are made of changed.
@MainActor
final class SpokenParts {
    private struct Inputs: Equatable {
        let lines: [CaptionTrack.Line]
        let clips: [EditProject.Clip]
        let ducking: EditProject.Ducking?
        let voiceovers: [EditProject.Voiceover]?
    }

    private var made: (inputs: Inputs, parts: [(fromUs: Int64, toUs: Int64)])?
    private(set) var walks = 0

    func parts(lines: [CaptionTrack.Line], project: EditProject) -> [(fromUs: Int64, toUs: Int64)] {
        let inputs = Inputs(lines: lines, clips: project.clips, ducking: project.audio.ducking, voiceovers: project.audio.voiceovers)
        if let made, made.inputs == inputs { return made.parts }
        let parts = MusicMix.speech(lines: lines, project: project)
        made = (inputs, parts)
        walks += 1
        return parts
    }
}

private struct MixerRow: View {
    let row: EditorSoundRow
    let says: String
    let isOn: Bool
    let clock: PlayheadClock
    let level: () -> Double
    let choose: () -> Void
    let mute: () -> Void
    let set: (Double) -> Void
    /// The level under the hand, until the edit says the same.
    @State private var held: Double?
    @Environment(\.toolListPlace) private var place
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("recorder.mixerRow")
        let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        Group {
            if place == .desk {
                HStack(spacing: 14) { name.frame(width: 190, alignment: .leading); muteKey; faders; number }
            } else {
                VStack(spacing: 4) {
                    HStack(spacing: 8) { name; Spacer(minLength: 4); muteKey; number }
                    faders
                }
            }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .background(shape.fill(skin.colors.panel.opacity(place == .desk ? 0.75 : 0)))
        .background(shape.fill(skin.colors.well.opacity(place == .desk ? 0 : 1)))
        .overlay { if isOn { shape.strokeBorder(skin.colors.text, lineWidth: 2) } }
        .contentShape(shape)
        .onTapGesture(perform: choose)
        .onChange(of: row.volume) { held = nil }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(row.title)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .rowLive(true)
    }

    private var name: some View {
        LiveButton(tooltip: nil, action: choose) {
            HStack(spacing: 11) {
                Image(systemName: row.symbol).font(.system(size: 13, weight: .bold)).foregroundStyle(.black.opacity(0.85)).frame(width: 30, height: 30)
                    .background(ToolNames[.sound].color.opacity(row.lane.muted ? 0.5 : 1), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: row.title).font(.system(size: 13.5, weight: .bold, design: .rounded)).foregroundStyle(skin.colors.text)
                    Text(verbatim: says).font(.system(size: 11.5)).foregroundStyle(skin.colors.dim)
                }
                .lineLimit(1).truncationMode(.middle)
            }
        }
        .accessibilityLabel("\(row.title), \(says)")
        .accessibilityIdentifier("recorder.audio.sound.\(row.id)")
    }

    private var muteKey: some View {
        IconButton(systemName: row.lane.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", tooltip: row.lane.muted ? "Turn \(row.title) on" : "Turn \(row.title) off", size: 12, action: mute)
            .accessibilityIdentifier("recorder.audio.sound.\(row.id).mute")
    }

    private var faders: some View {
        VStack(spacing: 5) {
            LevelBar(clock: clock, level: level)
            EditorSlider(value: Binding(get: { held ?? Loudness.db(row.volume) }, set: { move($0) }), in: Loudness.off...row.loudest)
                .environment(\.sliderNumber, .typed)
                .accessibilityLabel("\(row.title), loudness").accessibilityValue(Loudness.words(Loudness.db(row.volume))).accessibilityIdentifier("recorder.audio.sound.\(row.id).level")
        }
        .opacity(row.lane.muted ? 0.4 : 1)
    }

    private var number: some View {
        InspectorNumberField("\(row.title), loudness in dB", .init(held ?? Loudness.db(row.volume), in: Loudness.off...row.loudest, step: 1, words: { row.lane.muted ? "off" : Loudness.words($0) }, move: move))
            .fontWeight(.bold).fontDesign(.rounded).foregroundStyle(skin.colors.text)
    }

    private func move(_ db: Double) {
        // 0 dB is as it was recorded, and easy to find again.
        let next = db.rounded()
        guard next != held else { return }
        held = next
        set(next)
    }
}

/// How loud it is at the playhead. This view alone reads the clock.
private struct LevelBar: View {
    let clock: PlayheadClock
    let level: () -> Double
    @Environment(\.editorSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("recorder.levelBar")
        let _ = clock.outUs
        let height = Loudness.height(level()), green = ToolNames[.sound].color
        GeometryReader { place in
            ZStack(alignment: .leading) {
                Capsule().fill(skin.colors.text.opacity(0.12))
                // Over 9 dB under the top it is loud, and the end of the line says so.
                Capsule().fill(LinearGradient(stops: [.init(color: green, location: 0), .init(color: green, location: 0.72), .init(color: Color(red: 1, green: 0.79, blue: 0.24), location: 0.9)],
                                              startPoint: .leading, endPoint: UnitPoint(x: 1 / max(0.05, height), y: 0.5)))
                    .frame(width: place.size.width * height)
            }
        }
        .frame(height: 5)
        .accessibilityHidden(true)
    }
}

/// The level of the music over the whole movie, as the export makes it, over the sound of the movie.
struct MusicCurve: View {
    let model: EditorModel
    let music: EditProject.Music
    /// How long its file is; nil while it is read.
    let fileUs: Int64?
    @Environment(\.editorSkin) private var skin

    private var endUs: Int64 { MusicMix.stopsUs(music, fileUs: fileUs, lengthUs: model.durationUs) }

    var body: some View {
        let _ = RenderProbe.hit("recorder.musicCurve")
        // Only talk while the music still plays turns it down.
        let speech = MusicMix.speech(lines: model.zoom.captionLines, project: model.project).filter { $0.fromUs < endUs }, under = model.project.audio.underVoiceDb
        ToolSection(speech.isEmpty || under == 0 ? "The music keeps its level" : "The music goes down while somebody talks") {
            Canvas { context, size in draw(&context, size, speech) }
                .frame(height: 96)
                .accessibilityElement()
                .accessibilityLabel("The level of the music")
                .accessibilityValue("\(Loudness.words(Loudness.db(music.volume))), \(Loudness.words(-under)) under \(Plural.count(speech.count, "part")) with a voice")
        } trailing: {
            Text(verbatim: under == 0 || speech.isEmpty ? Loudness.words(Loudness.db(music.volume))
                : Self.hasNoGap(speech, lengthUs: endUs) ? "\(Loudness.words(-under)), no gap" : "\(Loudness.words(-under)) there")
        }
    }

    /// One stretch of talk from the first to the last second: the line is flat then, and the words say why.
    static func hasNoGap(_ speech: [(fromUs: Int64, toUs: Int64)], lengthUs: Int64) -> Bool {
        speech.count == 1 && speech[0].fromUs <= 1_000_000 && speech[0].toUs >= lengthUs - 1_000_000
    }

    private func draw(_ context: inout GraphicsContext, _ size: CGSize, _ speech: [(fromUs: Int64, toUs: Int64)]) {
        let length = max(1, model.durationUs), x = { (us: Int64) in size.width * CGFloat(us) / CGFloat(length) }
        let peaks = model.overviewPeaks, whole = model.project.source.durationUs
        if !peaks.isEmpty {
            var hill = Path()
            for column in 0..<max(1, Int(size.width / 2)) {
                let from = length * Int64(column) * 2 / Int64(max(1, size.width)), source = TimelineMap.sourceTime(atOutput: from, in: model.project)
                let peak = Waveform.peak(in: peaks, fromUs: source, toUs: source + length * 2 / Int64(max(1, size.width)), durationUs: whole)
                let height = max(1, CGFloat(peak) * (size.height - 4))
                hill.addRect(CGRect(x: CGFloat(column) * 2, y: size.height - height, width: 2, height: height))
            }
            context.fill(hill, with: .color(ToolNames[.sound].color.opacity(0.3)))
        }
        guard music.volume > 0 else { return }
        let frames = MusicMix.keyframes(music: music, speech: speech, lengthUs: endUs, duck: .of(model.project), silent: MusicMix.silent(model.project))
        // Half of the way down is the deepest dip that is drawn: the line stays a line and no floor.
        let y = { (volume: Double) in 6 + (size.height - 14) * CGFloat(min(1, -Loudness.db(volume / music.volume) / 24)) }
        var line = Path()
        for (at, frame) in frames.enumerated() {
            let point = CGPoint(x: x(frame.us), y: y(frame.volume))
            if at == 0 { line.move(to: point) } else { line.addLine(to: point) }
        }
        context.stroke(line, with: .color(skin.colors.text), style: StrokeStyle(lineWidth: 2.5, lineCap: .round, lineJoin: .round))
    }
}
