import SwiftUI

/// Zooms, texts, shapes, hidden parts and the marks of the clicks.
extension EditorModel {
    /// What a new zoom has to take. Layers that show the movie lie over the picture, so only a zoom of the whole canvas is seen there.
    var seenZoomTarget: EditProject.ZoomTarget? { project.layers?.media.contains { $0.source == .movie } == true ? .canvas : nil }

    /// The playhead goes into an item that was just added at it and is not seen whole there. `comesInUs` is how long it fades in
    /// or draws itself on.
    func goInto(_ span: (startUs: Int64, endUs: Int64), comesInUs: Int64 = 0) {
        if let outUs = Self.look(into: span, from: clock.outUs, comesInUs: comesInUs, in: project) { seek(outUs) }
    }

    /// The same for a new zoom: at its first picture nothing is closer yet.
    func goInto(_ span: (startUs: Int64, endUs: Int64), zoom id: String, of project: EditProject) {
        goInto(span, comesInUs: Int64(project.zooms.first { $0.id == id }?.easeInMs ?? 0) * 1000)
    }

    /// The first time in the movie as it plays at which an element stands there whole: a mark at its first picture is only a
    /// dot, and a text is not there yet. Nil: nothing of it plays.
    func wholeAt(_ selection: EditorSelection, _ span: (start: Int64, end: Int64)) -> Int64? {
        guard let shown = TimelineMap.shown(fromUs: span.start, toUs: span.end, in: project) else { return nil }
        let comesInUs: Int64 = switch selection {
        case let .zoom(id): project.zooms.first { $0.id == id }.map { Int64($0.easeInMs) * 1000 } ?? 0
        case let .shape(id):
            switch project.shapes?.first(where: { $0.id == id })?.appear ?? .draw {
            case .draw: ZoomState.shapeDrawUs(lengthUs: shown.playedUs)
            case .fade: ZoomState.textFadeUs(lengthUs: shown.playedUs)
            case .none: 0
            }
        case let .text(id):
            project.texts?.first { $0.id == id }.map { note in
                note.look.flatMap { project.looks?[$0] }.map { TextCardMotion.comesInUs($0, text: note.text) }
                    ?? ZoomState.textFadeInUs(note, playedUs: shown.playedUs)
            } ?? 0
        default: 0
        }
        return min((shown.startOut + shown.endOut) / 2, shown.startOut + comesInUs)
    }

    /// Where the playhead sees the item whole; nil: it does already. At the end of the movie the item ends with it, and the last
    /// picture shows nothing of it. At the first picture there is no time before it in which a text could fade in.
    nonisolated static func look(into span: (startUs: Int64, endUs: Int64), from outUs: Int64, comesInUs: Int64, in project: EditProject) -> Int64? {
        guard let shown = TimelineMap.shown(fromUs: span.startUs, toUs: span.endUs, in: project) else { return nil }
        let middle = (shown.startOut + shown.endOut) / 2
        guard (span.startUs..<span.endUs).contains(TimelineMap.sourceTime(atOutput: outUs, in: project)) else { return middle }
        let whole = min(middle, shown.startOut + comesInUs)
        // A rounded time is no reason to move the playhead.
        return outUs < whole - 10_000 ? whole : nil
    }

    /// A zoom from the playhead, two seconds long by default; the service places it after any zoom it would meet.
    func addZoom(atOutput outUs: Int64? = nil, durationUs: Int64 = 2_000_000, lane: String? = nil) {
        let span = TimelineMap.newSpan(atOutput: outUs ?? clock.outUs, lengthUs: durationUs, in: project)
        edit([.zoom(EditOp.Zoom(from: EditOpDiff.seconds(span.startUs), to: EditOpDiff.seconds(span.endUs), lane: lane, target: seenZoomTarget))]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { $0.zooms.map(\.id) }) else { return }
            self.selection = .zoom(id)
            self.tool = .zoom
            if outUs == nil { self.goInto(span, zoom: id, of: after) }
        }
    }

    /// A text at the top middle for 3 s from the playhead; the Text tab then writes and places it.
    func addText(_ text: String = "Title", atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil,
                 lead: Bool = true) {
        let span = Self.textSpan(project: project, atOutput: outUs ?? clock.outUs, lengthUs: durationUs, lead: lead)
        var op = EditOp.Text(from: EditOpDiff.seconds(span.startUs), to: EditOpDiff.seconds(span.endUs), text: text, lane: lane)
        op.y = Self.freeTextY(in: project, during: span)
        edit([.text(op)]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.texts ?? []).map(\.id) }) else { return }
            self.selectedText = id
            self.textToType = id
            self.tool = .text
            if outUs == nil { self.goInto(span, comesInUs: lead ? ZoomState.textFadeUs(lengthUs: durationUs) : 0) }
        }
    }

    /// Where a new text stands when the usual place is taken at that time: under the texts that are there. Nil is the usual
    /// place, also when there is no room under them.
    nonisolated static func freeTextY(in project: EditProject, during span: (startUs: Int64, endUs: Int64)) -> Double? {
        let usual = EditProject.TextNote.usualY
        var y = usual
        for text in (project.texts ?? []).filter({ $0.startUs < span.endUs && $0.endUs > span.startUs && abs($0.x - 0.5) < 0.3 }).sorted(by: { $0.y < $1.y }) {
            let lines = Double(text.text.split(separator: "\n", omittingEmptySubsequences: false).count)
            // Half of each of them, with their plates, and a little air.
            let apart = (text.size * lines + EditProject.TextNote.usualSize) * 0.65 + 0.02
            if abs(text.y - y) < apart { y = text.y + apart }
        }
        return y == usual || y > 0.9 ? nil : (y * 1000).rounded() / 1000
    }

    /// The source range of a text added at output time `outUs`: from `textStart`, or where `newSpan` puts an item that
    /// would hardly play.
    nonisolated static func textSpan(project: EditProject, atOutput outUs: Int64, lengthUs: Int64, lead: Bool) -> (startUs: Int64, endUs: Int64) {
        ledSpan(project: project, atOutput: outUs, lengthUs: lengthUs, comesInUs: lead ? ZoomState.textFadeUs(lengthUs: lengthUs) : 0)
    }

    /// The source range of a mark added at output time `outUs`. At the playhead (`lead`) it starts as much earlier as it
    /// takes to draw itself on, as a text does: else the paused frame shows only the tip of a new arrow.
    nonisolated static func shapeSpan(project: EditProject, atOutput outUs: Int64, lengthUs: Int64, lead: Bool) -> (startUs: Int64, endUs: Int64) {
        ledSpan(project: project, atOutput: outUs, lengthUs: lengthUs, comesInUs: lead ? ZoomState.shapeDrawUs(lengthUs: lengthUs) : 0)
    }

    /// An item that is seen whole at `outUs`: it starts by `comesInUs` earlier.
    nonisolated static func ledSpan(project: EditProject, atOutput outUs: Int64, lengthUs: Int64, comesInUs: Int64) -> (startUs: Int64, endUs: Int64) {
        let at = TimelineMap.sourceTime(atOutput: outUs, in: project), span = TimelineMap.newSpan(atOutput: outUs, lengthUs: lengthUs, in: project)
        guard span.startUs == at, span.endUs == at + lengthUs else { return span }
        let start = ledStart(project: project, atOutput: outUs, comesInUs: comesInUs)
        return (start, start + lengthUs)
    }

    /// Where an item added at output time `outUs` starts in source time. At the playhead it takes `comesInUs` to come in
    /// (`ZoomState.texts`, in the movie as it plays), so it starts that much earlier in what plays and the paused frame
    /// shows it whole in a sped-up part too; never before the clip that plays at the playhead, because the time before it
    /// is cut. From a dragged range it starts where the range does, as every other kind the popover adds.
    private nonisolated static func ledStart(project: EditProject, atOutput outUs: Int64, comesInUs: Int64) -> Int64 {
        let at = TimelineMap.sourceTime(atOutput: outUs, in: project)
        guard comesInUs > 0 else { return at }
        let early = TimelineMap.sourceTime(atOutput: max(0, outUs - comesInUs), in: project)
        guard let clip = TimelineMap.clip(atOutput: outUs, in: project)?.clip else { return early }
        return min(at, max(clip.fromUs, early))
    }

    /// Each recording marker in the kept movie as a 2.5 s step title, "1. Open the settings", in one undo step: the
    /// REPL's titleMarkers() on the service.
    /// The step titles titleMarkers adds without the service, as markerTitleOps in project.ts does: one per marker
    /// in the kept movie, playing 2.5 s of the finished movie (a cut or a speed-up after the marker moves its end later
    /// in source time), ending by the next marker's title. A marker with a text starting within 0.1 s keeps it.
    nonisolated static func markerTitleTexts(_ markers: [(us: Int64, label: String)], in project: EditProject) -> [EditOp.Text] {
        let kept = markers.compactMap { marker in
            TimelineMap.outputTime(ofSource: marker.us, in: project).map { (marker: marker, outUs: $0) }
        }
        let starts = kept.map(\.marker.us)
        return kept.enumerated().compactMap { index, entry in
            let marker = entry.marker
            guard !(project.texts ?? []).contains(where: { abs($0.startUs - marker.us) <= 100_000 }) else { return nil }
            let nextUs = starts.first { $0 > marker.us } ?? project.source.durationUs
            let playedEndUs = TimelineMap.sourceTime(atOutput: entry.outUs + 2_500_000, in: project)
            let endUs = min(playedEndUs, nextUs, project.source.durationUs)
            guard endUs > marker.us else { return nil }
            return EditOp.Text(from: EditOpDiff.seconds(marker.us), to: EditOpDiff.seconds(endUs),
                text: String("\(index + 1). \(marker.label)".prefix(200)))
        }
    }

    func titleMarkers() {
        if !session.isOnline {
            let ops = Self.markerTitleTexts(markers.map { (us: $0.us, label: $0.label) }, in: project).map(EditOp.text)
            guard !ops.isEmpty else {
                show("No new marker titles in the kept movie.", error: false)
                return
            }
            edit(ops) { [weak self] _, _ in self?.tool = .text }
            return
        }
        movie("titleMarkers", argv: []) { [weak self] result, _ in
            guard let self else { return }
            switch result {
            case .success:
                self.tool = .text
                self.show("Added the step titles; ⌘Z takes them back.", error: false)
            case let .failure(failure): self.show(failure.reason, error: false)
            }
        }
    }

    /// A 3 s arrow, box or circle from the playhead; the service places it where the pointer is then (an arrow
    /// points at it, a box or circle goes round it), else in the middle.
    func addShape(_ kind: EditProject.ShapeKind, atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil) {
        let span = Self.shapeSpan(project: project, atOutput: outUs ?? clock.outUs, lengthUs: durationUs, lead: outUs == nil)
        let op = EditOp.Shape(from: EditOpDiff.seconds(span.startUs), to: EditOpDiff.seconds(span.endUs), kind: kind, lane: lane)
        edit([.shape(op)]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.shapes ?? []).map(\.id) }) else { return }
            self.selectedShape = id
            self.tool = .mark
            if outUs == nil { self.goInto(span, comesInUs: ZoomState.shapeDrawUs(lengthUs: durationUs)) }
        }
    }

    func updateShape(_ id: String, _ change: (inout EditProject.Shape) -> Void) {
        self.change { project in
            guard var list = project.shapes, let index = list.firstIndex(where: { $0.id == id }) else { return }
            change(&list[index])
            project.shapes = list
        }
    }

    /// The shape starts at the playhead and keeps its length.
    func moveShapeStart(_ id: String) {
        edit([.retime(EditOp.Retime(id: id, at: playheadSourceSeconds))])
    }

    func deleteShape(_ id: String) {
        if selectedShape == id { selectedShape = nil }
        edit([.unshape(EditOp.Unshape(id: id))])
    }

    /// With keys a new place, size, opacity or turn is a key at the playhead.
    func updateText(_ id: String, _ change: (inout EditProject.TextNote) -> Void) {
        let us = restUs
        self.change { project in
            guard var list = project.texts, let index = list.firstIndex(where: { $0.id == id }) else { return }
            list[index] = list[index].changed(atSourceUs: us, change)
            project.texts = list
        }
    }

    func deleteText(_ id: String) {
        if selectedText == id { selectedText = nil }
        edit([.untext(EditOp.Untext(id: id))])
    }

    /// A 3 s spotlight from the playhead: on the pointer when the recording has a cursor track, else in the middle.
    func addSpotlight(atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil) {
        addRedaction(rect: CGRect(x: 0.4, y: 0.4, width: 0.2, height: 0.2), style: .spotlight, follow: cursor != nil,
                     atOutput: outUs, durationUs: durationUs, lane: lane)
    }

    /// Hides a part of the picture (the middle, or a rectangle drawn on the preview, 0...1 of the source) for 3 s from
    /// the playhead; the Hide tab then moves and sizes it.
    func addRedaction(rect: CGRect = CGRect(x: 0.35, y: 0.42, width: 0.3, height: 0.16), style: EditProject.RedactionStyle = .blur,
                      follow: Bool = false, atOutput outUs: Int64? = nil, durationUs: Int64 = 3_000_000, lane: String? = nil) {
        let span = TimelineMap.newSpan(atOutput: outUs ?? clock.outUs, lengthUs: durationUs, in: project)
        let from = EditOpDiff.seconds(span.startUs), to = EditOpDiff.seconds(span.endUs)
        let op: EditOp = style == .spotlight
            ? .spotlight(EditOp.Spotlight(from: from, to: to, rect: EditOp.Rect(rect), follow: follow ? true : nil, lane: lane))
            : .redact(EditOp.Redact(from: from, to: to, rect: EditOp.Rect(rect), style: style, follow: follow ? true : nil, lane: lane))
        edit([op]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.redactions ?? []).map(\.id) }) else { return }
            self.selectedRedaction = id
            self.tool = .hide
            if outUs == nil { self.goInto(span) }
        }
    }

    func updateRedaction(_ id: String, _ change: (inout EditProject.Redaction) -> Void) {
        self.change { project in
            guard var list = project.redactions, let index = list.firstIndex(where: { $0.id == id }) else { return }
            change(&list[index])
            project.redactions = list
        }
    }

    func deleteRedaction(_ id: String) {
        if selectedRedaction == id { selectedRedaction = nil }
        edit([.unredact(EditOp.Unredact(id: id))])
    }

    /// With keys a new strength or aim is a key at the playhead.
    func updateZoom(_ id: String, _ change: (inout EditProject.Zoom) -> Void) {
        let us = restUs
        self.change { project in
            guard let index = project.zooms.firstIndex(where: { $0.id == id }) else { return }
            project.zooms[index] = project.zooms[index].changed(atSourceUs: us, change)
        }
    }

    /// Every zoom on zoom `id`'s target takes its level. A canvas zoom scales the whole framed export and a picture zoom
    /// the movie inside it, so one level means another view on each, and one never sets the other.
    func applyScaleToAll(of id: String) {
        guard let source = project.zooms.first(where: { $0.id == id }) else { return }
        change { project in
            for index in project.zooms.indices where Self.sameTarget(project.zooms[index], source) {
                project.zooms[index].scale = source.scale
            }
        }
    }

    /// Both zooms are canvas zooms, or both zoom inside the picture (nil is the picture).
    static func sameTarget(_ a: EditProject.Zoom, _ b: EditProject.Zoom) -> Bool {
        (a.target ?? .picture) == (b.target ?? .picture)
    }

    /// A zoom moved or resized in time (a drag, ⌥← and ⌥→); the service keeps it clear of its neighbours.
    func moveZoom(_ id: String, startUs: Int64, endUs: Int64) {
        continuous("zoom-time:\(id)", [.retime(EditOp.Retime(id: id, from: EditOpDiff.seconds(startUs), to: EditOpDiff.seconds(endUs)))])
    }

    /// One zoom on every click of the cursor track (the `autoZoom` op): clicks closer than 3 s share a zoom, which
    /// starts 0.6 s before its first click and holds 1.6 s after its last; it replaces only an earlier auto zoom's
    /// zooms (origin "auto"), so the user's zooms stay.
    func autoZoom() {
        let clicks = cursor?.clicks.count ?? 0
        edit([.autoZoom(EditOp.AutoZoom())], then: { [weak self] before, after in
            let had = Set(before.zooms.map(\.id))
            let added = after.zooms.filter { !had.contains($0.id) }.count
            self?.show("Added \(Plural.count(added, "zoom")) from \(Plural.count(clicks, "click")).", error: false)
        }, failed: { [weak self] reason in
            self?.show(reason, error: false)
        })
    }

    /// The circles Circle every click made: a circle that starts within 0.1 s of a recorded click (whether the Remove
    /// button shows; the `removeClickCircles` op decides what goes).
    var clickCircles: [EditProject.Shape] {
        let clicks = (cursor?.clicks ?? []).map { Int64(($0.ms * 1000).rounded()) }
        return (project.shapes ?? []).filter { shape in
            shape.kind == .circle && clicks.contains { abs($0 - shape.startUs) <= 100_000 }
        }
    }

    /// Takes every click circle out in one undo step; other shapes stay.
    func removeClickCircles() {
        edit([.removeClickCircles(EditOp.RemoveClickCircles())]) { [weak self] before, after in
            guard let self else { return }
            let removed = (before.shapes?.count ?? 0) - (after.shapes?.count ?? 0)
            if let selected = self.selectedShape, !(after.shapes ?? []).contains(where: { $0.id == selected }) { self.selection = .none }
            self.show("Removed \(Plural.count(removed, "click circle")); ⌘Z puts them back.", error: false)
        }
    }

    /// A circle at every recorded click (the `annotateClicks` op, the REPL's annotateClicks), one ⌘Z away.
    func markClicks() {
        guard !isMarkingClicks else { return }
        isMarkingClicks = true
        edit([.annotateClicks(EditOp.AnnotateClicks())], then: { [weak self] before, after in
            guard let self else { return }
            self.isMarkingClicks = false
            let added = (after.shapes?.count ?? 0) - (before.shapes?.count ?? 0)
            self.tool = .mark
            let both = after.clicks?.highlight == true
                ? " Click rings are on too (Cursor and Clicks), so each click shows two rings." : ""
            self.show(added > 0 ? "Circled \(Plural.count(added, "click")); ⌘Z takes them back.\(both)" : "Every click has its circle already.",
                      error: false)
        }, failed: { [weak self] reason in
            self?.isMarkingClicks = false
            self?.show(reason, error: true)
        })
    }
}
