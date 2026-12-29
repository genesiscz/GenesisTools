import SwiftUI

/// The row over the timeline: cut and add, play with the time, how fast and how loud, and how close the timeline looks.
struct EditorKeys: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin
    private var state: TimelineState { model.timeline }

    var body: some View {
        let _ = RenderProbe.hit("clips.editorKeys")
        GeometryReader { place in
            let isNarrow = place.size.width < 860
            HStack(spacing: 8) {
                HStack(spacing: 8) {
                    if model.edit.word != nil || model.edit.correction != nil, model.tool != .words { WordTools(model: model) } else { cuts(isNarrow) }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                transport
                HStack(spacing: 4) { sound(isNarrow) }.frame(maxWidth: .infinity, alignment: .trailing)
            }
            .padding(.horizontal, 14)
            .frame(width: place.size.width, height: place.size.height)
        }
    }

    @ViewBuilder private func cuts(_ isNarrow: Bool) -> some View {
        // Why there can be no cut follows the playhead. Read here it would rebuild the whole row thirty times a second.
        ClockReader({ model.splitRefusal }) { refusal in
            Button {
                HubMainBusy.measure("clips.editor.split")
                model.split()
            } label: {
                HStack(spacing: 6) {
                    Snip(size: 17, mood: .looks).padding(.vertical, -6)
                    KeyLabel(title: "Split", letter: isNarrow ? nil : "S")
                }
            }
            .buttonStyle(.clipsKey())
            .fixedSize()
            .instantTooltip(refusal ?? "Cut the clip in two at the playhead (S)")
            .accessibilityLabel("Split")
        }
        Button {
            HubMainBusy.measure("clips.editor.remove")
            _ = model.removeSelected()
        } label: { KeyLabel(title: action, letter: isNarrow ? nil : "⌫") }
            .buttonStyle(.clipsKey(model.timeline.range != nil || model.takenPiece != nil && model.pieces.count > 1 ? .main : .plain))
            .fixedSize()
            .disabled(!canTakeOut)
            .instantTooltip(canTakeOut ? "⌘Z brings it back" : "Choose something first, or pull over the pictures of the timeline")
        if model.tool != .clip { AddMenu(model: model) }
        if let job { ProgressView(value: job.progress ?? 0).progressViewStyle(.circular).controlSize(.small).instantTooltip([job.label, job.message].compactMap { $0 }.joined(separator: ", ")) }
    }

    private var transport: some View {
        HStack(spacing: 6) {
            TransportButtons(isPlaying: model.player.isPlaying, refusal: model.player.status == .ready ? nil : "Nothing to play yet", tips: .init(back: "The effect before (↑)", on: "The next effect (↓)"),
                             identifier: "clips.play", toStart: { model.step(-1) }, toggle: {
                                 HubMainBusy.measure("clips.editor.play")
                                 model.player.toggle()
                             }, toEnd: { model.step(1) })
            TransportClock(clock: model.clock, durationUs: model.clock.durationUs, identifier: "clips.clock") { ClipsTime.clock($0.sec) }.fixedSize().padding(.leading, 4)
        }
        .fixedSize()
    }

    @ViewBuilder private func sound(_ isNarrow: Bool) -> some View {
        let player = model.player
        if !isNarrow {
            MenuButton(style: .genHoverPlain(), items: { ClipsPlayer.speeds.map { speed in .action(ClipsPlayer.words(of: speed), checked: speed == player.speed) {
                HubMainBusy.measure("clips.editor.speed")
                player.speed = speed
            } } }) {
                Text(verbatim: ClipsPlayer.words(of: player.speed)).font(ClipsFont.label()).monospacedDigit().foregroundStyle(skin(.second)).padding(.horizontal, 5).frame(height: 26)
            }
            .fixedSize().instantTooltip("Speed (J and L)")
            IconButton(systemName: player.muted ? "speaker.slash.fill" : "speaker.wave.2.fill", tooltip: player.muted ? "Sound on" : "Sound off", size: 13, tint: skin(.second)) {
                HubMainBusy.measure("clips.editor.sound")
                player.muted.toggle()
            }
        }
        TransportZoom(level: Binding(get: { state.scale.level }, set: { state.scale.setLevel($0, around: player.second) }), in: 0...1, isFitted: state.isFitted,
                      words: .init(out: "Zoom out (−)", into: "Zoom in (+)", level: "Zoom", fit: "What plays, and once more the whole recording (0)", steps: (1 / 1.6, 1.6)),
                      identifier: "clips.timeline.fit", zoom: { state.zoom(by: $0, around: player.second) }, fit: { state.fit() })
            // The first control of a window has its keys, and a ring round the zoom says nothing to anybody.
            .focusEffectDisabled()
    }

    /// The work on this clip. Everything else that runs stands in the panel "At work".
    private var job: ClipsJob? { model.jobs.first { $0.isOpen && $0.target.clipId != nil && $0.target.clipId == model.clip.value?.clip.id } }

    private var canTakeOut: Bool {
        state.range != nil || model.takenJoin != nil || model.takenPiece != nil && model.pieces.count > 1 || !model.chosenWords.isEmpty || model.chosenLine != nil || model.element.flatMap { model.item($0.id) } != nil
            || model.proposal.map { !$0.isLayoutInClip && $0.state != .dropped && model.tool(of: $0) != .captions } == true
    }

    /// What ⌫ does with the chosen stretch, piece, cut or thing.
    private var action: String {
        if let join = model.takenJoin { return model.clip.value?.trim?.own(join) != nil || join.isOpen ? "Bring back" : "Close" }
        return "Take out"
    }
}
