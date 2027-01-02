import AVFoundation
import AppKit
import Observation
import SwiftUI

struct AudioInspector: View {
    @Bindable var model: EditorModel
    @AppStorage(EditorModel.soundLanesShownKey) private var soundsShown = true

    var body: some View {
        let _ = RenderProbe.hit("recorder.audioInspector")
        let audio = model.project.audio
        if model.waveform.loaded && !model.waveform.hasAudio && model.soundRows.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
                Text("Audio").font(RecorderSkin.title)
                EmptyState(symbol: "speaker.slash", text: "The recording has no sound of its own",
                           detail: "Record with the microphone or the system audio on to get a sound track, or put music under it below.")
                MusicSection(model: model)
                // R4 voiceover clips
                VoiceoverSection(model: model)
            }
        } else {
        VStack(alignment: .leading, spacing: 10) {
            Text("Audio").font(RecorderSkin.title)
            SwitchRow("Include audio", isOn: Binding(get: { audio.include }, set: { value in model.setAudio { $0.include = value } }))
                .accessibilityIdentifier("recorder.audio.include")
            VolumeSection(model: model)
            if !model.soundRows.isEmpty {
                SectionLabel(text: "Sound lanes")
                SoundLanesView(model: model)
                SwitchRow("Show sound lanes in timeline", isOn: $soundsShown)
            }
            if model.waveform.hasAudio { NormalizeButton(model: model) }
            if model.waveform.hasAudio {
                NoiseReductionSection(model: model)
            }
            MusicSection(model: model)
            // R4 voiceover clips
            VoiceoverSection(model: model)
        }
        }
    }
}

/// How loud the sound of the movie is.
struct VolumeSection: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.volumeSection")
        let audio = model.project.audio
        VStack(alignment: .leading, spacing: 8) {
            InspectorSlider("Volume", words: NumberWords.percent, value: audio.volume, in: 0...2, step: 0.01, aside: decibels(audio.volume), id: "recorder.audio.volume") { value in
                model.setAudio { $0.volume = value }
            }
            HStack {
                Text("Mute").font(.system(size: 10.5)).foregroundStyle(RecorderPalette.dim)
                Spacer()
                Text("0 dB").font(.system(size: 10.5)).foregroundStyle(RecorderPalette.dim)
                Spacer()
                Text("+6 dB").font(.system(size: 10.5)).foregroundStyle(RecorderPalette.dim)
            }
        }
        .disabled(!audio.include)
    }
}

/// Sets the volume to the loudness of speech on the web, and says what it measured.
struct NormalizeButton: View {
    @Bindable var model: EditorModel

    var body: some View {
        let _ = RenderProbe.hit("recorder.normalizeButton")
        WideButton(title: model.isNormalizing ? "Measuring the loudness…" : "Normalize loudness", systemImage: "waveform.badge.magnifyingglass") {
            model.normalizeLoudness()
        }
        .disabled(model.isNormalizing)
        .instantTooltip("Sets the volume so the export reaches -16 LUFS, the level of speech on the web")
        .accessibilityIdentifier("recorder.audio.normalize")
        if let lufs = model.measuredLufs {
            Text(verbatim: String(format: "The movie measured %.1f LUFS at 100%%; -16 LUFS is the target.", lufs))
                .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// Noise reduction on export (the `denoise` op): on or off, each track in or out, and each track's strength.
struct NoiseReductionSection: View {
    @Bindable var model: EditorModel
    /// The cleaned preview: whether one is being made, and whether it plays.
    @State private var preview = AudioPreviewPlayer()
    @GenReduceMotion private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("recorder.noiseReductionSection")
        let denoise = model.project.audio.denoise
        let tracks = max(1, model.audioTrackCount)
        VStack(alignment: .leading, spacing: 8) {
            SwitchRow("Reduce noise", isOn: Binding(get: { denoise != nil }, set: { on in model.setDenoise(enabled: on) }).disclosing(reduceMotion: reduceMotion))
                .instantTooltip("Turns fan and room hum down in the export; the preview plays the sound as recorded, Preview plays it cleaned")
                .accessibilityIdentifier("recorder.audio.denoise")
            if let denoise {
                VStack(alignment: .leading, spacing: 8) {
                ForEach(0..<tracks, id: \.self) { index in
                    VStack(alignment: .leading, spacing: 4) {
                        if tracks > 1 {
                            SwitchRow("Clean track \(index + 1)", isOn: Binding(get: { denoise.cleans(track: index) },
                                                                                 set: { on in model.setDenoiseTrack(index, on: on) }))
                                .accessibilityIdentifier("recorder.audio.denoise.track\(index)")
                        }
                        if denoise.cleans(track: index) {
                            InspectorSlider(tracks > 1 ? "Track \(index + 1) strength" : "Strength", words: Self.strengthLabel, value: denoise.strength(ofTrack: index), in: 1...40,
                                            id: "recorder.audio.denoise.strength\(index)",
                                            spoken: tracks > 1 ? "Track \(index + 1) noise reduction" : "Noise reduction") { value in
                                model.setDenoiseStrength(index, reductionDb: value)
                            }
                        }
                    }
                }
                HStack(spacing: 6) {
                    if preview.making {
                        ProgressView().controlSize(.small).frame(width: 22, height: 22)
                    } else {
                        IconButton(systemName: preview.isPlaying ? "stop.fill" : "play.fill",
                                   tooltip: preview.isPlaying ? "Stop the preview" : "Play 5 s from the playhead, cleaned at this strength") {
                            togglePreview()
                        }
                        .accessibilityIdentifier("recorder.audio.denoise.preview")
                    }
                    Text(preview.making ? "Cleaning 5 s from the playhead…" : "Preview 5 s from the playhead")
                        .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                }
                // Reduce noise turned off while a preview is made: its answer must not start playing with no Stop.
                .onDisappear { preview.cancel() }
                Text("12 dB takes hum away; above 25 dB words start to blur. Only the export and Preview are cleaned.")
                    .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .transition(.genReveal)
            }
        }
        .clipped()
    }

    static func strengthLabel(_ db: Double) -> String { "\(Int(db.rounded())) dB" }

    /// Stops a playing preview, else asks the engine for a new one and plays it.
    private func togglePreview() {
        if preview.isPlaying {
            preview.stop()
            return
        }

        if model.isPlaying { model.togglePlay() }
        let token = preview.begin()
        model.makeDenoisePreview { result in
            guard preview.isCurrent(token) else { return }
            switch result {
            case let .success(url):
                do {
                    try preview.play(url, for: token)
                } catch {
                    preview.failed(token)
                    HubPerf.log("recorder.denoise.preview failed for \(url.path): \(error.localizedDescription)")
                    model.show("The cleaned preview could not be played: \(error.localizedDescription)", error: true)
                }
            case let .failure(failure):
                preview.failed(token)
                model.show("No cleaned preview: \(failure.reason)", error: true)
            }
        }
    }

}

/// Music under the movie: a file, its level and how far it dips under speech.
// R4 8 music ducking
/// Why the music under the music settings ducks under nothing, by check()'s rule (voiceovers.ts `musicDucking`): the
/// renderer's drop (`MusicMix.Duck.of`), under the transcript's lines unless the ducking object turns that off, and
/// under the voiceovers unless it turns those off. nil when something ducks it or it asks for no drop.
enum MusicDuckHint {
    /// `way`: where the words are written down in the window that shows this edit.
    static func text(_ project: EditProject, hasTranscript: Bool, way: String = "transcribe it under Captions") -> String? {
        let ducking = project.audio.ducking
        let underVoiceovers = (ducking?.voiceovers ?? true) && !(project.audio.voiceovers ?? []).isEmpty
        guard project.audio.music != nil, MusicMix.Duck.of(project).drop > 0, !underVoiceovers else { return nil }
        guard ducking?.transcript ?? true else {
            return "Nothing ducks: the music drops only under voiceovers here (Under the transcript's lines is off), and the edit has none."
        }
        return hasTranscript ? nil : "Nothing ducks yet: the movie has no transcript (\(way))."
    }
}

struct MusicSection: View {
    @Bindable var model: EditorModel
    /// The chosen file's length in seconds, read once per file, for the "Starts at" slider.
    @State private var fileSeconds: Double?
    @State private var preview = AudioPreviewPlayer()
    /// Whether the chosen file is gone, read off the main thread once per file (`FileMissing`).
    @State private var musicMissing = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.musicSection")
        VStack(alignment: .leading, spacing: 8) {
            SectionLabel(text: "Music")
            if let music = model.project.audio.music {
                let missing = musicMissing
                HStack(spacing: 8) {
                    Image(systemName: missing ? "exclamationmark.triangle.fill" : "music.note")
                        .foregroundStyle(missing ? Color.red : RecorderPalette.dim)
                    Group {
                        if missing {
                            Text(verbatim: "Missing: \(URL(fileURLWithPath: music.file).lastPathComponent)")
                                .foregroundStyle(Color.red)
                                .lineLimit(1).truncationMode(.middle)
                                .instantTooltip("\(music.file) is gone; the export plays without music. Choose the file again below.")
                        } else {
                            PathLabel(path: music.file, font: .body, showIcons: false, title: URL(fileURLWithPath: music.file).lastPathComponent, color: Color.primary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if !missing {
                        IconButton(systemName: preview.isPlaying ? "stop.fill" : "play.fill",
                                   tooltip: preview.isPlaying ? "Stop the preview" : "Play the music alone from where it starts") {
                            togglePreview(music)
                        }
                        .accessibilityIdentifier("recorder.audio.music.preview")
                    }
                    IconButton(systemName: "trash", tooltip: "Remove the music") {
                        stopPreview()
                        model.setAudio { $0.music = nil }
                    }
                    .accessibilityIdentifier("recorder.audio.music.remove")
                }
                .fileMissing(music.file, into: $musicMissing)
                // Again once the missing check answers, so a file that is gone is never opened for its length.
                .task(id: "\(music.file)\n\(musicMissing)") {
                    fileSeconds = nil
                    stopPreview()
                    guard !musicMissing else { return }
                    let span = HubPerf.begin("recorder.musicLength", URL(fileURLWithPath: music.file).lastPathComponent, awaits: true)
                    defer { span.end() }
                    guard let duration = try? await AVURLAsset(url: URL(fileURLWithPath: music.file)).load(.duration) else { return }
                    fileSeconds = duration.seconds.isFinite ? duration.seconds : nil
                }
                if let fileSeconds, fileSeconds > 1 {
                    let start = Double(music.startMs ?? 0) / 1000
                    let latest: Double = max(0.5, fileSeconds - 0.5)
                    InspectorSlider("Starts at", words: NumberWords.seconds, value: min(start, fileSeconds - 0.5), in: 0...latest, step: 0.5,
                                    aside: "of \(formatClock(Int64((fileSeconds * 1_000_000).rounded())))", spoken: "Where in the music file it starts",
                                    help: "Skip an intro: the movie's music begins this far into the file") { value in
                        model.setMusic { $0.startMs = value < 0.25 ? nil : Int((value * 2).rounded() * 500) }
                    }
                }
                SwitchRow("Loop to the movie's length", isOn: Binding(get: { music.loop != false }, set: { on in
                    model.setMusic { $0.loop = on ? nil : false }
                }))
                .accessibilityIdentifier("recorder.audio.music.loop")
                .instantTooltip("Off plays the file once, then the movie goes on without music")
                SectionLabel(text: "Fade in and out")
                GenSegmentedTabs("Fade", items: [.init(0, "Off"), .init(500, "0.5 s"), .init(1500, "1.5 s"), .init(3000, "3 s")],
                                 selection: Binding(get: { [0, 500, 1500, 3000].min { abs($0 - music.fadeMs) < abs($1 - music.fadeMs) } ?? 1500 },
                                                    set: { value in model.setMusic { $0.fadeMs = value } }),
                                 minSegmentWidth: 50, identifier: "recorder.audio.music.fade", fillsWidth: true)
                InspectorSlider("Music volume", words: NumberWords.percent, value: music.volume, in: 0...1, step: 1.0 / 20) { value in
                    model.setMusic { $0.volume = value }
                }
                // R4 8 music ducking: with the dB setting on (DuckingSection) this older share does nothing.
                if model.project.audio.ducking == nil {
                InspectorSlider("Quieter under speech", words: { $0 == 0 ? "Off" : "\(Int(($0 * 100).rounded()))%" }, value: music.duck, in: 0...1, step: 1.0 / 20,
                                spoken: "Music quieter under speech",
                                help: "While a transcript line or a voiceover plays the music drops by this much, so speech stays clear") { value in
                    model.setMusic { $0.duck = value }
                }
                }
                DuckingSection(model: model)
                if let hint = MusicDuckHint.text(model.project, hasTranscript: !model.zoom.captionLines.isEmpty) {
                    Text(hint)
                        .font(.system(size: 11.5)).foregroundStyle(RecorderPalette.dim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            WideButton(title: model.project.audio.music == nil ? "Add music…" : "Choose other music…", systemImage: "music.note.list") {
                model.chooseMusic()
            }
            .accessibilityIdentifier("recorder.audio.music.choose")
        }
        .onDisappear { stopPreview() }
    }

    /// Plays the file alone at the music volume from its start, or stops it.
    private func togglePreview(_ music: EditProject.Music) {
        if preview.isPlaying {
            stopPreview()
            return
        }

        do {
            try preview.play(URL(fileURLWithPath: music.file), volume: AudioPreviewPlayer.volume(of: music),
                             from: Double(music.startMs ?? 0) / 1000)
        } catch {
            HubPerf.log("recorder.music.preview failed for \(music.file): \(error.localizedDescription)")
            model.notice = "The music file could not be played: \(error.localizedDescription)"
            model.noticeIsError = true
        }
    }

    private func stopPreview() {
        preview.stop()
    }
}

/// "100% (0 dB)", "50% (−6.0 dB)", "Muted".
func decibels(_ volume: Double) -> String {
    guard volume > 0.001 else { return "Muted" }
    let db = 20 * log10(volume)
    return abs(db) < 0.05 ? "0 dB" : String(format: "%@%.1f dB", db > 0 ? "+" : "−", abs(db))
}

/// A sound preview of the Audio tab (the music alone, the cleaned noise reduction sample): the request in flight and
/// the player. `isPlaying` is observed, so a Stop button turns back to Play when the sound ends on its own (a bare
/// `AVAudioPlayer.isPlaying` is not, and the button kept showing Stop). A request whose controls went away
/// (`cancel()`, Reduce noise turned off) never starts playing when its answer arrives.
@MainActor
@Observable
final class AudioPreviewPlayer {
    struct NotPlayed: LocalizedError {
        var errorDescription: String? { "the player refused to start" }
    }

    private(set) var isPlaying = false
    private(set) var making = false

    /// The music alone sounds as loud as the edit sets it, a very quiet one too.
    nonisolated static func volume(of music: EditProject.Music) -> Float { Float(music.volume) }
    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var request = 0
    /// The player's delegate, kept here because AVAudioPlayer holds its delegate weakly.
    @ObservationIgnored private var finish: Finish?
    /// The one preview that may sound: the music and the cleaned sample own separate players, and starting either
    /// cancels the other, so the cleaned sample is never heard over the music.
    private static weak var sounding: AudioPreviewPlayer?

    /// Starts a request and stops what plays; the token stays current until the next `begin` or `cancel`.
    func begin() -> Int {
        claim()
        stop()
        request += 1
        making = true
        return request
    }

    /// Whether the answer to `token` may still act: its controls are on screen and no newer request started.
    func isCurrent(_ token: Int) -> Bool { token == request }

    /// Plays `url` from `seconds` at `volume`; with a `token`, only while that request is current, else it returns false
    /// and nothing plays. Throws when the file cannot be opened or the player refuses to start.
    @discardableResult
    func play(_ url: URL, for token: Int? = nil, volume: Float = 1, from seconds: TimeInterval = 0) throws -> Bool {
        if let token, !isCurrent(token) { return false }
        claim()
        stop()
        making = false
        let next = try AVAudioPlayer(contentsOf: url)
        next.volume = volume
        next.currentTime = seconds
        let finish = Finish { [weak self] id in self?.finished(id) }
        next.delegate = finish
        self.finish = finish
        guard next.play() else { throw NotPlayed() }
        player = next
        isPlaying = true
        return true
    }

    /// The request `token` ended without a file.
    func failed(_ token: Int) {
        guard isCurrent(token) else { return }
        making = false
    }

    func stop() {
        player?.stop()
        player = nil
        isPlaying = false
    }

    /// The controls went away: the request in flight never plays, and what plays stops.
    func cancel() {
        request += 1
        making = false
        stop()
    }

    /// Stops another preview and cancels its request in flight before this one makes or plays a sound.
    private func claim() {
        if let other = Self.sounding, other !== self { other.cancel() }
        Self.sounding = self
    }

    private func finished(_ id: ObjectIdentifier) {
        guard let player, ObjectIdentifier(player) == id else { return }
        self.player = nil
        isPlaying = false
    }

    /// AVAudioPlayer's delegate; it passes only the finished player's identity back to the main actor.
    private final class Finish: NSObject, AVAudioPlayerDelegate {
        let done: @MainActor (ObjectIdentifier) -> Void
        init(_ done: @escaping @MainActor (ObjectIdentifier) -> Void) { self.done = done }
        func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
            let id = ObjectIdentifier(player)
            Task { @MainActor in self.done(id) }
        }
    }
}
