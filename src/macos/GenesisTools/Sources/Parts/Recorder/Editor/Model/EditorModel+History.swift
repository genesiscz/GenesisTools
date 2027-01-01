import SwiftUI

/// The names of the steps, and the undo of a display switch.
extension EditorModel {
    /// Which parts of the edit differ, for telling one continuous change from the next.
    nonisolated static func changedParts(_ a: EditProject, _ b: EditProject) -> [String] {
        var parts = EditParts.all.filter { $0.differs(a, b) }.map(\.key)
        // A count change (an add or a delete) is its own step, never part of a drag.
        // In typed steps: as one comparison of two tuples this took the type checker 5 s with the 26.5 SDK.
        let countsA: [Int?] = [a.zooms.count, a.redactions?.count, a.texts?.count, a.shapes?.count, a.clips.count, a.markers?.count]
        let countsB: [Int?] = [b.zooms.count, b.redactions?.count, b.texts?.count, b.shapes?.count, b.clips.count, b.markers?.count]
        let cameraA: Int? = a.camera?.hidden.count
        let cameraB: Int? = b.camera?.hidden.count
        let cameraChanged: Bool = (a.camera == nil) != (b.camera == nil) || cameraA != cameraB
        if countsA != countsB || cameraChanged { parts.append("count") }
        return parts
    }

    /// Whether the preview's movie must be made again for the change from `a` to `b`: an input changed that
    /// EditRenderer.render reads once per build. Those are the clips' spans and speeds (not their ids), the sound and
    /// its crossed joins, the
    /// click sound's ticks, the canvas shape and the codec (outputSizes sizes the render from both), and the camera
    /// movie, layer files and their placement. Other picture edits reach the next frame through ZoomState.
    nonisolated static func needsNewMovie(_ a: EditProject, _ b: EditProject) -> Bool {
        a.clips.count != b.clips.count
            || zip(a.clips, b.clips).contains { $0.fromUs != $1.fromUs || $0.toUs != $1.toUs || $0.speed != $1.speed }
            || a.audio != b.audio
            // The sound of two pieces crosses over at a join with a transition, and that is laid into the movie.
            || JoinSound.crossings(in: a).map { [$0.atUs, $0.halfUs] } != JoinSound.crossings(in: b).map { [$0.atUs, $0.halfUs] }
            || (a.clicks?.sound == true) != (b.clicks?.sound == true)
            || a.frame?.aspect?.ratio != b.frame?.aspect?.ratio
            || a.export.codec != b.export.codec
            || a.camera?.file != b.camera?.file
            || MediaLayers.needsNewMovie(a, b)
    }

    /// Whether the transcript's lines reach the preview's sound: the music ducks under them.
    nonisolated static func transcriptAffectsSound(_ project: EditProject) -> Bool {
        project.audio.music != nil && (project.audio.ducking?.transcript ?? true)
    }

    /// What ⌘Z would take back ("Move Text", "Delete Zoom"), for the Edit menu and the notice; nil when nothing.
    var undoName: String? { undoStack.last.map { name(of: $0, undoing: true).name } }
    var redoName: String? { redoStack.last.map { name(of: $0, undoing: false).name } }

    func name(of step: UndoStep, undoing: Bool) -> (name: String, tool: EditorToolID?) {
        switch step {
        case let .edit(other): undoing ? Self.changeName(from: other, to: project) : Self.changeName(from: project, to: other)
        case .display: ("Display Switch", nil)
        }
    }

    /// A name for the change from `a` to `b`, and the tool that shows it. An add or a delete says so; several kinds of
    /// change at once are "Changes".
    nonisolated static func changeName(from a: EditProject, to b: EditProject) -> (name: String, tool: EditorToolID?) {
        if let change = lookChange(from: a, to: b) ?? keyChange(from: a, to: b) { return change }
        let parts = changedParts(a, b).filter { $0 != "count" }
        if let change = EditOpDiff.laneOrLayerUndoName(from: a, to: b, parts: parts) { return change }
        // A lane change pins items to their lanes too, so it touches several parts at once.
        if parts.contains("lanes") { return ("Lane Change", nil) }
        guard parts.count == 1, let part = EditParts.all.first(where: { $0.key == parts[0] }) else { return ("Changes", nil) }
        if part.key == "grade" {
            let more = (b.grade?.stretches?.count ?? 0) - (a.grade?.stretches?.count ?? 0)
            if more != 0 { return (more > 0 ? "Add Colour Stretch" : "Take Out Colour Stretch", .colour) }
        }
        guard let count = part.count else { return (part.name, part.tool) }
        let counts = (count(a), count(b))
        let named = (part.name, part.tool)
        // A cut inside a clip leaves two clips behind as a split does, and the movie is shorter.
        // Fewer clips and a longer movie: a cut was put back, and its two sides are one clip again.
        if part.key == "clips" {
            let longer = b.outputDurationUs - a.outputDurationUs
            if counts.1 > counts.0 { return (longer < 0 ? "Cut" : "Split", .cut) }
            if counts.1 < counts.0 { return (longer > 0 ? "Put Back" : longer == 0 ? "Join" : "Take Out Piece", .cut) }
            return ("Clip Change", .cut)
        }
        if counts.1 > counts.0 { return ("Add \(named.0)", named.1) }
        if counts.1 < counts.0 { return ("Delete \(named.0)", named.1) }
        return ("\(named.0) Change", named.1)
    }

    /// An undo or a redo names what it changed and opens the tool that shows it, so a change of a tool that is not
    /// open is never silent.
    func announce(_ verb: String, _ change: (name: String, tool: EditorToolID?)) {
        if let tool = change.tool, !shows(tool) { self.tool = tool }
        show("\(verb): \(change.name)", error: false)
    }

    /// ⌘Z on a display switch: the movie is made again with the plan from before. The step moves to the redo list at
    /// once, so an edit made while the movie is made lands above it; a failed remake moves it back.
    func undoDisplaySwitch(_ step: UndoStep, change: (name: String, tool: EditorToolID?)) {
        guard !isSwitchingDisplay else {
            show("The movie is still being made; undo again once it is ready.", error: false)
            return
        }
        guard let move = beginMove(undoing: true, counterpart: step) else { return }
        stepDisplaySwitch(undo: true, doing: "Undoing the display switch") { [weak self] made in
            guard let self else { return }
            if made { self.announce("Undid", change) } else { self.failMove(move) }
        }
    }

    func redoDisplaySwitch(_ step: UndoStep, change: (name: String, tool: EditorToolID?)) {
        guard !isSwitchingDisplay else {
            show("The movie is still being made; redo again once it is ready.", error: false)
            return
        }
        guard let move = beginMove(undoing: false, counterpart: step) else { return }
        stepDisplaySwitch(undo: false, doing: "Redoing the display switch") { [weak self] made in
            guard let self else { return }
            if made { self.announce("Redid", change) } else { self.failMove(move) }
        }
    }

    /// A display switch that made the proxy movie again: one undo step among the edit's own, so ⌘Z takes back the
    /// changes in the order they were made.
    func recordDisplaySwitch(before: DisplayPlan, after: DisplayPlan) {
        guard before != after else { return }
        undoStack.append(.display(DisplaySwitchStep(before: before, after: after)))
        if undoStack.count > 200 { undoStack.removeFirst() }
        redoStack.removeAll()
        historyGeneration += 1
        refreshUndoState()
    }

    func refreshUndoState() {
        canUndo = !undoStack.isEmpty || earlierSteps > 0
        canRedo = !redoStack.isEmpty
    }
}
