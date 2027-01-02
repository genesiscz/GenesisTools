import SwiftUI

/// The timeline of the open clip.
struct TimelinePane: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.timelinePane")
        let content = model.content
        // The picture and the page of a clip that was just read come first.
        SwapsInTurn(content != nil, place: ToolTurn.timeline, isAtOnce: content == nil) { face(content) }
    }

    @ViewBuilder private func face(_ content: TimelineContent?) -> some View {
        if let content {
            LivePlot(model: model, content: content).overlay { SoundSigns(model: model, content: content) }
        } else if model.clip.failure != nil {
            PaneMessage(title: "The clip could not be read.", button: "Try again") { model.retry() }
        } else {
            PaneMessage(title: "Reading the clip", isBusy: true)
        }
    }
}

/// The playing second goes straight to the plot, so no view here reads it.
private struct LivePlot: View {
    let model: ClipsWindowModel
    let content: TimelineContent

    var body: some View {
        let _ = RenderProbe.hit("clips.livePlot")
        TimelinePlot(content: content, state: model.timeline, selected: model.chosen?.id, second: { [model] in model.player.second }, word: model.edit.word, media: model.media,
                     mediaVersion: model.media.version, tint: model.around?.card()?.reason ?? .other, cuts: model.stripCuts, hill: model.sound(of: model.around?.card()), actions: actions)
    }

    private var actions: TimelinePlotView.Actions {
        var actions = TimelinePlotView.Actions()
        actions.seek = { [model] second in
            model.preview.reveal(second)
            model.player.seek(second)
        }
        actions.glance = { [model] second in
            model.player.pause()
            model.player.seek(second)
        }
        actions.moveBar = { [model] ref, from, to, isCopy in
            if ref.kind == ClipsKind.effect { model.place(ref.id, from: from, to: to, copy: isCopy) } else { model.move(element: ref.id, from: from, to: to) }
        }
        actions.moveKey = { [model] in model.moveKey(of: $0.id, from: $1, to: $2) }
        actions.trim = { [model] in model.trim(start: $0, end: $1) }
        actions.pull = { [model] in model.pull($0, isAfter: $1, to: $2) }
        actions.close = { [model] in model.close($0) }
        actions.pickScene = { [model] second in
            model.show(second)
            if let scene = model.scenes.first(where: { $0.holds(second) }) { model.choose(ItemRef(kind: ClipsKind.scene, id: scene.id)) }
        }
        actions.moveBorder = { [model] in model.move(border: $0, to: $1) }
        actions.pickWord = { [model] in model.pick(word: $0) }
        actions.pressWord = { [model] in model.press(word: $0) }
        actions.writeWord = { [model] in model.write($1, for: $0) }
        actions.leaveWord = { [model] in model.edit.word = nil }
        actions.turnRude = { [model] in model.turn(rude: $0) }
        actions.pickBar = { [model] in model.choose($0) }
        return actions
    }
}

/// What happens in the clip, on the hill of its sound. A sign says its sentence when the pointer rests on it.
private struct SoundSigns: View {
    let model: ClipsWindowModel
    let content: TimelineContent

    var body: some View {
        let _ = RenderProbe.hit("clips.soundSigns")
        GeometryReader { proxy in
            let row = TimelineLayout(size: proxy.size, content: content).soundFrame
            if row.height > 22, let card = model.around?.card() {
                let scale = fitted(row.width), sound = model.sound(of: card)
                // lint-rules-ignore: short list (at most 16 signs)
                ForEach(Array(card.hillMarks.prefix(16).enumerated()), id: \.offset) { index, mark in
                    let x = scale.x(mark.fromSec), ground = 0.16 + Hill.height(of: sound, at: mark.fromSec / max(0.1, content.duration)) * 0.84
                    if x >= 0, x <= row.width, !scale.isOut(mark.fromSec) {
                        ReasonSign(reason: mark.reason, size: row.height > 34 ? 28 : 21, tilt: SignDrawing.tilt(card.id, index), says: StageMarks.sentence(mark))
                            .position(x: TimelineLayout.labels + min(row.width - 12, max(12, x)), y: max(row.minY + (row.height > 34 ? 14 : 6), row.maxY - ground * row.height))
                    }
                }
            }
        }
    }

    /// The part of the clip on screen, as wide as the rows are here.
    private func fitted(_ width: CGFloat) -> ClipWindow {
        var scale = model.timeline.scale
        scale.width = width
        return scale
    }
}

/// A button's word with its key behind it.
struct KeyedLabel: View {
    let title: String
    let key: String

    init(_ title: String, _ key: String) {
        self.title = title
        self.key = key
    }

    var body: some View {
        HStack(spacing: 5) {
            Text(title)
            Text(verbatim: key).font(.system(size: 10, weight: .medium, design: .rounded)).opacity(0.65)
        }
        // One thing with one name; else each of the two words takes the name.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
    }
}
