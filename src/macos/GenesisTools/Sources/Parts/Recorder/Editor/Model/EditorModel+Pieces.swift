import SwiftUI

/// The pieces of the movie as wholes: their order, and two that become one.
extension EditorModel {
    /// Plays a piece at another place, `by` places later (below 0: earlier).
    func movePiece(_ id: String, by places: Int) {
        guard let at = project.clips.firstIndex(where: { $0.id == id }) else { return }
        let to = min(max(0, at + places), project.clips.count - 1)
        guard to != at else {
            show(places < 0 ? "This is the first piece." : "This is the last piece.", error: false)
            return
        }
        edit([.moveClip(EditOp.MoveClip(clip: id, to: to))]) { [weak self] _, after in
            // The playhead goes with the piece, or the picture would show another one.
            guard let self, let placed = TimelineMap.placed(after).first(where: { $0.clip.id == id }) else { return }
            self.seek(placed.outStartUs)
        }
    }

    /// The piece that follows this one in the movie and in the edit, so that both can be one. Nil when they are not in that
    /// order, and when a part between them already plays at another place: one piece of both would play it twice.
    func pieceToJoin(_ id: String, next: Bool) -> (first: EditProject.Clip, second: EditProject.Clip)? {
        guard let at = project.clips.firstIndex(where: { $0.id == id }), project.clips.indices.contains(at + (next ? 1 : -1)) else { return nil }
        let first = project.clips[next ? at : at - 1], second = project.clips[next ? at + 1 : at]
        let hole = first.toUs..<max(first.toUs, second.fromUs)
        guard first.toUs <= second.fromUs, hole.isEmpty || !project.clips.contains(where: { $0.fromUs < hole.upperBound && $0.toUs > hole.lowerBound }) else { return nil }
        return (first, second)
    }

    /// One piece of two: what was cut out between them plays again, at the speed of the first one.
    func joinPieces(_ pair: (first: EditProject.Clip, second: EditProject.Clip)) {
        edit(Self.joinOps(pair.first, pair.second)) { [weak self] _, _ in
            self?.selection = .clip(pair.first.id)
            if let said = Self.joinSays(pair.first, pair.second) { self?.show(said, error: false) }
        }
    }

    /// What one piece of two changes beside that: what comes back, and a speed that is gone.
    nonisolated static func joinSays(_ first: EditProject.Clip, _ second: EditProject.Clip) -> String? {
        let back = second.fromUs - first.toUs
        let said = [back > 0 ? "\(EditorModel.seconds(back)) between them play again" : nil, first.speed == second.speed ? nil : "all of it plays at \(speedLabel(first.speed))"].compactMap { $0 }
        return said.isEmpty ? nil : "One piece now: \(said.joined(separator: ", and "))."
    }

    nonisolated static func joinOps(_ first: EditProject.Clip, _ second: EditProject.Clip) -> [EditOp] {
        [.deleteClip(EditOp.DeleteClip(clip: second.id)), .trim(EditOp.Trim(clip: first.id, to: EditOpDiff.seconds(second.toUs)))]
    }

    /// Brings a part of the movie back that was cut out: the nearer piece grows over it, and two pieces that meet become one.
    func bringBack(fromUs: Int64, toUs: Int64) {
        guard let ops = Self.bringBackOps(fromUs: fromUs, toUs: toUs, clips: project.clips) else {
            show("This plays already.", error: false)
            return
        }
        edit(ops)
    }

    /// A hole shorter than this between two pieces is the air of a cut and no cut of its own: nobody left it there on purpose.
    nonisolated static let airUs: Int64 = 90_000

    nonisolated static func bringBackOps(fromUs: Int64, toUs: Int64, clips: [EditProject.Clip]) -> [EditOp]? {
        guard !clips.contains(where: { $0.fromUs <= fromUs && $0.toUs >= toUs }) else { return nil }
        let before = clips.indices.filter { clips[$0].fromUs < fromUs && clips[$0].toUs < toUs }.max { clips[$0].toUs < clips[$1].toUs }
        let after = clips.indices.filter { clips[$0].toUs > toUs && clips[$0].fromUs > fromUs }.min { clips[$0].fromUs < clips[$1].fromUs }
        // How much more than the part itself comes back with each of the two.
        let withBefore = before.map { toUs - clips[$0].toUs } ?? .max, withAfter = after.map { clips[$0].fromUs - fromUs } ?? .max
        let growsBefore = withBefore <= withAfter
        if let before, let after, after == before + 1, growsBefore ? toUs + airUs >= clips[after].fromUs : fromUs - airUs <= clips[before].toUs {
            if clips[before].speed == clips[after].speed { return joinOps(clips[before], clips[after]) }
            // One piece would take the first one's speed. The nearer one closes the hole instead, and both stay.
            return growsBefore ? [.trim(EditOp.Trim(clip: clips[before].id, to: EditOpDiff.seconds(clips[after].fromUs)))]
                : [.trim(EditOp.Trim(clip: clips[after].id, from: EditOpDiff.seconds(clips[before].toUs)))]
        }
        if growsBefore { return before.map { [.trim(EditOp.Trim(clip: clips[$0].id, to: EditOpDiff.seconds(toUs)))] } }
        return after.map { [.trim(EditOp.Trim(clip: clips[$0].id, from: EditOpDiff.seconds(fromUs)))] }
    }
}
