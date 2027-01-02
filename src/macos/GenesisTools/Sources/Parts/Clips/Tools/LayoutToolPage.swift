import SwiftUI

/// How the clip is put together from the stream, scene by scene: the ready layouts, the frame that is chosen on the stream with
/// its numbers, and the values of the layout.
struct LayoutToolPage: View {
    let model: ClipsWindowModel
    @State private var showsAll = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutToolPage")
        ToolPage(.layout, says: says) {
            if model.scenes.isEmpty {
                HStack(spacing: 10) {
                    Text("Nobody looked where his camera stands in this clip.").font(ClipsFont.strong(13)).foregroundStyle(skin(.ink)).fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 4)
                    Button("Find it") { model.openLayouts() }.buttonStyle(.clipsKey(.paper))
                }
            } else {
                LayoutChoices(model: model, showsAll: showsAll)
            }
        } chosen: {
            if let wanted = model.layoutShown, model.layout.hand.layout != nil { MissingFrame(model: model, layout: wanted) }
            if let part = model.chosenPart { PartNumbers(model: model, part: part, isChosen: true) }
            if let layout = model.layoutShown, model.layout.hand.layout == nil { SceneValues(model: model, layout: layout) }
            ForEach(model.streamParts.filter { $0 != model.chosenPart }, id: \.self) { PartNumbers(model: model, part: $0, isChosen: false) }
            if let scene = model.scene { SceneTimes(model: model, scene: scene) }
            if !model.scenes.isEmpty { keys }
        }
        .keys {
            if model.scenes.count > 1 {
                GenSegmentedTabs("The layout is for", items: [.init(false, "Scene"), .init(true, "Clip")], selection: Binding(get: { model.layout.takesAll }, set: { model.layout.takesAll = $0 }), identifier: "clips.layout.for")
                    .instantTooltip("Whether a click on a layout is for this scene or for the whole clip")
            }
            if model.layout.layouts.count > 4, !model.isWide {
                Button(showsAll ? "Fewer" : "All \(model.layout.layouts.count)") { showsAll.toggle() }.buttonStyle(.clipsKey(.paper)).fixedSize()
            }
        }
    }

    private var says: String? {
        guard model.scenes.count > 1, let scene = model.scene, let index = model.scenes.firstIndex(where: { $0.id == scene.id }) else { return nil }
        return "Scene \(index + 1) of \(model.scenes.count)"
    }

    @ViewBuilder private var keys: some View {
        let streamer = model.clip.value?.clip.streamer.map(model.streamerName), isKnown = model.areScenesKept
        ToolSection {
            VStack(spacing: 9) {
                Button { model.useLayoutForAll(!isKnown) } label: { KeyLabel(title: isKnown ? "New clips start like this" : "Keep for his streams", symbol: isKnown ? "checkmark" : nil) }
                    .buttonStyle(.clipsKey(isKnown ? .plain : .main, .panel, fills: true))
                    .disabled(streamer == nil)
                    .instantTooltip(streamer.map { isKnown ? "New clips of \($0) start with these frames. Click to stop that" : "New clips of \($0) start with these frames when his picture is arranged like here" } ?? "Nobody knows whose clip this is")
                Button("Forget what I changed in this scene") { model.resetLayout() }.buttonStyle(.clipsKey(.quiet, .panel, fills: true)).disabled(model.scene?.byHand.isEmpty == true && model.scene?.chosen == false)
            }
            .padding(.top, 3)
        }
    }
}

/// The layouts as pictures of this very moment.
struct LayoutChoices: View {
    let model: ClipsWindowModel
    let showsAll: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutChoices")
        let all = model.layout.layouts, chosen = model.layout.hand.layout ?? model.scene?.layout
        // A proposed layout is on no picture yet, so its tile is not the chosen one.
        let isIdea = model.layout.hand.layout == nil && model.clip.value?.isLayoutIdea == true
        ToolTiles(showsAll || model.isWide ? all : first(all, chosen), chosen: isIdea ? nil : chosen, columns: model.isWide ? 3 : 4, height: model.isWide ? 66 : 128, title: \.title, pick: { model.choose(layout: $0) }) { layout in
            LayoutPicture(layout: model.follow(layout), image: model.layout.frame, canvas: Double(model.stageShape))
                .opacity(layout.blocked == nil ? 1 : 0.35)
                .overlay { if layout.blocked != nil { Image(systemName: "plus.viewfinder").font(.system(size: 20, weight: .bold)).foregroundStyle(.white) } }
        }
    }

    /// Four of them, and the chosen one is always there.
    private func first(_ all: [ClipsLayout], _ chosen: String?) -> [ClipsLayout] {
        let four = Array(all.prefix(4))
        guard let own = all.first(where: { $0.id == chosen }), !four.contains(where: { $0.id == own.id }) else { return four }
        return [own] + four.prefix(3)
    }
}

/// A layout needs a frame that nobody drew yet.
private struct MissingFrame: View {
    let model: ClipsWindowModel
    let layout: ClipsLayout
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.missingFrame")
        let part = layout.needs.first { model.scene?.box($0) == nil }.map { ClipsPart.title($0).lowercased() } ?? "part"
        ToolSection(layout.title) {
            HStack(spacing: 10) {
                Text(verbatim: "Pull the frame over the \(part). The layout comes when you let go.").font(ClipsFont.strong(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                Button("Leave it") { model.layout.release() }.buttonStyle(.clipsKey())
            }
        }
    }
}

/// Where one part stands on the stream, in its pixels, and the ways to set it without a hand.
private struct PartNumbers: View {
    let model: ClipsWindowModel
    let part: String
    let isChosen: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.partNumbers")
        ToolSection(ClipsPart.title(part)) {
            if let box = model.box(part) {
                ToolNumbers([number("X", box.x, across: true) { $0.x = $1 }, number("Y", box.y, across: false) { $0.y = $1 },
                             number("W", box.width, across: true) { $0.width = $1 }, number("H", box.height, across: false) { $0.height = $1 }], columns: 4)
                if isChosen {
                    HStack(spacing: 8) {
                        Button("To its border") { model.snap(part) }.disabled(box.width * box.height >= 0.95).instantTooltip("The sides go to the nearest clear edges of the picture")
                        if let found = model.scene?.found(part), found != box { Button("As found") { model.set(part, to: found) }.instantTooltip("Back to where the app found it") }
                        Button("Not here") { model.set(part, to: nil) }.instantTooltip("It is not in the picture in this scene")
                        Spacer(minLength: 0)
                    }
                    .buttonStyle(.clipsKey())
                    .padding(.top, 5)
                }
            } else {
                Text("Not in the picture here").font(ClipsFont.read()).foregroundStyle(skin(.second))
            }
        } trailing: {
            if isChosen { Text(verbatim: state) } else { Button("Choose") { model.choose(ItemRef(kind: ClipsKind.part, id: part)) }.buttonStyle(.clipsKey(.quiet)) }
        }
    }

    private var state: String {
        guard let scene = model.scene, scene.byHand.contains(part) || model.layout.hand.boxes[part] != nil else { return "found by the app" }
        return scene.by == .remembered ? "remembered" : "set by you"
    }

    private func number(_ title: String, _ value: Double, across: Bool, _ put: @escaping (inout ClipsBox, Double) -> Void) -> InspectorRow {
        let whole = across ? model.sourcePixels.width : model.sourcePixels.height
        func hold(_ pixels: Double) {
            guard var box = model.box(part) else { return }
            put(&box, pixels / whole)
            box.width = min(1, max(ClipsBox.smallest, box.width))
            box.height = min(1, max(ClipsBox.smallest, box.height))
            model.layout.hold(part, box.inside)
        }
        var number = InspectorRow.Number((value * whole).rounded(), in: 0...whole, step: 1, words: { String(Int($0.rounded())) }, move: hold, settle: { hold($0); model.settle(box: part) })
        number.isTyped = true
        return InspectorRow("clips.part.\(part).\(title.lowercased())", title, .number(number), spoken: "\(ClipsPart.title(part)), \(title)")
    }
}

/// The few numbers of the layout itself.
private struct SceneValues: View {
    let model: ClipsWindowModel
    let layout: ClipsLayout
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.sceneValues")
        if !layout.params.isEmpty || canTakeTurns || !layout.warnings.isEmpty {
            ToolSection(model.scenes.count > 1 ? "This scene" : "The layout") {
                ForEach(layout.params) { param in
                    if param.id == "swap" {
                        ToolLine(standsBeside ? "On the left" : "On top") {
                            GenSegmentedTabs(standsBeside ? "On the left" : "On top", items: tops.enumerated().map { .init($0.offset == 1, $0.element) }, selection: Binding(get: { layout.value(param.id)?.flag ?? false }, set: { model.handle(param, of: layout).settle(.flag($0)) }),
                                             identifier: "clips.layout.swap")
                        }
                    } else {
                        ParamControl(handle: model.handle(param, of: layout), labels: .above)
                    }
                }
                if canTakeTurns, let look = model.look?.layout {
                    let blocked = look.options.first { $0.id == "moving" }?.blocked
                    InspectorRows([InspectorRow("clips.layout.moves", "They take turns", .toggle(look.value == "moving") { model.set(.layout, to: $0 ? "moving" : "steady") },
                                                help: blocked ?? "The larger one of the face and the game changes with what happens", isOff: blocked != nil)])
                }
                ForEach(layout.warnings, id: \.self) { words in
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11.5)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
                        Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.top, 3)
                }
            }
        }
    }

    private var canTakeTurns: Bool { ["steady", "moving"].contains(model.look?.layout.value ?? "") }

    private var flatParts: [ClipsLayout.Part] { layout.parts.filter { !$0.over && !$0.soft } }

    /// The parts stand beside each other in a wide picture, and one over the other in an upright one.
    private var standsBeside: Bool { flatParts.count > 1 && flatParts.allSatisfy { abs($0.canvas.y - flatParts[0].canvas.y) < 0.01 } }

    /// The upper part, or the one at the left, when nothing is swapped, then the other one.
    private var tops: [String] {
        let beside = standsBeside, flat = flatParts.sorted { beside ? $0.canvas.x < $1.canvas.x : $0.canvas.y < $1.canvas.y }.map(\.title), rows = flat.count > 1 ? [flat[0], flat[flat.count - 1]] : ["Camera", "Game"]
        return layout.value("swap")?.flag == true ? rows.reversed() : rows
    }
}

/// Where the scene starts and ends, and a new scene at the playhead.
private struct SceneTimes: View {
    let model: ClipsWindowModel
    let scene: ClipsScene

    var body: some View {
        let _ = RenderProbe.hit("clips.sceneTimes")
        let index = model.scenes.firstIndex { $0.id == scene.id } ?? 0, next = model.scenes.indices.contains(index + 1) ? model.scenes[index + 1] : nil
        ToolSection("Its time") {
            ToolNumbers([time("From", scene.fromSec, border: index > 0 ? scene.id : nil), time("To", scene.toSec, border: next?.id)], columns: 2)
            HStack(spacing: 8) {
                Button("New scene here") { model.setBorder(at: model.player.second, there: true) }.instantTooltip("From the playhead on the layout can be another one")
                if index > 0 { Button("Join with the one before") { model.setBorder(at: scene.fromSec, there: false) } }
                Spacer(minLength: 0)
            }
            .buttonStyle(.clipsKey())
            .padding(.top, 5)
        }
    }

    private func time(_ title: String, _ second: Double, border: String?) -> InspectorRow {
        var number = InspectorRow.Number(second, in: 0...max(1, model.timeline.scale.duration), step: 0.1, words: ClipsTime.fine, move: { _ in }, settle: { if let border { model.move(border: border, to: $0) } })
        number.isTyped = true
        return InspectorRow("clips.scene.\(title.lowercased())", title, .number(number), help: border == nil ? "The clip ends here. Pull its end on the timeline" : nil, isOff: border == nil)
    }
}

/// Beside the clip: the stream, the moments that a frame has to fit in, and the scenes.
struct LayoutDesk: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutDesk")
        VStack(alignment: .leading, spacing: 0) {
            StreamPart(model: model, asks: true)
            if let unsure = model.scenes.first(where: \.isUnsure) { UnsureScene(model: model, scene: unsure).padding(.top, 12) }
            if model.scenes.count > 1 {
                DeskHead(Plural.count(model.scenes.count, "scene")).padding(.top, 12)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 170, maximum: 320), spacing: 10)], spacing: 10) {
                    ForEach(model.scenes) { SceneCard(model: model, scene: $0) }
                }
                .padding(.top, 6)
            }
            if model.layout.moments.count > 1 {
                DeskHead("Does it fit everywhere?").padding(.top, 12)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 84, maximum: 140), spacing: 9)], spacing: 9) {
                    ForEach(model.layout.moments) { MomentTile(model: model, moment: $0) }
                }
                .padding(.top, 6)
            }
        }
        .padding(3)
        .padding(.bottom, 8)
        .onAppear { model.readLayouts() }
    }
}

private struct UnsureScene: View {
    let model: ClipsWindowModel
    let scene: ClipsScene
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.unsureScene")
        HStack(spacing: 10) {
            Image(systemName: "questionmark.circle.fill").font(.system(size: 16, weight: .bold)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
            Text(verbatim: scene.fromSec > 0.1 ? "He may have moved his camera at \(ClipsTime.clock(scene.fromSec)). Is the frame right there?" : "Is this the place of his camera?").font(ClipsFont.strong(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button("Show me") { model.choose(ItemRef(kind: ClipsKind.scene, id: scene.id)) }.buttonStyle(.clipsKey(.room))
            Button("Yes") { model.confirm(scene) }.buttonStyle(.clipsKey(.main))
        }
        .padding(12)
        .background(skin(.laugh, .band), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

private struct SceneCard: View {
    let model: ClipsWindowModel
    let scene: ClipsScene
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.sceneCard")
        let isHere = model.scene?.id == scene.id, shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
        Button { model.choose(ItemRef(kind: ClipsKind.scene, id: scene.id)) } label: {
            HStack(spacing: 11) {
                ScenePicture(cut: model.stripCuts.first { $0.from == scene.fromSec }, image: model.layout.moments.first { $0.scene == scene.id }?.image)
                    .frame(width: model.isWide ? 78 : 44, height: model.isWide ? 44 : 78).clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: ClipsWords.layout(scene.layout)).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).lineLimit(2).multilineTextAlignment(.leading)
                    Text(verbatim: "\(ClipsTime.clock(scene.fromSec)) to \(ClipsTime.clock(scene.toSec))").font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
                }
                Spacer(minLength: 0)
            }
            .padding(9)
            .background(Color.roomPlate, in: shape)
            .overlay { if isHere { shape.strokeBorder(skin(.text), lineWidth: 2.5) } }
            .contentShape(shape)
        }
        .buttonStyle(CardPress())
        .accessibilityLabel("\(ClipsWords.layout(scene.layout)), \(ClipsTime.clock(scene.fromSec)) to \(ClipsTime.clock(scene.toSec))")
        .accessibilityAddTraits(isHere ? .isSelected : [])
        .rowLive(true)
    }
}

/// A scene as the clip shows it, put together from one frame of the stream.
struct ScenePicture: View {
    let cut: StripCut?
    let image: CGImage?

    var body: some View {
        let _ = RenderProbe.hit("clips.scenePicture")
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                Color.black
                if let image, let cut {
                    ForEach(Array(cut.parts.enumerated()), id: \.offset) { _, part in
                        let size = CGSize(width: part.place.width * proxy.size.width, height: part.place.height * proxy.size.height)
                        let source = StripCut.filled(part.source, aspect: size.width / max(1, size.height), of: CGSize(width: image.width, height: image.height))
                        if let piece = image.cropping(to: source) {
                            Image(decorative: piece, scale: 1).resizable().frame(width: size.width, height: size.height).offset(x: part.place.minX * proxy.size.width, y: part.place.minY * proxy.size.height)
                        }
                    }
                }
            }
        }
    }
}

/// A moment of the clip on the stream, with the frames as they are now: what is cut there is seen at once.
private struct MomentTile: View {
    let model: ClipsWindowModel
    let moment: LayoutEdit.Moment
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.momentTile")
        let shape = RoundedRectangle(cornerRadius: 10, style: .continuous), isHere = abs(moment.second - model.layout.second) < 0.05
        Button { model.look(at: moment.second) } label: {
            ZStack {
                skin(.field)
                if let image = moment.image { Image(decorative: image, scale: 1).resizable() }
                GeometryReader { proxy in
                    ForEach(model.scene?.id == moment.scene ? model.streamParts : [], id: \.self) { part in
                        if let box = model.box(part) {
                            Rectangle().strokeBorder(ToolNames[.layout].color, lineWidth: 1.5).frame(width: box.width * proxy.size.width, height: box.height * proxy.size.height)
                                .offset(x: box.x * proxy.size.width, y: box.y * proxy.size.height)
                        }
                    }
                }
            }
            .aspectRatio(model.sourceShape, contentMode: .fit)
            .clipShape(shape)
            .overlay { if isHere { shape.strokeBorder(skin(.text), lineWidth: 2.5) } }
            .contentShape(shape)
        }
        .buttonStyle(CardPress())
        .instantTooltip("Look at \(ClipsTime.clock(moment.second))")
        .accessibilityLabel("Moment at \(ClipsTime.clock(moment.second))")
        .accessibilityAddTraits(isHere ? .isSelected : [])
        .rowLive(true)
    }
}

extension ClipsWindowModel {
    /// The size of the stream in pixels, for the numbers of a frame.
    var sourcePixels: CGSize {
        // The player can show the finished clip, which has another shape than the stream.
        let size = player.pictureSize
        if size.height > 0, abs(size.width / size.height - sourceShape) < 0.02 { return size }

        return sourceShape < 1 ? CGSize(width: (1920 * sourceShape).rounded(), height: 1920) : CGSize(width: 1920, height: (1920 / sourceShape).rounded())
    }
}
