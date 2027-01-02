import SwiftUI

/// Texts, layers and zooms with keys over time: what a page shows of them, and what a hand does with their keys.
extension EditorModel {
    /// The second of the source that the playhead stands on. While the movie plays it is the one where it started, so that a page
    /// that shows the values of a moment is not drawn with every picture.
    var restUs: Int64 {
        if !isPlaying { lastRestUs = TimelineMap.sourceTime(atOutput: clock.outUs, in: project) }
        return lastRestUs
    }

    /// A thing as it is at the playhead. Only one with keys reads the clock.
    func shown<Thing: KeyedThing>(_ thing: Thing) -> Thing { thing.track == nil ? thing : thing.placed(atSourceUs: restUs) }

    /// The keys of a thing for its page. `edit` changes it in the edit.
    func keyHand<Thing: KeyedThing>(_ thing: Thing, edit: @escaping (@escaping (inout Thing) -> Void) -> Void) -> KeyHand {
        let now = { [self] in min(thing.span.upperBound, max(thing.span.lowerBound, restUs)) }
        func step(_ change: @escaping (inout Thing) -> Void) {
            player.pause()
            finishGesture()
            edit(change)
            finishGesture()
        }
        return KeyHand(track: thing.motion, now: now, clock: { [self] us in formatClock(TimelineMap.outputTime(ofSource: us, in: project) ?? us, tenths: true) }, toggle: {
            let at = now()
            step { $0.toggleKey(atSourceUs: at) }
        }, go: { [self] in goTo(key: $0) }, ease: { index, ease in
            step { thing in
                var motion = thing.motion
                motion?.setEase(ease, at: index)
                thing.motion = motion
            }
        }, clear: {
            let at = now()
            step { $0.clearKeys(atSourceUs: at) }
        })
    }

    func goTo(key us: Int64) {
        player.pause()
        if let out = TimelineMap.outputTime(ofSource: us, in: project) { seek(out) }
    }

    /// What Undo calls a change of keys; nil when no key came, went or moved.
    nonisolated static func keyChange(from a: EditProject, to b: EditProject) -> (name: String, tool: EditorToolID?)? {
        func change<Thing: KeyedThing>(_ old: [Thing], _ new: [Thing], _ tool: EditorToolID) -> (String, EditorToolID?)? {
            guard old.count == new.count, let (was, now) = zip(old, new).first(where: { $0.track != $1.track }) else { return nil }
            let before = was.track?.count ?? 0, after = now.track?.count ?? 0
            if after == before { return ("Key Change", tool) }
            return (after == before + 1 ? "Add Key" : before == after + 1 ? "Remove Key" : after == 0 ? "Remove Keys" : "Movement", tool)
        }
        return change(a.texts ?? [], b.texts ?? [], .text) ?? change(a.layers?.media ?? [], b.layers?.media ?? [], .picture) ?? change(a.zooms, b.zooms, .zoom)
    }
}

/// The keys of a thing on its block in the timeline. A click goes to one, a drag moves it between its neighbours.
struct KeyedDots<Thing: KeyedThing>: View {
    let model: EditorModel
    let thing: Thing
    let id: String
    let scale: TimelineScale
    /// Where the block starts, and how large it is.
    let from: CGFloat
    let size: CGSize
    /// Chooses the thing, without a move of the playhead.
    let choose: () -> Void
    let edit: (@escaping (inout Thing) -> Void) -> Void
    /// The keys when the hand took one.
    @State private var taken: MotionTrack?

    var body: some View {
        let _ = RenderProbe.hit("recorder.keyedDots")
        if let motion = thing.motion {
            KeyDots(motion.keys.map { key in TimelineMap.outputTime(ofSource: key.atUs, in: model.project).map { scale.x($0) - from } }, size: size, edge: RecorderSkin.current.shapes.edge,
                    chosen: model.isPlaying ? nil : motion.index(at: model.restUs), tag: { index in
                        motion.keys.indices.contains(index) ? formatClock(TimelineMap.outputTime(ofSource: motion.keys[index].atUs, in: model.project) ?? 0, tenths: true) : ""
                    }, press: { index in
                        choose()
                        model.goTo(key: motion.keys[index].atUs)
                    }, drag: drag, drop: {
                        taken = nil
                        model.endSnap()
                        model.finishGesture()
                    })
        }
    }

    private func drag(_ index: Int, _ points: CGFloat) {
        guard let start = taken ?? thing.motion, start.keys.indices.contains(index) else { return }
        if taken == nil {
            taken = start
            choose()
        }
        let us = start.keys[index].atUs, wanted = us + TimelineMap.sourceShift(outputDeltaUs: scale.shift(points), atSource: us, in: model.project)
        var next = start
        next.move(index, to: start.held(model.snapped(wanted, excluding: id), moving: index, in: thing.span))
        edit { $0.motion = next }
    }
}
