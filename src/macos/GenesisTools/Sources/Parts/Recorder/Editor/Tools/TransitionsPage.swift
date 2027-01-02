import GenesisKit
import GenesisKitBase
import SwiftUI

/// How one piece goes over into the next, at one join or at all of them.
struct TransitionsPage: View {
    @Bindable var model: EditorModel
    let context: ToolContext

    @State private var pictures = TransitionPictures()
    /// The join in the pictures while none is chosen: the nearest one when the page opened.
    @State private var nearest: String?
    // Its own state: a change through @AppStorage is not animated.
    @State private var showsAll = UserDefaults.standard.bool(forKey: "recorder.transitions.showsAll")
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private let library = TransitionLibrary.shared

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionsPage")
        let joins = model.joins, seen = joins.filter { !$0.isSplit }, chosen = context.chosen("join").flatMap { id in joins.first { $0.id == id } }
        let shown = chosen ?? joins.first { $0.id == nearest } ?? seen.first ?? joins.first
        let scope = chosen.map { JoinScope.one($0.id) } ?? .all, transition = chosen?.transition ?? Self.common(seen, model.project)
        let shape = transition.flatMap { model.project.transitions?.shape(of: $0) }
        ToolPage(.transitions, says: chosen.map { formatClock($0.atUs) } ?? (seen.isEmpty ? nil : EditorModel.all(seen.count, "join"))) {
            TransitionTiles(model: model, library: library, pictures: pictures, scope: scope, transition: transition, shape: shape, isUpright: isUpright, showsAll: showsAll)
        } chosen: {
            if let shown { ToolSection { JoinPictures(model: model, join: shown, pictures: pictures) } }
            if let transition, let shape, shape.ms > 0 {
                TransitionValues(model: model, scope: scope, transition: transition, shape: shape, row: library.row(of: transition, shape), join: chosen)
                TransitionSide(model: model, scope: scope, part: .leaves, shape: shape)
                TransitionSide(model: model, scope: scope, part: .comes, shape: shape)
            } else {
                ToolSection { InspectorNote(quiet(chosen, transition, seen.count)) }
            }
            if !seen.isEmpty { ToolSection { keysForAll(chosen, seen.count) } }
        }
        .keys {
            HStack(spacing: 4) {
                if library.rows.count > 4 {
                    Button(showsAll ? "Less" : "All \(library.rows.count)") { toggleAll() }.buttonStyle(EditorKeyStyle(height: 27))
                        .instantTooltip(showsAll ? "Show one row of transitions" : "Show every transition of the library").accessibilityIdentifier("recorder.transitions.all")
                }
                TransitionStyleKeys(model: model, library: library, scope: scope, transition: transition, shape: shape)
            }
        }
        .onAppear {
            library.load()
            let now = context.playheadUs
            nearest = joins.filter { !$0.isSplit }.min { abs($0.atUs - now) < abs($1.atUs - now) }?.id
        }
        .task(id: PictureOrder(subject: shown.map { TransitionPictures.Subject($0, in: model.project) }, rows: library.rows)) {
            await pictures.show(shown, project: model.project, cursor: model.cursor, rows: library.rows)
        }
    }

    /// The rows below move with the library. A very long one appears at once.
    private func toggleAll() {
        let next = !showsAll
        UserDefaults.standard.set(next, forKey: "recorder.transitions.showsAll")
        guard library.rows.count - 4 <= GenMotion.maxAnimatedRows else { return showsAll = next }
        GenMotion.perform(expanding: next, reduceMotion: reduceMotion) { showsAll = next }
    }

    private struct PictureOrder: Equatable {
        let subject: TransitionPictures.Subject?
        let rows: [TransitionLibrary.Row]
    }

    private var isUpright: Bool { model.layerCanvasSize.height > model.layerCanvasSize.width }

    /// What every join plays, or nil when they differ.
    static func common(_ joins: [EditJoin], _ project: EditProject) -> EditProject.Transition? {
        guard let first = joins.first?.transition else { return project.transitions?.default ?? .init(look: EditProject.Transition.cut) }
        let shape = project.transitions?.shape(of: first)
        return joins.allSatisfy { $0.transition.ms == first.ms && project.transitions?.shape(of: $0.transition) == shape } ? first : nil
    }

    private func quiet(_ join: EditJoin?, _ transition: EditProject.Transition?, _ count: Int) -> String {
        if join?.isSplit == true { return "A split: the movie goes straight on here. A transition above makes the split seen." }
        if join != nil { return "A cut: the picture changes at once. Choose a transition above." }
        if count == 0 { return "Nothing is cut out yet. A transition above is for every cut that you make." }
        return transition == nil ? "The joins play different transitions. Choose one below, or a transition above for all of them." : "All joins are cuts. A transition above is for all of them."
    }

    @ViewBuilder private func keysForAll(_ join: EditJoin?, _ count: Int) -> some View {
        let looks = library.rows.filter(\.plays)
        HStack(spacing: 10) {
            if let join, count > 1 {
                Button { model.useAtAllJoins(join) } label: { Label("Use it at all joins", systemImage: "paintbrush.pointed.fill") }.buttonStyle(EditorKeyStyle(.main, height: 36, fills: true))
                    .instantTooltip("Every join, and each cut that you make later, plays this transition with these numbers").accessibilityIdentifier("recorder.transitions.useAtAll")
            }
            if count > 1, looks.count > 1 {
                Button("Mix them") { model.mixTransitions(looks.map { $0.choice(in: model.project) }) }.buttonStyle(EditorKeyStyle(height: 36, fills: join == nil))
                    .instantTooltip("Another transition at each join. Press again for another mix").accessibilityIdentifier("recorder.transitions.mix")
            }
        }
        .padding(.bottom, 4)
    }

    static func tool(_ model: EditorModel) -> EditorTool {
        EditorTool(.transitions, owns: ["join"], isShown: { _ in model.project.clips.count > 1 }, says: { _ in
            let joins = model.seenJoins, plays = joins.count { $0.transition.lookID != EditProject.Transition.cut }
            if joins.isEmpty { return "Nothing is cut out yet" }
            return plays == 0 ? "\(Plural.count(joins.count, "join")), all of them cuts" : "\(Plural.count(joins.count, "join")), \(plays == joins.count ? "all" : "\(plays)") with a transition"
        }, list: { context in
            let joins = model.seenJoins
            return AnyView(ToolItems(.transitions, title: EditorModel.all(joins.count, "join"), items: joins.map { join in
                ToolItem(ItemRef(kind: "join", id: join.id), title: TransitionLibrary.shared.name(of: join.transition, model.shape(of: join)), time: formatClock(join.atUs), note: model.neighbours(join))
            }, context: context))
        }) { AnyView(TransitionsPage(model: model, context: $0)) }
    }
}

/// The library as pictures of the join. One row has the first four and always the chosen one.
struct TransitionTiles: View {
    let model: EditorModel
    let library: TransitionLibrary
    let pictures: TransitionPictures
    let scope: JoinScope
    let transition: EditProject.Transition?
    let shape: EditProject.TransitionShape?
    let isUpright: Bool
    let showsAll: Bool

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionTiles")
        let chosen = transition.flatMap { library.row(of: $0, shape)?.id }
        if library.rows.isEmpty {
            if let problem = library.problem {
                FailureInline(message: problem, outcome: "The transitions did not load", action: "Load the library of transitions", area: "recorder",
                              identifier: "recorder.transitions.failure") { library.load() }
            } else {
                ProgressView().controlSize(.small).frame(maxWidth: .infinity, minHeight: 76)
            }
        } else {
            let own = library.rows.filter(\.isOwn)
            Group {
                if showsAll, !own.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        title("Yours")
                        tiles(own, chosen)
                        title("Ready ones")
                        tiles(library.rows.filter { !$0.isOwn }, chosen)
                    }
                    .transition(.genReveal)
                } else {
                    tiles(Self.shown(library.ordered, chosen: chosen, all: showsAll), chosen)
                        .transition(.genReveal)
                }
            }
            // The ring of a tile stands outside of it.
            .padding(.horizontal, 7).clipped().padding(.horizontal, -7)
        }
    }

    private func title(_ words: String) -> some View { Text(verbatim: words).font(.system(size: 12.5, weight: .bold, design: .rounded)).foregroundStyle(RecorderPalette.dim) }

    private func tiles(_ rows: [TransitionLibrary.Row], _ chosen: String?) -> some View {
        ToolTiles(rows, chosen: chosen, height: isUpright ? 88 : 50, title: \.title, pick: { row in
            model.setTransition(row.choice(in: model.project), for: scope)
        }) { TransitionPicture(row: $0, pictures: pictures) }
    }

    static func shown(_ rows: [TransitionLibrary.Row], chosen: String?, all: Bool) -> [TransitionLibrary.Row] {
        guard !all, rows.count > 4 else { return rows }
        let first = Array(rows.prefix(4))
        guard let chosen, !first.contains(where: { $0.id == chosen }), let row = rows.first(where: { $0.id == chosen }) else { return first }
        return first.dropLast() + [row]
    }
}

/// The clip that leaves and the clip that comes. The arrow plays the join on the stage.
private struct JoinPictures: View {
    let model: EditorModel
    let join: EditJoin
    let pictures: TransitionPictures

    var body: some View {
        let _ = RenderProbe.hit("recorder.joinPictures")
        HStack(spacing: 10) {
            picture(pictures.leaves, model.pieceName(join.before) ?? "The clip that leaves")
            Button { model.play(join) } label: { Image(systemName: "play.fill").font(.system(size: 12, weight: .bold)) }.buttonStyle(EditorKeyStyle(height: 30))
                .instantTooltip("Play this join, from a second before to a second after").accessibilityLabel("Play this join").accessibilityIdentifier("recorder.transitions.play")
            picture(pictures.comes, model.pieceName(join.after) ?? "The clip that comes")
        }
        .padding(.vertical, 4)
    }

    private func picture(_ picture: CGImage?, _ name: String) -> some View {
        let canvas = model.layerCanvasSize
        return ZStack {
            // A dark plate and never plain black: that looks like a clip that ends in the dark.
            Color(red: 0.13, green: 0.13, blue: 0.15)
            if let picture { TransitionPicture.fill(picture) } else if pictures.hasFailed {
                Image(systemName: "photo").foregroundStyle(.white.opacity(0.5)).instantTooltip("This moment could not be drawn")
            } else {
                Image(systemName: "scissors").font(.system(size: 17, weight: .bold)).foregroundStyle(ToolNames[.transitions].color)
            }
        }
        .aspectRatio(canvas.width / max(1, canvas.height), contentMode: .fit)
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .frame(maxWidth: .infinity, maxHeight: 118)
        .accessibilityElement()
        .accessibilityLabel(name)
    }
}

/// The numbers of the whole transition.
private struct TransitionValues: View {
    let model: EditorModel
    let scope: JoinScope
    let transition: EditProject.Transition
    let shape: EditProject.TransitionShape
    let row: TransitionLibrary.Row?
    let join: EditJoin?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionValues")
        ToolSection(scope == .all ? "At every join" : "This transition") {
            ToolSlider("Lasts", Double(transition.ms), in: 50...2000, step: 10, id: "recorder.transitions.length", spoken: "Length of the transition", words: NumberWords.ms) { value in
                model.changeTransition(scope) { transition, _ in transition.ms = Int(value) }
            }
            if let join, join.roomMs < transition.ms { InspectorNote("Only \(join.roomMs) ms play here, because a piece beside the join is short.") }
            ToolLine("Sound") {
                // What plays at this join; at every join, the default's own word.
                let atJoin = scope == .all ? nil : join.map { JoinSound.sound(atJoinOf: $0.id, in: model.project) }
                let explanation = "Fade: the sound of the two pieces crosses over for as long as the transition. Cut: it changes at once"
                GenSegmentedTabs("Sound", items: [.init(EditProject.TransitionSound.fade, "Fade"), .init(.cut, "Cut")],
                                 selection: Binding(get: { atJoin?.sound ?? transition.sound ?? .fade }, set: { sound in
                                     // One join says `fade` in words: it wins over a piece that starts at once.
                                     let word: EditProject.TransitionSound? = sound == .cut ? .cut : scope == .all ? nil : .fade
                                     model.changeTransition(scope) { transition, _ in transition.sound = word }
                                 }), minSegmentWidth: 46, identifier: "recorder.transitions.sound")
                    .instantTooltip(atJoin?.forCutWords == true ? explanation + ". Cut, because words were cut out here" : explanation)
            }
            ToolLine("Speed") {
                GenSegmentedTabs("Speed", items: [.init("smooth", "Soft"), .init("snap", "Snap"), .init("linear", "Even")], selection: value(\.ease), minSegmentWidth: 46, identifier: "recorder.transitions.speed")
            }
            FittedLine("Goes to") {
                GenSegmentedTabs("Goes to", items: [.init(EditProject.TransitionShape.Way.none, "Stays"), .init(.left, "Left"), .init(.right, "Right"), .init(.up, "Up"), .init(.down, "Down")],
                                 selection: Binding(get: { shape.way }, set: { way in change { $0.turn(to: way) } }), minSegmentWidth: 36, identifier: "recorder.transitions.way")
            }
            ToolLine("Through") { ThroughKeys(color: shape.color) { color in change { $0.color = color } } }
            if let through = shape.through {
                ToolSlider("Colour stays", Double(through.holdMs), in: 0...1000, step: 10, id: "recorder.transitions.hold", words: NumberWords.ms) { value in change { $0.through?.holdMs = Int(value) } }
            }
            InspectorSwitch("Behind a soft edge", isOn: Binding(get: { shape.softness != nil }, set: { on in
                GenMotion.perform(expanding: on, reduceMotion: reduceMotion) { change { $0.softness = on ? 0.2 : nil } }
            }))
                .font(.system(size: 12.5, weight: .medium)).foregroundStyle(RecorderPalette.dim).frame(minHeight: 29)
                .instantTooltip("The next clip appears behind an edge that runs across the picture").accessibilityIdentifier("recorder.transitions.edge")
            if let softness = shape.softness {
                ToolSlider("How soft", softness, in: 0...1, step: 0.01, id: "recorder.transitions.softness", shownTimes: 100, words: NumberWords.percent) { value in change { $0.softness = value } }
                    .transition(.genReveal)
            }
        } trailing: {
            if let row, !row.has(shape) {
                Button("Back to \(row.title)") { model.setTransition(.own(row.copy), ms: transition.ms, for: scope) }.buttonStyle(.genHoverPlain())
                    .instantTooltip("Every number as the library has it").accessibilityIdentifier("recorder.transitions.reset")
            }
        }
    }

    private func change(_ change: @escaping (inout EditProject.TransitionShape) -> Void) { model.changeTransition(scope) { _, shape in change(&shape) } }

    private func value<Value>(_ field: WritableKeyPath<EditProject.TransitionShape, Value>) -> Binding<Value> {
        Binding(get: { shape[keyPath: field] }, set: { value in change { $0[keyPath: field] = value } })
    }
}

/// Nothing, black, white, or a colour of his own between the two clips.
private struct ThroughKeys: View {
    let color: String?
    let set: (String?) -> Void

    private static let usual = [("#000000", "Black"), ("#FFFFFF", "White")]

    var body: some View {
        let _ = RenderProbe.hit("recorder.throughKeys")
        HStack(spacing: 8) {
            MenuButton(items: {
                [.action("Nothing", checked: color == nil, run: { set(nil) })] + Self.usual.map { hex, name in .action(name, checked: color?.uppercased() == hex, run: { set(hex) }) }
            }) {
                HStack(spacing: 6) {
                    Text(verbatim: Self.usual.first { $0.0 == color?.uppercased() }?.1 ?? color ?? "Nothing").font(.system(size: 12.5, weight: .bold, design: .rounded))
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(RecorderPalette.dim)
                }
                .fixedSize()
                .foregroundStyle(RecorderPalette.text)
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(RecorderPalette.well, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
            .accessibilityLabel("Through a colour").accessibilityIdentifier("recorder.transitions.through")
            ColorPicker("The colour between the clips", selection: Binding(get: { HexColor.color(color ?? "#000000") }, set: { set(HexColor.hex($0)) }), supportsOpacity: false).labelsHidden()
                .instantTooltip("A colour of your own between the clips")
        }
    }
}

/// What one of the two clips does.
private struct TransitionSide: View {
    let model: EditorModel
    let scope: JoinScope
    let part: EditProject.TransitionShape.Part
    let shape: EditProject.TransitionShape

    var body: some View {
        let _ = RenderProbe.hit("recorder.transitionSide")
        let isLeaving = part == .leaves
        ToolSection(isLeaving ? "The clip that leaves" : "The clip that comes") {
            FittedNumbers([
                number(.moves, "Moves", 0.01, times: 100, NumberWords.percent, isLeaving ? "How far it goes: 100 % is the whole picture" : "From how far it comes: 100 % is the whole picture"),
                number(.blur, "Blur", 0.005, times: 100, { "\(NumberWords.plain($0 * 100, 1)) %" }, "In shares of the height of the picture. One that moves smears along its way"),
                number(.size, "Size", 0.05, NumberWords.times, isLeaving ? "How large it is when it is gone" : "How large it is when it comes"),
                number(.turn, "Turns", 1, NumberWords.degrees, "It grows while it turns, so that no corner is empty"),
                number(.fade, "Seen", 0.01, times: 100, NumberWords.percent, isLeaving ? "How much of it is seen at the end" : "How much of it is seen at the start"),
            ])
        }
    }

    private func number(_ value: EditProject.TransitionShape.Value, _ title: String, _ step: Double, times: Double = 1, _ words: @escaping (Double) -> String, _ help: String) -> InspectorRow {
        var number = InspectorRow.Number(shape[value, part], in: EditProject.TransitionShape.range(value), step: step, words: words) { next in
            model.changeTransition(scope) { _, shape in shape[value, part] = next }
        }
        number.shownTimes = times
        return InspectorRow("recorder.transitions.\(part.rawValue).\(value.rawValue)", title, .number(number), spoken: "\(title), the clip that \(part.rawValue)", help: help)
    }
}
