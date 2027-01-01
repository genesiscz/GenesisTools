import SwiftUI

/// Keyboard focus belongs to one control in one window, even when the Audio tab and timeline show the same lane.
struct EditorRowFocus: Equatable {
    enum Area: Equatable { case layers, timelineSound, inspectorSound }
    let area: Area
    let id: String
    var isLayer: Bool { area == .layers }
    func withID(_ id: String) -> Self { Self(area: area, id: id) }
}

struct EditorSoundRow: Identifiable, Equatable {
    let lane: EditProject.AudioLane
    let waveform: Waveform
    let voiceover: EditProject.Voiceover?
    let music: EditProject.Music?
    let mixed: Bool
    var id: String { lane.id }
    var name: String { mixed ? "Mixed sound" : lane.displayName }
    var level: String { "\(Int((lane.volume * 100).rounded()))%" }
    var accessibilityValue: String {
        if lane.muted { return "muted" }
        let parts = lane.mutedRanges?.count ?? 0
        return parts == 0 ? level : "\(level), \(parts) muted \(parts == 1 ? "part" : "parts")"
    }

    /// Whether the middle of a source span lies in one of the lane's muted parts.
    func silent(source: Range<Int64>) -> Bool {
        guard let parts = lane.mutedRanges, !parts.isEmpty else { return false }
        let middle = source.lowerBound + (source.upperBound - source.lowerBound) / 2
        return parts.contains { middle >= $0.startUs && middle < $0.endUs }
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.lane == rhs.lane && lhs.waveform === rhs.waveform && lhs.voiceover == rhs.voiceover
            && lhs.music == rhs.music && lhs.mixed == rhs.mixed
    }

    /// Source files follow kept clips. Music follows output time and starts its next loop at file time zero.
    @MainActor
    func peak(source: Range<Int64>, output: Range<Int64>) -> Float {
        let duration = waveform.durationUs
        guard duration > 0 else { return 0 }
        var range = source
        if let music {
            let skip = min(Int64(music.startMs ?? 0) * 1000, max(0, duration - 500_000))
            let start = skip + output.lowerBound
            let end = skip + output.upperBound
            if music.loop != false {
                if end - start >= duration { return level(0..<duration) }
                let low = start % duration
                if end / duration > start / duration {
                    return max(level(low..<duration), level(0..<(end % duration)))
                }
                return level(low..<(end % duration))
            }
            range = start..<end
        } else if let voiceover {
            guard voiceover.card == nil else { return 0 }
            let played = range.clamped(to: voiceover.atUs..<(voiceover.atUs + voiceover.durationUs))
            let origin = voiceover.atUs - (voiceover.skipUs ?? 0)
            range = (played.lowerBound - origin)..<(played.upperBound - origin)
        } else if lane.file != nil {
            let origin = Int64(lane.offsetMs) * 1000
            range = (range.lowerBound - origin)..<(range.upperBound - origin)
        }
        return level(range.clamped(to: 0..<duration))

        func level(_ range: Range<Int64>) -> Float {
            guard !range.isEmpty else { return 0 }
            return waveform.peak(fromUs: range.lowerBound, toUs: range.upperBound - 1, track: lane.track ?? 0)
        }
    }
}

struct SoundLanesView: View {
    let model: EditorModel
    /// Nil in the Audio inspector, which uses the very same controls without the waveform.
    var scale: TimelineScale?
    /// The timeline's x range the waveforms draw (nil: all of it).
    var drawnX: ClosedRange<CGFloat>? = nil
    @FocusState private var focus: String?

    var body: some View {
        let _ = RenderProbe.hit("recorder.soundLanesView")
        let area: EditorRowFocus.Area = scale == nil ? .inspectorSound : .timelineSound
        LazyVStack(spacing: 0) {
            ForEach(model.soundRows) { row in
                let prefix = scale == nil ? "recorder.audio.sound." : "recorder.timeline.sound."
                let id = prefix + row.id
                SoundLaneRow(id: id, row: row, scale: scale, drawnX: drawnX, clips: scale == nil ? [] : model.rowClips,
                             selected: focus == row.id, toggleMute: { model.toggleMute(row) },
                             setVolume: { volume in model.edit([.audioLane(.init(id: row.id, volume: volume))]) },
                             playOriginal: { model.edit([.audioLane(.init(id: row.id, name: "", file: ""))]) })
                .equatable()
                .simultaneousGesture(TapGesture().onEnded {
                    focus = row.id
                    if scale != nil { model.selection = .sound(row.id) }
                })
                .focusable()
                .focused($focus, equals: row.id)
                .contextMenu {
                    ForEach(SoundLaneRow.percentages, id: \.self) { percent in
                        let volume = Double(percent) / 100
                        Button { model.edit([.audioLane(.init(id: row.id, volume: volume))]) } label: {
                            if row.lane.volume == volume {
                                Label("\(percent)%", systemImage: "checkmark")
                            } else {
                                Text("\(percent)%")
                            }
                        }
                    }
                    if EditorModel.lanePartsMute(row.lane) {
                        Divider()
                        Button("Mute Selection") { model.muteSelection(row) }
                            .disabled(model.soundSelection == nil)
                        ForEach(row.lane.mutedRanges ?? []) { part in
                            Button("Unmute \(model.mutedPartTitle(part))") { model.unmutePart(row, part) }
                        }
                    }
                }
                .accessibilityElement(children: .contain)
                .soundRowAccessibility(id: id, label: row.name, value: row.accessibilityValue)
                .id(row.id)
            }
        }
        .onChange(of: focus) { _, id in
            if let id {
                model.focusedEditorRow = .init(area: area, id: id)
                model.requestedRowFocus = model.focusedEditorRow
            }
            else if model.focusedEditorRow?.area == area { model.focusedEditorRow = nil }
        }
        .onChange(of: model.requestedRowFocus) { _, next in
            if next?.area == area { focus = next?.id }
        }
        .onDisappear { if model.focusedEditorRow?.area == area { model.focusedEditorRow = nil } }
    }

}

private struct SoundLaneRow: View, Equatable {
    static let percentages = [0, 25, 50, 75, 100, 125, 150, 175, 200]
    let id: String
    let row: EditorSoundRow
    let scale: TimelineScale?
    let drawnX: ClosedRange<CGFloat>?
    let clips: [TimelineMap.Placed]
    let selected: Bool
    let toggleMute: () -> Void
    let setVolume: (Double) -> Void
    /// For a lane that plays another file instead of the movie's own track (the voice without its music).
    let playOriginal: () -> Void

    // Closures belong to the stable lane ID in this editor.
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.id == rhs.id && lhs.row == rhs.row && lhs.scale == rhs.scale && lhs.drawnX == rhs.drawnX
            && lhs.clips == rhs.clips && lhs.selected == rhs.selected
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.soundLaneRow")
        if let scale, RecorderSkin.isCutout { lane(scale) } else { list }
    }

    private func mute(_ side: CGFloat) -> some View {
        let mute = row.lane.muted ? "Unmute \(row.name)" : "Mute \(row.name)"
        return LiveButton(tooltip: "\(mute) (M)", pressable: true, action: toggleMute) {
            Image(systemName: row.lane.muted ? "speaker.slash.fill" : "speaker.wave.2")
                .frame(width: side, height: side)
                .contentShape(Rectangle())
        }
        .accessibilityLabel(mute)
        .accessibilityIdentifier(id + ".mute")
        .frameProbe(id + ".mute")
    }

    private func volume(_ height: CGFloat) -> some View {
        MenuButton(items: volumeOptions) {
            Text(verbatim: row.level).monospacedDigit().frame(minHeight: height)
        }
        .fixedSize()
        .accessibilityLabel("\(row.name) volume")
        .accessibilityValue(row.level)
        .accessibilityIdentifier(id + ".volume")
        .instantTooltip("Set \(row.name) volume")
    }

    /// The name and the speaker before the movie's start, and the sound as high as the lane.
    private func lane(_ scale: TimelineScale) -> some View {
        ZStack(alignment: .leading) {
            LaneWaveform(row: row, placed: clips, scale: scale, drawnX: drawnX).padding(.vertical, 3)
            HStack(spacing: 8) {
                LaneName(word: row.name.replacingOccurrences(of: "Movie track", with: "Track"), height: TimelineView.sourceRowHeight, isStrong: selected) { mute(20).font(.system(size: 10.5)) }
                volume(16).font(.system(size: 10.5)).padding(.horizontal, 6)
                    .background(Capsule().fill(RecorderPalette.window.opacity(0.75)))
            }
            .staysAtTheLeft()
        }
        .frame(height: TimelineView.sourceRowHeight)
        .background(selected ? RecorderSkin.current.mark.opacity(0.16) : Color.clear)
        .contentShape(Rectangle())
        .liveRow(selected: selected)
    }

    private var list: some View {
        HStack(spacing: 5) {
            mute(26)
            Text(verbatim: row.name).lineLimit(1)
            if scale == nil { Spacer(minLength: 2) }
            volume(24)
            if scale != nil { Spacer(minLength: 0) }
        }
        .font(.system(size: 11.5))
        .padding(.horizontal, 6)
        .padding(.bottom, scale == nil ? 0 : 8)
        .frame(height: TimelineView.sourceRowHeight)
        .background(alignment: .bottom) {
            if let scale {
                LaneWaveform(row: row, placed: clips, scale: scale, drawnX: drawnX).frame(height: 9)
            }
        }
        .background(selected ? RecorderSkin.current.mark.opacity(0.16) : Color.clear)
        .contentShape(Rectangle())
        .liveRow(selected: selected)
    }

    private func volumeOptions() -> [MenuButtonItem] {
        let volumes = Self.percentages.map { percent -> MenuButtonItem in
            let volume = Double(percent) / 100
            return .action("\(percent)%", checked: row.lane.volume == volume) { setVolume(volume) }
        }
        guard row.lane.source == .movie, row.lane.file != nil else { return volumes }
        return volumes + [.divider, .action("Play the movie's own sound", run: playOriginal)]
    }
}

/// The hidden host reads the label and value supplied to each mounted row's accessibility modifiers.
enum SoundRowProbe: PreferenceKey {
    struct Reading: Equatable {
        let label: String
        let value: String
    }

    static var defaultValue: [String: Reading] { [:] }
    static func reduce(value: inout [String: Reading], nextValue: () -> [String: Reading]) {
        value.merge(nextValue(), uniquingKeysWith: { _, next in next })
    }
}

private extension View {
    @MainActor @ViewBuilder func soundRowAccessibility(id: String, label: String, value: String) -> some View {
        let row = accessibilityLabel(label).accessibilityValue(value).accessibilityIdentifier(id)
        if FrameProbe.enabled {
            row.frameProbe(id).preference(key: SoundRowProbe.self, value: [id: .init(label: label, value: value)])
        } else {
            row
        }
    }
}

private struct LaneWaveform: View {
    let row: EditorSoundRow
    let placed: [TimelineMap.Placed]
    let scale: TimelineScale
    let drawnX: ClosedRange<CGFloat>?

    var body: some View {
        let _ = RenderProbe.hit("recorder.laneWaveform")
        let clips = row.waveform.hasAudio ? placed : []
        WaveformBars(clips.map { .init(x: scale.x($0.outStartUs), width: scale.width($0.clip.outputDurationUs)) }, window: drawnX,
                     color: RecorderSkin.current.colors.trackSound.opacity(row.lane.muted ? 0.25 : 0.8), mutedColor: RecorderSkin.current.colors.trackSound.opacity(0.25)) { index, from, to in
            let clip = clips[index]
            func span(start: Int64, length: Int64) -> Range<Int64> {
                (start + Int64(Double(length) * from))..<(start + Int64(Double(length) * to))
            }
            let source = span(start: clip.clip.fromUs, length: clip.clip.sourceDurationUs)
            let peak = row.peak(source: source, output: span(start: clip.outStartUs, length: clip.clip.outputDurationUs))
            // A muted part draws dim, as the whole lane does when it is muted.
            return .init(CGFloat(peak), muted: row.silent(source: source))
        }
        .accessibilityHidden(true)
        .allowsHitTesting(false)
    }
}
