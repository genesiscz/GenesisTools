import Foundation
import GenesisKitEditing

/// Which element of the edit the Look page is on.
enum LookTarget: Equatable {
    case captions
    case text(String)
}

/// The looks of the edit as the Look page writes them: each change is the whole look, and the element that names it.
extension EditorModel {
    func note(_ target: LookTarget?) -> EditProject.TextNote? {
        guard case .text(let id)? = target else { return nil }
        return project.texts?.first { $0.id == id }
    }

    /// The look that draws an element now, with what the element itself says about its colour and its way in.
    func look(of target: LookTarget) -> TextLook? {
        switch target {
        case .captions:
            if let look = project.captionsLook.flatMap({ project.looks?[$0] }) { return look }
            // Captions without a look are whole lines on the dark plate, which is the old karaoke without its colour.
            var lines = TextLook.karaoke(color: "#FFFFFF")
            (lines.title, lines.said) = (nil, nil)
            return lines
        case .text:
            guard let note = note(target), var look = note.look.flatMap({ project.looks?[$0] }) else { return nil }
            look = note.animate.map(look.coming) ?? look
            if let color = note.color { look.fill = TextLook.Paint(color: color) }
            if let color = note.accent?.color {
                var accent = look.accent ?? TextLook.Accent()
                accent.fill = TextLook.Paint(color: color)
                look.accent = accent
            }
            return look
        }
    }

    /// What the edit calls the look of an element.
    func lookName(of target: LookTarget) -> String? { target == .captions ? project.captionsLook : note(target)?.look }

    /// Gives an element a look. While a hand moves, the picture shows each step and the edit keeps one step at the end.
    func setLook(_ look: TextLook, for target: LookTarget, isHeld: Bool) {
        let key = "look \(target)", mark = gesture?.key == key ? gesture?.mark ?? project : project
        let id = lookID(for: look, target)
        var next = project
        next.looks = (next.looks ?? [:]).merging([id: look]) { $1 }
        var ops: [EditOp] = [.look(EditOp.Look(id: id, look: look))]
        switch target {
        case .captions:
            next.captionsLook = id
            if mark.captionsLook != id { ops.append(.captionsStyle(EditOp.CaptionsStyle(look: id, enabled: true))) }
            // Who chooses a style for captions that are off wants to see them.
            if mark.captions?.show != true {
                ops.append(.captions(EditOp.Captions(show: true)))
                next.captions = next.captions ?? EditProject.Captions()
                next.captions?.show = true
            }
        case .text(let note):
            guard let at = next.texts?.firstIndex(where: { $0.id == note }), let before = mark.texts?.first(where: { $0.id == note }) else { return }
            var after = next.texts?[at] ?? before
            after.look = id
            var op = EditOp.SetText(id: note)
            if before.look != id { op.look = id }
            // The page has these values now, so the older ones of the text may not draw over them.
            if before.color != nil { (op.color, after.color) = ("none", nil) }
            if let word = before.accent?.word, before.accent?.color != nil {
                (op.accent, after.accent) = (.some(EditProject.TextAccent(word: word)), EditProject.TextAccent(word: word))
            }
            if before.animate != nil { (op.animate, after.animate) = (EditOp.Animate(kind: .fade, ms: nil), nil) }
            next.texts?[at] = after
            if op != EditOp.SetText(id: note) { ops.append(.setText(op)) }
        }
        continuous(key, ops)
        adopt(next, rebuild: false)
        if !isHeld { finishGesture() }
    }

    /// A new text at the playhead in a style of the library; a note has a second line from the start.
    func addText(in style: LookStyle) {
        guard let look: TextLook = try? style.copyForAnEdit.decoded() else { return show("This look cannot be read.", error: true) }
        let words = look.rows == nil ? "Title" : "Name\nWho it is", id = lookID(for: look, nil)
        let comesInUs = TextCardMotion.comesInUs(look, text: words)
        let span = Self.ledSpan(project: project, atOutput: clock.outUs, lengthUs: 4_000_000, comesInUs: comesInUs)
        var text = EditOp.Text(from: EditOpDiff.seconds(span.startUs), to: EditOpDiff.seconds(span.endUs), text: words, look: id)
        text.y = Self.freeTextY(in: project, during: span)
        if look.rows != nil {
            // Low at the left, where noteAt of the frame formats puts a note (src/utils/recording-editor/formats/).
            let canvas = layerCanvasSize, isUpright = canvas.height > canvas.width, width = isUpright ? 0.8 : 0.6
            (text.size, text.block) = (isUpright ? 0.06 : 0.05, EditProject.TextBlock(width: width, align: .left))
            (text.x, text.y) = ((isUpright ? 0.07 : 0.06) + width / 2, isUpright ? 0.73 : 0.82)
        }
        edit([.look(EditOp.Look(id: id, look: look)), .text(text)]) { [weak self] before, after in
            guard let self, let id = Self.addedID(before, after, { ($0.texts ?? []).map(\.id) }) else { return }
            self.selectedText = id
            self.textToType = id
            self.goInto(span, comesInUs: comesInUs)
        }
    }

    /// The name of a look in the edit. Two elements share one only while they look the same, so that a change of one text
    /// never changes another.
    private func lookID(for look: TextLook, _ target: LookTarget?) -> String {
        var others = Set((project.texts ?? []).filter { target != .some(.text($0.id)) }.compactMap(\.look))
        let mine = target.flatMap(lookName)
        if target != .captions, let captions = project.captionsLook { others.insert(captions) }
        let style = look.from?.style, isOfThisStyle = mine != nil && (style == nil || project.looks?[mine ?? ""]?.from?.style == style)
        let base = (isOfThisStyle ? mine : style) ?? (target == .captions ? "captions" : "text")
        for place in 1... {
            let id = place == 1 ? base : "\(base.prefix(43))-\(place)"
            if !others.contains(id) || project.looks?[id] == look { return id }
        }
        return base
    }

    // MARK: Which tool a text belongs to

    /// A text in a style for notes opens Notes, and every other one Text.
    func isNote(_ id: String) -> Bool {
        guard let look = project.texts?.first(where: { $0.id == id })?.look.flatMap({ project.looks?[$0] }) else { return false }
        if let style = look.from?.style, RecorderStyleLibrary.of(.note).styles?.contains(where: { $0.id == style }) == true { return true }
        return look.rows != nil
    }

    /// The tool whose page changes what is chosen.
    func tool(of selection: EditorSelection) -> EditorToolID? {
        if case .text(let id) = selection, isNote(id) { return .notes }
        return selection.tool
    }

    /// The chosen element for the tools. A note is an element of its own for them, so that a click opens its tool.
    func ref(of selection: EditorSelection) -> ItemRef? {
        if case .text(let id) = selection, isNote(id) { return ItemRef(kind: "note", id: id) }
        return selection.ref
    }

    /// What Undo calls a change of looks, and the tool that shows it; nil when no look changed.
    nonisolated static func lookChange(from a: EditProject, to b: EditProject) -> (name: String, tool: EditorToolID?)? {
        guard a.looks != b.looks || a.captionsLook != b.captionsLook, a.texts?.count == b.texts?.count else { return nil }
        let look = { (id: String?, project: EditProject) in id.flatMap { project.looks?[$0] }.flatMap { try? LookValue($0) } ?? [:] }
        // Captions that take their first look have the name of that switch (EditParts).
        if (a.captionsLook == nil) != (b.captionsLook == nil) { return nil }
        if look(a.captionsLook, a) != look(b.captionsLook, b) { return (LookField.changeName(from: look(a.captionsLook, a), to: look(b.captionsLook, b)), .captions) }
        for (old, new) in zip(a.texts ?? [], b.texts ?? []) where look(old.look, a) != look(new.look, b) {
            return (LookField.changeName(from: look(old.look, a), to: look(new.look, b)), look(new.look, b)["rows"] == nil ? .text : .notes)
        }
        return nil
    }
}
