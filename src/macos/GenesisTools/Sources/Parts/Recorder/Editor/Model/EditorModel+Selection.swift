import SwiftUI

/// What is selected, and the keys that move, step through, copy and delete it.
extension EditorModel {
    /// The arrow keys: with a shape selected they nudge it by 0.2 % of the picture (⇧: 2 %); otherwise ← and → step
    /// a frame (⇧: a second) and ↑ ↓ do nothing. Esc deselects, which gives the keys back to the frame steps.
    func arrowKey(dx: Int, dy: Int, shift: Bool) {
        if dy != 0, let focus = focusedEditorRow {
            let ids = focus.isLayer ? layerRows.map(\.id) : soundRows.map(\.id)
            if let i = ids.firstIndex(of: focus.id), ids.indices.contains(i + dy) {
                let next = focus.withID(ids[i + dy])
                requestedRowFocus = next
                if next.isLayer { selectLayer(next.id) }
            }
            return
        }
        if let id = selectedShape {
            let amount = shift ? 0.02 : 0.002
            nudgeShape(id, dx: Double(dx) * amount, dy: Double(dy) * amount)
            return
        }

        if dx != 0 { step(frames: dx * (shift ? Self.framesPerSecond(frameUs: frameUs) : 1)) }
    }

    /// ⌥← and ⌥→: the selected zoom, hidden part, text, shape or camera part starts `byUs` earlier or later, its
    /// length kept (the `retime` op's `by`, which holds it inside the recording; a zoom stays clear of the others).
    /// Key repeats are one move and one undo step. A clip or no selection says what to select.
    func moveSelectionInTime(byUs delta: Int64) {
        if case let .clip(piece) = selection { return movePiece(piece, by: delta < 0 ? -1 : 1) }
        let id: String
        switch selection {
        case let .zoom(item), let .redaction(item), let .text(item), let .shape(item), let .cameraHide(item): id = item
        case .clip, .join, .sound, .colour, .marker, .layer, .none:
            show("Select a zoom, hidden part, text or shape to move it in time.", error: false)
            return
        }
        let key = "move:\(id)"
        let offset = (gesture?.key == key ? gesture?.offsetUs ?? 0 : 0) + delta
        continuous(key, [.retime(EditOp.Retime(id: id, by: EditOpDiff.seconds(offset)))])
        gesture?.offsetUs = offset
    }

    /// One zoom, hidden part, text or shape on the timeline, for walking them in time order.
    struct TimelineItem: Equatable {
        let selection: EditorSelection
        /// Where it starts in the output, so a part inside a cut sorts where its first shown frame plays.
        let startUs: Int64
    }

    /// Every zoom, hidden part, text and shape, ordered by output start (ties keep the lane order, top lane first).
    var timelineItems: [TimelineItem] {
        func at(_ sourceUs: Int64) -> Int64 { TimelineMap.outputTime(ofSource: sourceUs, in: project) ?? sourceUs }
        let items: [TimelineItem] =
            project.zooms.map { TimelineItem(selection: .zoom($0.id), startUs: at($0.startUs)) }
            + (project.redactions ?? []).map { TimelineItem(selection: .redaction($0.id), startUs: at($0.startUs)) }
            + (project.texts ?? []).map { TimelineItem(selection: .text($0.id), startUs: at($0.startUs)) }
            + (project.shapes ?? []).map { TimelineItem(selection: .shape($0.id), startUs: at($0.startUs)) }
        return items.enumerated().sorted { ($0.element.startUs, $0.offset) < ($1.element.startUs, $1.offset) }.map(\.element)
    }

    /// The item after (or before) `current` in `items`; with nothing of the timeline selected, the first item that
    /// starts at or after the playhead (or the last one that starts before it). Nil at either end, with no wrap.
    nonisolated static func adjacent(in items: [TimelineItem], current: EditorSelection, playheadUs: Int64, forward: Bool) -> TimelineItem? {
        if let index = items.firstIndex(where: { $0.selection == current }) {
            let next = index + (forward ? 1 : -1)
            return items.indices.contains(next) ? items[next] : nil
        }
        return forward ? items.first { $0.startUs >= playheadUs } : items.last { $0.startUs < playheadUs }
    }

    /// ⌥↓ and ⌥↑: select the next or previous zoom, hidden part, text or shape in time order, open its tool
    /// and move the playhead to where it is first seen whole, so the keyboard alone can walk every edit.
    func selectAdjacentItem(forward: Bool) {
        if case let .join(id) = selection {
            let joins = seenJoins, at = joins.first { $0.id == id }?.atUs ?? 0
            guard let next = forward ? joins.first(where: { $0.atUs > at }) : joins.last(where: { $0.atUs < at }) else {
                show(forward ? "This is the last join." : "This is the first join.", error: false)
                return
            }
            player.pause()
            choose(ItemRef(kind: "join", id: next.id))
            return
        }
        let items = timelineItems
        guard !items.isEmpty else {
            show("There is no zoom, hidden part, text or shape to select.", error: false)
            return
        }
        guard let item = Self.adjacent(in: items, current: selection, playheadUs: clock.outUs, forward: forward) else {
            show(forward ? "This is the last item on the timeline." : "This is the first item on the timeline.", error: false)
            return
        }
        selection = item.selection
        if let owner = tool(of: item.selection) { tool = owner }
        player.pause()
        seek(selectedSpan.flatMap { wholeAt(item.selection, $0.1) } ?? item.startUs)
    }

    /// Moves a whole shape, or only its start (`point: 1`) or end (`point: 2`), held inside the picture.
    func nudgeShape(_ id: String, dx: Double, dy: Double, point: Int? = nil) {
        guard let shape = project.shapes?.first(where: { $0.id == id }) else { return }
        let xs = point == 1 ? [shape.x1] : point == 2 ? [shape.x2] : [shape.x1, shape.x2]
        let ys = point == 1 ? [shape.y1] : point == 2 ? [shape.y2] : [shape.y1, shape.y2]
        let mx = min(max(dx, -(xs.min() ?? 0)), 1 - (xs.max() ?? 1))
        let my = min(max(dy, -(ys.min() ?? 0)), 1 - (ys.max() ?? 1))
        updateShape(id) {
            if point != 2 { $0.x1 += mx; $0.y1 += my }
            if point != 1 { $0.x2 += mx; $0.y2 += my }
        }
    }

    /// The id, start and end of the selected zoom, hidden part, text, shape or camera part; nil for a clip or nothing.
    var selectedSpan: (String, (start: Int64, end: Int64))? {
        switch selection {
        case let .zoom(id): return project.zooms.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .redaction(id): return project.redactions?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .text(id): return project.texts?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .shape(id): return project.shapes?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .cameraHide(id): return project.camera?.hidden.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case let .colour(id): return project.grade?.stretches?.first { $0.id == id }.map { (id, ($0.startUs, $0.endUs)) }
        case .clip, .join, .sound, .marker, .layer, .none: return nil
        }
    }

    func selectMarker(id: String?, atUs: Int64) {
        selection = .marker(id: id, atUs: atUs)
        if let out = TimelineMap.outputTime(ofSource: atUs, in: project) { seek(out) }
    }

    func deleteSelection() { delete(selection) }

    /// A page names what it shows: in the Clips window a thing that was chosen in a list is not the selection of this editor.
    func delete(_ deleted: EditorSelection) {
        let op: EditOp
        switch deleted {
        case let .clip(id): op = .deleteClip(EditOp.DeleteClip(clip: id))
        case let .join(id):
            // The join stays: what goes is its transition.
            setTransition(.id(EditProject.Transition.cut), for: .one(id))
            return
        case let .zoom(id): op = .unzoom(EditOp.Unzoom(id: id))
        case let .redaction(id): op = .unredact(EditOp.Unredact(id: id))
        case let .text(id): op = .untext(EditOp.Untext(id: id))
        case let .shape(id): op = .unshape(EditOp.Unshape(id: id))
        case let .layer(id):
            guard id != EditProject.cameraLayerID else {
                edit([.layer(.init(id: id, hidden: true))])
                return
            }
            op = .layerRemove(.init(id: id))
        case let .cameraHide(id): op = .cameraShow(EditOp.CameraShow(id: id))
        case let .colour(id): op = .ungrade(EditOp.Ungrade(id: id))
        case let .marker(id, _):
            guard let id else {
                show("This marker belongs to the recording and cannot be deleted here.", error: false)
                return
            }
            deleteMarker(id)
            return
        case .none:
            if tool == .words { cutPickedWords() }
            return
        case let .sound(id):
            guard let row = soundRows.first(where: { $0.id == id }) else { return }
            // The sound of the movie itself cannot go: it is turned off.
            op = row.voiceover.map { .unvoiceover(EditOp.Unvoiceover(id: $0.id)) } ?? (row.music == nil ? .audioLane(.init(id: id, muted: true)) : .music(EditOp.Music(enabled: false)))
        }
        edit([op]) { [weak self] _, _ in
            if self?.selection == deleted { self?.selection = .none }
        }
    }

    /// A copy of the selected zoom, hidden part, text, shape or camera part right after the original, selected (⌘D).
    func duplicateSelection() {
        let id: String
        switch selection {
        case let .zoom(item), let .redaction(item), let .text(item), let .shape(item), let .cameraHide(item): id = item
        case .clip, .join, .sound, .colour, .marker, .layer, .none:
            show("Select a zoom, a hidden part or a text to duplicate it.", error: false)
            return
        }
        let kind = selection
        edit([.duplicate(EditOp.Duplicate(id: id))]) { [weak self] before, after in
            guard let self else { return }
            switch kind {
            case .zoom: Self.addedID(before, after, { $0.zooms.map(\.id) }).map { self.selection = .zoom($0) }
            case .redaction: Self.addedID(before, after, { ($0.redactions ?? []).map(\.id) }).map { self.selection = .redaction($0) }
            case .text: Self.addedID(before, after, { ($0.texts ?? []).map(\.id) }).map { self.selection = .text($0) }
            case .shape: Self.addedID(before, after, { ($0.shapes ?? []).map(\.id) }).map { self.selection = .shape($0) }
            case .cameraHide: Self.addedID(before, after, { ($0.camera?.hidden ?? []).map(\.id) }).map { self.selection = .cameraHide($0) }
            case .clip, .join, .sound, .colour, .marker, .layer, .none: break
            }
        }
    }

    /// The redaction the Hide tab edits: the `.redaction` case of the one selection.
    var selectedRedaction: String? {
        get { if case let .redaction(id) = selection { id } else { nil } }
        set {
            if let newValue {
                selection = .redaction(newValue)
            } else if selectedRedaction != nil {
                selection = .none
            }
        }
    }

    /// The text the Text tab edits: the `.text` case of the one selection.
    var selectedText: String? {
        get { if case let .text(id) = selection { id } else { nil } }
        set {
            if let newValue {
                selection = .text(newValue)
            } else if selectedText != nil {
                selection = .none
            }
        }
    }

    var selectedShape: String? {
        get { if case let .shape(id) = selection { id } else { nil } }
        set {
            if let newValue {
                selection = .shape(newValue)
            } else if selectedShape != nil {
                selection = .none
            }
        }
    }
}
