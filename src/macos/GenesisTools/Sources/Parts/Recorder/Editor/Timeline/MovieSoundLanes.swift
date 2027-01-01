import AVFoundation
import SwiftUI

struct AudioLaneView: View {
    @Bindable var model: EditorModel
    let scale: TimelineScale
    private static let metrics: WaveformBars.Metrics = {
        var metrics = WaveformBars.Metrics()
        (metrics.least, metrics.margin, metrics.fills, metrics.isCrisp, metrics.plate) = (1, 3, false, true, 6)
        return metrics
    }()

    var body: some View {
        let _ = RenderProbe.hit("recorder.audioLaneView")
        let peaks = model.overviewPeaks
        let clips = model.rowClips
        let durationUs = model.project.source.durationUs, volume = CGFloat(model.project.audio.volume)
        WaveformBars(clips.map { .init(x: scale.x($0.outStartUs) + 1.5, width: max(2, scale.width($0.clip.outputDurationUs) - 3)) },
                     metrics: Self.metrics,
                     color: model.overviewMuted ? RecorderPalette.dim.opacity(0.4) : RecorderSkin.current.colors.sound,
                     mutedColor: .clear) { index, from, to in
            let clip = clips[index].clip
            let length = Double(clip.sourceDurationUs)
            let peak = Waveform.peak(in: peaks, fromUs: clip.fromUs + Int64(length * from), toUs: clip.fromUs + Int64(length * to),
                                     durationUs: durationUs)
            return .init(min(1, CGFloat(peak) * volume))
        }
        .frame(height: TimelineView.audioLaneHeight)
        .overlay(alignment: .topLeading) { if RecorderSkin.isCutout { StillToPlay(clock: model.clock, scale: scale, endUs: model.durationUs) } }
        .instantTooltip("Sound (the waveform of the tracks that play, over the kept clips)")
        .accessibilityLabel(peaks.isEmpty ? "No audio" : "Audio waveform")
    }
}

/// The hill behind the playhead is bright and the rest is pale. This view alone reads the clock: the hill under it is drawn
/// once, and a playing movie moves one rectangle.
private struct StillToPlay: View {
    let clock: PlayheadClock
    let scale: TimelineScale
    let endUs: Int64

    var body: some View {
        let _ = RenderProbe.hit("recorder.stillToPlay")
        let x = scale.x(clock.outUs)
        Rectangle().fill(RecorderPalette.window.opacity(0.62)).frame(width: max(0, scale.x(endUs) - x), height: TimelineView.audioLaneHeight).offset(x: x)
            .allowsHitTesting(false).accessibilityHidden(true)
    }
}

/// The music under the movie as its volume over time: where it plays (all of the movie when it loops, else the file's
/// length from its start), its fades, and the dips under each spoken line, drawn from the same keyframes the export uses.
struct MusicLaneView: View {
    let model: EditorModel
    let music: EditProject.Music
    let scale: TimelineScale
    @State private var fileUs: Int64?
    @State private var missing = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.musicLaneView")
        let lengthUs = model.durationUs
        let playedUs = music.loop == false
            ? min(lengthUs, max(0, (fileUs ?? lengthUs) - Int64(music.startMs ?? 0) * 1000))
            : lengthUs
        let speech = MusicMix.speech(lines: model.zoom.captionLines, project: model.project)
        let frames = MusicMix.keyframes(music: music, speech: speech, lengthUs: playedUs, duck: .of(model.project),
                                         silent: MusicMix.silent(model.project))
        let tint = missing ? Color.red : Color(red: 0.55, green: 0.6, blue: 1)
        Canvas { context, size in
            let x0 = scale.x(0) + 1.5
            let x1 = scale.x(playedUs) - 1.5
            guard x1 > x0 else { return }
            context.fill(Path(roundedRect: CGRect(x: x0, y: 0, width: x1 - x0, height: size.height), cornerRadius: 4),
                         with: .color(tint.opacity(0.14)))
            guard !missing, music.volume > 0, let first = frames.first else { return }
            // Full height is the music's own level, so a dip under speech reads as a notch.
            let top = { (volume: Double) in size.height - 2 - CGFloat(volume / music.volume) * (size.height - 4) }
            var path = Path()
            path.move(to: CGPoint(x: scale.x(first.us), y: size.height))
            for frame in frames { path.addLine(to: CGPoint(x: scale.x(frame.us), y: top(frame.volume))) }
            path.addLine(to: CGPoint(x: scale.x(frames.last?.us ?? first.us), y: size.height))
            path.closeSubpath()
            context.fill(path, with: .color(tint.opacity(0.55)))
        }
        .frame(height: TimelineView.musicLaneHeight)
        .allowsHitTesting(true)
        .task(id: "\(music.file)|\(music.loop == false)") {
            guard music.loop == false else { return }
            let span = HubPerf.begin("recorder.timeline.musicDuration", music.file)
            defer { span.end() }
            guard let duration = try? await AVURLAsset(url: URL(fileURLWithPath: music.file)).load(.duration), duration.seconds.isFinite else { return }
            fileUs = Int64(duration.seconds * 1_000_000)
        }
        .fileMissing(music.file, into: $missing)
        .instantTooltip(missing ? "The music file is missing: the export plays without music"
                        : "Music: \(URL(fileURLWithPath: music.file).lastPathComponent)\(speech.isEmpty ? "" : ", quieter under \(Plural.count(speech.count, "spoken part"))")")
        .accessibilityElement()
        .accessibilityLabel(missing ? "Music file missing" : "Music, \(Plural.count(speech.count, "dip")) under speech")
    }
}
