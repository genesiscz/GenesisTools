import SwiftUI

/// The look of one element for others of its kind: how it is drawn, how large it is and how it moves (src/clips/lib/copy-look.ts has
/// the same rule for the clips).
extension EditorModel {
    /// The other elements of the same kind. A note and a text are two kinds: the look of one is wrong on the other.
    func alike(_ ref: ItemRef) -> [CopyLookPanel.Row] {
        func rows<Thing>(_ list: [Thing], _ id: (Thing) -> String, _ title: (Thing) -> String, _ startUs: (Thing) -> Int64) -> [CopyLookPanel.Row] {
            list.filter { id($0) != ref.id }.sorted { startUs($0) < startUs($1) }
                .map { .init(id($0), title($0), note: formatClock(TimelineMap.outputTime(ofSource: startUs($0), in: project) ?? startUs($0))) }
        }
        switch ref.kind {
        case "text", "note": return rows((project.texts ?? []).filter { isNote($0.id) == (ref.kind == "note") }, \.id, { $0.text.replacingOccurrences(of: "\n", with: ", ") }, \.startUs)
        case "layer": return rows((project.layers?.media ?? []).filter { $0.source != .movie }, \.id, \.displayName, \.startUs)
        case "zoom": return rows(project.zooms, \.id, { NumberWords.times($0.scale) }, \.startUs)
        case "shape": return rows(project.shapes ?? [], \.id, { $0.kind.rawValue.capitalized }, \.startUs)
        case "redaction": return rows(project.redactions ?? [], \.id, { $0.label ?? $0.style.rawValue.capitalized }, \.startUs)
        default: return []
        }
    }

    func copyLook(of ref: ItemRef, to ids: Set<String>) {
        let ops = Self.lookOps(of: ref, to: ids, in: project)
        guard !ops.isEmpty else { return }
        edit(ops) { [weak self] _, _ in self?.show("\(Plural.count(ids.count, "more element")) \(ids.count == 1 ? "looks" : "look") like it now. ⌘Z takes it back.", error: false) }
    }

    nonisolated static func lookOps(of ref: ItemRef, to ids: Set<String>, in project: EditProject) -> [EditOp] {
        func others<Thing: Identifiable>(_ list: [Thing]?) -> [Thing] where Thing.ID == String { (list ?? []).filter { ids.contains($0.id) && $0.id != ref.id } }
        /// Its keys at the place and in the time of another one.
        func track<Thing: KeyedThing>(_ from: Thing, _ to: Thing) -> MotionTrack? { from.motion?.isByHand == true ? from.motion?.carried(from: from.startUs, to: to.span, at: to.place) : nil }
        switch ref.kind {
        case "text", "note":
            guard let from = project.texts?.first(where: { $0.id == ref.id }) else { return [] }
            return others(project.texts).map { to in
                var op = EditOp.SetText(id: to.id, size: from.size, look: from.look ?? "none", color: from.color ?? "none", opacity: from.opacity ?? 1, turn: from.turn ?? 0)
                if from.look == nil { op.style = from.style }
                if from.animate != to.animate { op.animate = EditOp.Animate(kind: from.animate?.kind ?? .fade, ms: from.animate?.ms) }
                var moved = to
                moved.motion = track(from, to)
                if let keys = moved.track { op.track = .some(keys.map { .init(at: EditOpDiff.seconds($0.atUs), x: $0.x, y: $0.y, size: $0.size, opacity: $0.opacity, turn: $0.turn, ease: $0.ease) }) }
                // One that stands still: the other stops moving too. Keys measured in the movie are no movement of its own.
                else if to.motion?.isByHand == true { op.track = EditOp.OrNone.none }
                // The colour of the marked word draws over the look, so it goes too; which word is marked is its own.
                if let marked = to.accent, marked.color != from.accent?.color { op.accent = .some(EditProject.TextAccent(word: marked.word, color: from.accent?.color)) }
                return .setText(op)
            }
        case "layer":
            guard let from = project.layers?.media.first(where: { $0.id == ref.id }) else { return [] }
            return others(project.layers?.media).map { to in
                var op = EditOp.Layer(id: to.id, width: from.width, opacity: from.opacity, turn: from.turn ?? 0, shape: .some(from.shape), corner: from.corner ?? 0, soft: from.soft ?? 0, shadow: from.shadow ?? 0)
                var moved = to
                moved.motion = track(from, to)
                if let keys = moved.track { op.track = .some(keys) }
                return .layer(op)
            }
        case "zoom":
            guard let from = project.zooms.first(where: { $0.id == ref.id }) else { return [] }
            return others(project.zooms).map { to in
                var op = EditOp.SetZoom(id: to.id, scale: from.scale, easeInMs: from.easeInMs, easeOutMs: from.easeOutMs)
                op.track = track(from, to)?.keys.map { .init(at: EditOpDiff.seconds($0.atUs), scale: $0.place.size, x: $0.place.x, y: $0.place.y, ease: $0.ease) }
                return .setZoom(op)
            }
        case "shape":
            guard let from = project.shapes?.first(where: { $0.id == ref.id }) else { return [] }
            return others(project.shapes).map { .setShape(EditOp.SetShape(id: $0.id, color: from.color, width: from.width, appear: from.appear ?? .draw)) }
        case "redaction":
            guard let from = project.redactions?.first(where: { $0.id == ref.id }) else { return [] }
            return others(project.redactions).map { .setRedaction(EditOp.SetRedaction(id: $0.id, style: from.style, dim: from.dim ?? Looks.spotlightDim, cutout: from.cutout ?? .rounded, fadeMs: from.fadeMs ?? -1, cell: from.cell ?? 0, dimAround: from.dimAround ?? 0)) }
        default: return []
        }
    }
}

/// The key that copies the look of the chosen element, on the page of its tool.
struct ElementCopyLook: View {
    let model: EditorModel
    let ref: ItemRef
    /// The kind for a person: "text", "picture".
    let word: String

    var body: some View {
        let _ = RenderProbe.hit("recorder.elementCopyLook")
        let others = model.alike(ref)
        CopyLookKey(word, count: others.count, clips: model.copyPanel != nil) { close in
            model.copyPanel?(ref, close) ?? CopyLookPanel(word, here: others) { here, _ in
                close()
                model.copyLook(of: ref, to: here)
            }
        }
    }
}
