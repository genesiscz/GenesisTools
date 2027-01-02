import SwiftUI

/// The joins on the lane of the pieces: a sign that says what each one plays, and opens it. Where the pieces are short the
/// sign becomes a dot, and where even that has no room there is none.
struct JoinChips: View {
    let model: EditorModel
    let scale: TimelineScale

    enum Size: CGFloat { case sign = 26, dot = 11 }

    var body: some View {
        let _ = RenderProbe.hit("recorder.joinChips")
        let trimmed = model.selection.pieceID
        let joins = model.joins, sizes = Self.sizes(joins, selection: model.selection, scale: scale)
        let library = TransitionLibrary.shared
        ForEach(joins) { join in
            if let size = sizes[join.id] {
                JoinChip(join: join, size: size, isOn: model.selection == .join(join.id), says: Self.says(join, library.name(of: join.transition, model.shape(of: join)))) {
                    model.choose(ItemRef(kind: "join", id: join.id))
                }
                    .offset(x: scale.x(join.atUs) - size.rawValue / 2, y: join.isEdge(of: trimmed) ? 3 : (TimelineView.clipLaneHeight - size.rawValue) / 2)
            }
        }
    }

    static func says(_ join: EditJoin, _ name: String) -> String {
        if join.isSplit { return "A split: the movie goes straight on. Click to give it a transition" }
        return join.transition.lookID == EditProject.Transition.cut ? "A cut. Click to give it a transition" : "\(name), \(join.transition.ms) ms"
    }

    /// The room of a join is the way to its nearer neighbour. A split is always small: nobody sees it in the movie. At the edges of
    /// the chosen piece a join is small too and stands at the top, because there the hand takes the edge to trim it. A join has
    /// the id of the piece after it, so the selection says which of the two is chosen.
    static func sizes(_ joins: [EditJoin], selection: EditorSelection, scale: TimelineScale) -> [String: Size] {
        let places = joins.map { scale.x($0.atUs) }, trimmed = selection.pieceID
        return joins.indices.reduce(into: [:]) { sizes, at in
            let left = at == 0 ? CGFloat.infinity : places[at] - places[at - 1], right = at + 1 == places.count ? .infinity : places[at + 1] - places[at], room = min(left, right)
            if selection == .join(joins[at].id) {
                sizes[joins[at].id] = .sign
            } else if joins[at].isEdge(of: trimmed) {
                sizes[joins[at].id] = .dot
            } else if room >= 34, !joins[at].isSplit {
                sizes[joins[at].id] = .sign
            } else if room >= 15 {
                sizes[joins[at].id] = .dot
            }
        }
    }
}

private struct JoinChip: View {
    let join: EditJoin
    let size: JoinChips.Size
    let isOn: Bool
    let says: String
    let choose: () -> Void
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("recorder.joinChip")
        let side = size.rawValue, shape = RoundedRectangle(cornerRadius: size == .sign ? 8 : side / 2, style: .continuous)
        let plays = join.transition.lookID != EditProject.Transition.cut && !join.isSplit, name = ToolNames[.transitions]
        // lint-rules-ignore: a sign on the timeline, drawn only where it has room
        Button(action: choose) {
            ZStack {
                if size == .sign { Image(systemName: plays ? name.symbol : "scissors").font(.system(size: 11, weight: .bold)).foregroundStyle(.black.opacity(0.85)) }
            }
            .frame(width: side, height: side)
            .background(shape.fill(plays || size == .sign ? name.color : Color.white.opacity(0.75)))
            .background(shape.fill(.black.opacity(0.55)).offset(y: 2))
            .overlay { shape.strokeBorder(.black.opacity(size == .dot ? 0.5 : 0), lineWidth: 1) }
            .overlay { if isOn { RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(.white, lineWidth: 2.5).padding(-4) } }
            .scaleEffect(isPointed ? 1.12 : 1)
            // A dot is easy to miss: its place is as large as a sign.
            .padding(size == .dot ? 5 : 0)
            .contentShape(Rectangle())
            .padding(size == .dot ? -5 : 0)
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .instantTooltip(says)
        .accessibilityLabel("Join \(join.number) at \(formatClock(join.atUs))")
        .accessibilityValue(says)
        .accessibilityAddTraits(isOn ? .isSelected : [])
        .accessibilityIdentifier("recorder.join.\(join.number)")
    }
}
