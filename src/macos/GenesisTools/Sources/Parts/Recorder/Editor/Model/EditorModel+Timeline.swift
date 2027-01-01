import AppKit
import SwiftUI

/// Cuts, trims, snapping, markers and the marked part.
extension EditorModel {
    /// Source seconds of the playhead, as the ops take them.
    var playheadSourceSeconds: Double { EditOpDiff.seconds(TimelineMap.sourceTime(atOutput: clock.outUs, in: project)) }

    /// A press on a piece puts the playhead a little behind its start, and a split there left a piece of 0.0 s in the list.
    private static let splitEdgeUs: Int64 = 60_000

    func splitAtPlayhead() {
        let at = TimelineMap.sourceTime(atOutput: clock.outUs, in: project)
        guard TimelineMap.canSplit(project, atOutput: clock.outUs), let piece = TimelineMap.clip(atOutput: clock.outUs, in: project)?.clip,
              at - piece.fromUs >= Self.splitEdgeUs, piece.toUs - at >= Self.splitEdgeUs else {
            show("The playhead is at the edge of a piece. Put it where the piece shall be split.", error: false)
            return
        }
        edit([.split(EditOp.Split(at: playheadSourceSeconds))])
    }

    /// `[` / `]`: cuts the clip under the playhead from its start to here, or from here to its end.
    /// [ and ]: with a zoom, hidden part, text or shape selected, its start or end moves to the playhead; otherwise the
    /// clip under the playhead is trimmed there.
    func trimToPlayhead(_ side: TimelineMap.TrimSide) {
        let at = TimelineMap.sourceTime(atOutput: clock.outUs, in: project)
        if let (id, span) = selectedSpan {
            // The playhead must be inside the selection, so [ and ] only ever shorten it.
            guard at > span.start, at < span.end else {
                show("Put the playhead inside the selection to trim it there.", error: false)
                return
            }
            let seconds = EditOpDiff.seconds(at)
            edit([.retime(side == .start ? EditOp.Retime(id: id, from: seconds) : EditOp.Retime(id: id, to: seconds))])
            return
        }
        guard TimelineMap.canSplit(project, atOutput: clock.outUs), let placed = TimelineMap.clip(atOutput: clock.outUs, in: project) else {
            show("Nothing to trim here: the playhead is at the edge of a clip.", error: false)
            return
        }
        let range = side == .start ? (placed.clip.fromUs, at) : (at, placed.clip.toUs)
        let playhead = side == .start ? placed.outStartUs : clock.outUs
        edit([.cut(EditOp.Cut(from: EditOpDiff.seconds(range.0), to: EditOpDiff.seconds(range.1)))]) { [weak self] _, _ in
            self?.seek(playhead)
        }
    }

    /// Every marker, the recording's and the edit's own (`markers` in edit.json), in source order: the marks lane, the
    /// step titles and the chapters read both, as `markersOf` does.
    var markers: [(us: Int64, label: String, id: String?)] {
        let recorded = recordingMarkers.map { (us: $0.us, label: $0.label, id: Optional<String>.none) }
        let edited = (project.markers ?? []).map { (us: $0.atUs, label: $0.label, id: Optional($0.id)) }
        return edited.isEmpty ? recorded : (recorded + edited).sorted { $0.us < $1.us }
    }

    /// Reads the markers the recorder wrote into the recording's manifest; a plain movie has none.
    nonisolated static func readMarkers(video: String) -> [(us: Int64, label: String)] {
        let span = HubPerf.begin("recorder.manifest.markers")
        defer { span.end() }
        let manifest = URL(fileURLWithPath: video).deletingLastPathComponent().appendingPathComponent("recording.json")
        guard let data = try? Data(contentsOf: manifest),
              let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = (root["settings"] as? [String: Any])?["markers"] as? [[String: Any]] else { return [] }
        return list.compactMap { row in
            guard let ms = (row["atMs"] as? NSNumber)?.doubleValue, let label = row["label"] as? String else { return nil }
            return (Int64(ms * 1000), label)
        }
    }

    /// The marked part, the missing end being the edit's start or end; nil when no mark is set or it is empty.
    var exportPart: (fromUs: Int64, toUs: Int64)? {
        guard partInUs != nil || partOutUs != nil else { return nil }
        let from = min(partInUs ?? 0, durationUs), to = min(partOutUs ?? durationUs, durationUs)
        return to - from >= TimelineMap.minimumClipUs ? (from, to) : nil
    }

    func markIn() {
        partInUs = clock.outUs
        if let out = partOutUs, out <= clock.outUs { partOutUs = nil }
        show("The part starts at \(formatClock(clock.outUs, tenths: true)); O sets its end.", error: false)
    }

    func markOut() {
        partOutUs = clock.outUs
        if let start = partInUs, start >= clock.outUs { partInUs = nil }
        show("The part ends at \(formatClock(clock.outUs, tenths: true)); the export writes only the part.", error: false)
    }

    func clearPart() {
        partInUs = nil
        partOutUs = nil
    }

    /// ⇧⌫: cuts the part between I and O out of the edit and puts the playhead where it was.
    func cutPart() {
        guard let part = exportPart else {
            show("Set a part with I and O first; ⇧⌫ cuts what plays between them.", error: false)
            return
        }
        let op = EditOp.RangeAction(from: EditOpDiff.seconds(part.fromUs), to: EditOpDiff.seconds(part.toUs), action: "cut")
        edit([.range(op)], then: { [weak self] _, _ in
            guard let self else { return }
            self.clearPart()
            self.seek(part.fromUs)
            self.show("Cut \(formatClock(part.toUs - part.fromUs, tenths: true)); ⌘Z puts it back.", error: false)
        }, failed: { [weak self] reason in
            self?.show("Nothing was cut: \(reason)", error: false)
        })
    }

    /// Keeps only what plays between I and O.
    func keepPart() {
        guard let part = exportPart else {
            show("Set a part with I and O first.", error: false)
            return
        }
        let op = EditOp.RangeAction(from: EditOpDiff.seconds(part.fromUs), to: EditOpDiff.seconds(part.toUs), action: "keep")
        edit([.range(op)]) { [weak self] _, _ in
            self?.clearPart()
            self?.seek(0)
        }
    }

    /// On by default: a dragged zoom, hidden part, text or clip edge snaps to the playhead, the clip edges, the
    /// markers and the other items' edges within `snapPoints`. View → Snap While Dragging turns it off.
    static let snapKey = "recorder.timeline.snap"
    /// On by default: the trackpad taps once each time a dragged edge lands on a target. View → Tap When Snapping.
    static let snapHapticKey = "recorder.timeline.snapHaptic"
    static let snapPoints = 7.0

    /// Every source time a drag can snap to, but the dragged item's own edges.
    private func snapTargets(excluding id: String?) -> [Int64] {
        var targets = [TimelineMap.sourceTime(atOutput: clock.outUs, in: project)]
        targets += project.clips.filter { $0.id != id }.flatMap { [$0.fromUs, $0.toUs] }
        targets += markers.map(\.us)
        targets += project.zooms.filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        targets += (project.redactions ?? []).filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        targets += (project.texts ?? []).filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        targets += (project.shapes ?? []).filter { $0.id != id }.flatMap { [$0.startUs, $0.endUs] }
        return targets
    }

    /// A dragged edge at `us` (source), moved onto a target close enough on screen; the guide shows where.
    /// ⌘ held during the drag places the edge freely, as in Final Cut and Keynote.
    func snapped(_ us: Int64, excluding id: String?) -> Int64 { snapTarget(us, excluding: id) ?? us }

    /// What an edge at `us` holds on to, or nil: then the hand decides. The guide shows it.
    private func snapTarget(_ us: Int64, excluding id: String?) -> Int64? {
        guard UserDefaults.standard.flag(Self.snapKey, true),
              !NSEvent.modifierFlags.contains(.command) else {
            snapGuideUs = nil
            return nil
        }
        let pointsPerSecond = pointsPerSecond > 0 ? pointsPerSecond : fittedPointsPerSecond
        let tolerance = Int64(Self.snapPoints / max(1, pointsPerSecond) * 1_000_000)
        let target = TimelineMap.snap(us, to: snapTargets(excluding: id), toleranceUs: tolerance)
        if let target, target != snapGuideUs, UserDefaults.standard.flag(Self.snapHapticKey, true) {
            NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now)
        }
        snapGuideUs = target
        return target
    }

    /// A dragged item from `start` to `end` (source), moved so the edge nearer a target lands on it.
    func snappedMove(start: Int64, end: Int64, excluding id: String?) -> Int64 {
        TimelineSnap.shift(start: start, end: end) { snapTarget($0, excluding: id) }
    }

    func endSnap() {
        snapGuideUs = nil
    }

    /// A clip edge dragged (source microseconds); the service holds it inside the movie and a frame long.
    func trimClip(_ id: String, fromUs: Int64? = nil, toUs: Int64? = nil) {
        continuous("clip-edge:\(id)", [.trim(EditOp.Trim(clip: id, from: fromUs.map(EditOpDiff.seconds), to: toUs.map(EditOpDiff.seconds)))])
    }

    func setSpeed(_ id: String, _ speed: Double) {
        edit([.clipSpeed(EditOp.ClipSpeed(clip: id, factor: speed))])
    }

    /// Cuts the still, silent parts, or with `speed` plays them that much faster (so time is seen to pass).
    /// Opinionated, so settings: how long a still, silent stretch must be (2 s), and what happens to it (cut, or
    /// played 4×, 8× or 16× faster). The Clip tab sets both.
    static let idleMinKey = "recorder.idle.minSeconds"
    static let idleSpeedKey = "recorder.idle.speed"

    func removeIdle(speed: Int? = nil) {
        guard !isRemovingIdle else { return }
        isRemovingIdle = true
        show("Looking for parts where nothing moves and nothing is heard…", error: false)
        let minSeconds = UserDefaults.standard.object(forKey: Self.idleMinKey) as? Double ?? 2
        let op = EditOp.RemoveIdle(minSeconds: minSeconds, speed: speed.map(Double.init))
        applyOps(EditOp.json([.removeIdle(op)])) { [weak self] result in
            guard let self else { return }
            self.isRemovingIdle = false
            switch result {
            case let .success(saved):
                let verb = speed.map { "Sped up the still, silent parts \($0)×, saving" } ?? "Removed"
                self.show(saved > 0 ? "\(verb) \(formatClock(saved, tenths: true)) of still, silent parts; ⌘Z brings them back."
                                    : "No still, silent part of \(NumberWords.plain(minSeconds, 1)) s or more was found.", error: false)
            case let .failure(failure): self.show("Nothing was cut: \(failure.reason)", error: true)
            }
        }
    }
}
