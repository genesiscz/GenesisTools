import SwiftUI

extension ClipsProposal {
    /// The controls that lay the face and the game over each other; nil for a layout without such parts.
    struct PartParams {
        let face: ClipsParam, game: ClipsParam
        /// The height of the face, and whether it stands below.
        let height: ClipsParam, swap: ClipsParam?
    }

    var partParams: PartParams? {
        guard let face = params?.first(where: { $0.part == .face }), let game = params?.first(where: { $0.part == .game }),
              let height = params?.first(where: { $0.part == .seam }) else { return nil }
        return PartParams(face: face, game: game, height: height, swap: params?.first { $0.id == "swap" })
    }
}

extension ClipsWindowModel {
    /// The layout as it is now, with what a hand moves.
    func parts(of layout: ClipsProposal) -> SourceParts? {
        guard let params = layout.partParams, let face = edit.value(params.face, of: layout)?.box, let height = edit.value(params.height, of: layout)?.number else { return nil }
        guard let game = edit.value(params.game, of: layout)?.box else { return height >= 0.999 ? SourceParts(above: face, below: face, seam: 1) : nil }
        return isSwapped(layout) ? SourceParts(above: game, below: face, seam: 1 - height) : SourceParts(above: face, below: game, seam: height)
    }

    /// The parts as the hands take them. Only the face is one part: the height that another layout left behind draws no
    /// line across it.
    func partsInHand(of layout: ClipsProposal) -> SourceParts? {
        if let rows { return rows.parts }
        guard let parts = parts(of: layout), clip.value?.spans?.first(where: { $0.holds(player.second) })?.layout == "camera-full" else { return parts(of: layout) }
        let face = isSwapped(layout) ? parts.below : parts.above
        return SourceParts(above: face, below: face, seam: 1)
    }

    /// The face and the game of the scene under the playhead as the service laid them out, with what a hand holds. The values of
    /// the clip tell of its first such scene only, and a scene with a layout of its own has its own line.
    private var rows: (parts: SourceParts, isSwapped: Bool)? {
        guard let scene, scene.holds(player.second), let shown = layoutShown else { return nil }
        let flat = shown.parts.filter { !$0.over && !$0.soft && $0.canvas.width > 0.99 }
        guard flat.count == 2, let face = flat.first(where: { $0.id == "camera" }), let game = flat.first(where: { $0.id == "game" }) else { return nil }
        let height = face.canvas.height
        return game.canvas.y < face.canvas.y ? (SourceParts(above: game.source, below: face.source, seam: 1 - height), true)
            : (SourceParts(above: face.source, below: game.source, seam: height), false)
    }

    /// The game stands above.
    func isSwapped(_ layout: ClipsProposal) -> Bool { rows?.isSwapped ?? layout.partParams?.swap.flatMap { edit.value($0, of: layout)?.flag } ?? false }

    /// The hand rests: the parts that differ from the saved ones are one change.
    func settle(_ parts: SourceParts, of layout: ClipsProposal, name: String) {
        guard let params = layout.partParams else { return }
        var values: [String: ClipsValue] = [:]
        let isSwapped = isSwapped(layout), face = isSwapped ? parts.below : parts.above, game = isSwapped ? parts.above : parts.below
        let height = params.height.fitted(isSwapped ? 1 - parts.seam : parts.seam)
        if let rows, let scene {
            let now = isSwapped ? 1 - rows.parts.seam : rows.parts.seam
            // What a scene has of its own counts there, and the value of the clip would change nothing that he sees.
            if abs(height - now) > 0.0005 { return settle(name, values: ["height": .number(height)]) }
            if game != (isSwapped ? rows.parts.above : rows.parts.below) {
                if scene.byHand.contains("game") { return settle(name, boxes: ["game": game]) }
                values[params.game.id] = .box(game)
            }
            if face != (isSwapped ? rows.parts.below : rows.parts.above) { values[params.face.id] = .box(face) }
        } else {
            let wanted = parts.isOne ? [(params.face, ClipsValue.box(face))] : [(params.face, .box(face)), (params.game, .box(game)), (params.height, .number(height))]
            for (param, value) in wanted
            where (layout.values?[param.id] ?? nil) != value { values[param.id] = value }
        }
        guard !values.isEmpty else { return }
        edit.set(values, of: layout.id, at: player.second)
        settle(name)
    }
}

/// The two parts of a layout under the hand. A drag inside a part moves its picture, a corner or a pinch brings it
/// closer, and the line between them goes up and down. It is drawn here from one frame of the source, so it follows the
/// hand at once; the renderer's still takes over when the hand rests.
struct LayoutHands: View {
    let model: ClipsWindowModel
    let layout: ClipsProposal
    let picture: CGRect
    @State private var frame: (second: Double, image: CGImage)?
    @State private var start: SourceParts?
    @State private var live: SourceParts?
    @State private var hovered: SourceParts.Side?

    private var player: ClipsPlayer { model.player }

    var body: some View {
        // The parts in hand depend on the scene under the playhead, so they are read behind the view.
        ClockReader(key: layout, { model.partsInHand(of: layout) }) { saved in
            hands(saved)
        }
    }

    @ViewBuilder private func hands(_ saved: SourceParts?) -> some View {
        let _ = RenderProbe.hit("clips.layoutHands")
        if let saved {
            let parts = live ?? saved
            ZStack(alignment: .topLeading) {
                if let frame, live != nil || !model.edit.isCaughtUp { PartsPicture(parts: parts, image: frame.image, picture: picture) }
                if !player.isPlaying {
                    half(.above, parts)
                    if !parts.isOne {
                        half(.below, parts)
                        line(parts)
                    }
                }
            }
            .clockTask({ player.isPlaying ? -1 : player.second }) { await readFrame() }
            .onChange(of: isShown) { _, isShown in if isShown, start == nil { live = nil } }
        }
    }

    /// The picture has every change that was made.
    private var isShown: Bool { model.edit.isCaughtUp && !model.edit.isBehind }

    private func readFrame() async {
        guard !player.isPlaying, let movie = model.clip.value?.clip.movie else { return }
        let second = player.second
        guard frame?.second != second else { return }
        try? await Task.sleep(for: .milliseconds(150))
        let span = HubPerf.begin("clips.layout.sourceFrame", (movie as NSString).lastPathComponent, awaits: true)
        defer { span.end() }
        guard !Task.isCancelled, let image = await SourceFrame.read(movie, at: second), !Task.isCancelled else { return }
        frame = (second, image)
    }

    private func rect(_ side: SourceParts.Side, _ parts: SourceParts) -> CGRect {
        let height = picture.height * parts.share(side)
        return CGRect(x: picture.minX, y: side == .above ? picture.minY : picture.maxY - height, width: picture.width, height: height)
    }

    private func label(_ side: SourceParts.Side) -> String {
        (side == .above) == model.isSwapped(layout) ? "Game" : "Face"
    }

    private func part(_ side: SourceParts.Side) -> String { (side == .above) == model.isSwapped(layout) ? "game" : "camera" }

    private func half(_ side: SourceParts.Side, _ parts: SourceParts) -> some View {
        let rect = rect(side, parts), isHovered = hovered == side || model.chosenPart == part(side)
        return ZStack(alignment: .topLeading) {
            Rectangle()
                .strokeBorder(ToolNames[.layout].color.opacity(model.chosenPart == part(side) ? 1 : isHovered ? 0.6 : 0), lineWidth: 3)
                .contentShape(Rectangle())
                .frame(width: rect.width, height: rect.height)
                .onTapGesture { model.choose(ItemRef(kind: ClipsKind.part, id: part(side))) }
                .gesture(drag(side, rect))
                .simultaneousGesture(pinch(side))
                .position(x: rect.midX, y: rect.midY)
            if isHovered {
                Text(verbatim: label(side)).font(.caption.weight(.semibold)).foregroundStyle(.white)
                    .padding(.horizontal, 7).padding(.vertical, 3)
                    .background(.black.opacity(0.55), in: Capsule())
                    .position(x: rect.midX, y: rect.minY + 16)
                    .allowsHitTesting(false)
                ForEach(ClipsBox.Corner.allCases, id: \.self) { corner in
                    CornerDot().gesture(pull(side, corner, rect))
                        .position(corner.point(of: rect.insetBy(dx: 12, dy: 12)))
                }
            }
        }
        // The corners lie inside the part, so the pointer stays in it on its way to them.
        .onContinuousHover(coordinateSpace: .local) { phase in
            guard start == nil else { return }
            if case .active(let place) = phase, rect.contains(place) {
                if hovered != side { hovered = side }
                NSCursor.openHand.set()
            } else if hovered == side {
                hovered = nil
                NSCursor.arrow.set()
            }
        }
        .accessibilityElement()
        .accessibilityLabel(label(side))
        .accessibilityAction(named: "Closer") { step(side) { $0.scaled(side, by: 1.1) } }
        .accessibilityAction(named: "Wider") { step(side) { $0.scaled(side, by: 1 / 1.1) } }
        .accessibilityAction(named: "Higher") { step(side) { $0.dragged(side, 0, -0.05) } }
        .accessibilityAction(named: "Lower") { step(side) { $0.dragged(side, 0, 0.05) } }
    }

    private func line(_ parts: SourceParts) -> some View {
        let y = picture.minY + picture.height * parts.seam
        return ZStack {
            Rectangle().fill(.white.opacity(start != nil && hovered == nil ? 0.9 : 0.35)).frame(width: picture.width, height: 1.5)
            Capsule().fill(.white).frame(width: 44, height: 6).shadow(color: .black.opacity(0.6), radius: 1.5)
        }
        .frame(width: picture.width, height: 20)
        .contentShape(Rectangle())
        .onContinuousHover { if case .active = $0 { NSCursor.resizeUpDown.set() } else { NSCursor.arrow.set() } }
        .gesture(moveLine())
        .accessibilityElement()
        .accessibilityLabel("Line between \(label(.above)) and \(label(.below))")
        .accessibilityValue("\(Int((parts.seam * 100).rounded())) %")
        .accessibilityAdjustableAction { direction in
            step(.above) { $0.seam(at: fitted($0.seam + (direction == .increment ? 0.02 : -0.02)), webcam: webcam, source: source) }
        }
        .position(x: picture.midX, y: y)
    }

    // MARK: Gestures

    /// The webcam window, when the face is the upper part.
    private var webcam: ClipsBox? { model.isSwapped(layout) ? nil : model.clip.value?.facts.webcam }

    /// Width over height of the source.
    private var source: Double { frame.map { Double($0.image.width) / Double($0.image.height) } ?? 16.0 / 9 }

    private func fitted(_ seam: Double) -> Double {
        guard let height = layout.partParams?.height else { return seam }
        return model.isSwapped(layout) ? 1 - height.fitted(1 - seam) : height.fitted(seam)
    }

    private func begin(_ side: SourceParts.Side?) -> SourceParts? {
        if start == nil {
            // What the last drag left is the start, also before the service has answered it.
            start = live ?? model.partsInHand(of: layout)
            hovered = side
            player.pause()
            if let side { model.choose(ItemRef(kind: ClipsKind.part, id: part(side))) }
            model.edit.holdsMark = false
        }
        return start
    }

    private func drag(_ side: SourceParts.Side, _ rect: CGRect) -> some Gesture {
        DragGesture(minimumDistance: 3)
            .onChanged { hand in
                NSCursor.closedHand.set()
                StepPace.step("clips.layout.drag")
                live = begin(side)?.dragged(side, hand.translation.width / rect.width, hand.translation.height / rect.height)
            }
            .onEnded { hand in end("\(label(side)) \(ClipsWindowModel.direction(hand.translation.width, hand.translation.height))") }
    }

    private func pull(_ side: SourceParts.Side, _ corner: ClipsBox.Corner, _ rect: CGRect) -> some Gesture {
        DragGesture(minimumDistance: 1)
            .onChanged { hand in
                let out = hand.translation.width * (corner.isLeft ? -1 : 1) / rect.width + hand.translation.height * (corner.isTop ? -1 : 1) / rect.height
                StepPace.step("clips.layout.drag")
                live = begin(side)?.scaled(side, by: max(0.2, 1 + out))
            }
            .onEnded { _ in endScale(side) }
    }

    private func pinch(_ side: SourceParts.Side) -> some Gesture {
        MagnifyGesture()
            .onChanged { hand in
                StepPace.step("clips.layout.drag")
                live = begin(side)?.scaled(side, by: hand.magnification)
            }
            .onEnded { _ in endScale(side) }
    }

    private func endScale(_ side: SourceParts.Side) {
        guard let start, let live else { return end(label(side)) }
        end("\(label(side)) \(live[side].width < start[side].width ? "Closer" : "Wider")")
    }

    private func moveLine() -> some Gesture {
        // In the window's points: the line goes with the hand.
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
            .onChanged { hand in
                guard let start = begin(nil) else { return }
                StepPace.step("clips.layout.drag")
                live = start.seam(at: fitted(start.seam + hand.translation.height / picture.height), webcam: webcam, source: source)
            }
            .onEnded { _ in
                let grew = (live?.seam ?? 0) > (start?.seam ?? 0)
                end("Face \(grew == model.isSwapped(layout) ? "Smaller" : "Larger")")
            }
    }

    private func end(_ name: String) {
        defer { start = nil }
        StepPace.end("clips.layout.drag")
        guard let live else { return }
        HubMainBusy.measure("clips.editor.layoutDrop")
        // The drawn picture stays until the still of these values is there.
        model.settle(live, of: layout, name: name)
        if isShown { self.live = nil }
    }

    private func step(_ side: SourceParts.Side, _ change: (SourceParts) -> SourceParts) {
        guard let now = model.partsInHand(of: layout) else { return }
        model.settle(change(now), of: layout, name: label(side))
    }
}

/// One frame of the source, cut and laid out as the edit will do it.
private struct PartsPicture: View {
    let parts: SourceParts
    let image: CGImage
    let picture: CGRect

    var body: some View {
        let _ = RenderProbe.hit("clips.partsPicture")
        VStack(spacing: 0) {
            part(.above)
            part(.below)
        }
        .frame(width: picture.width, height: picture.height)
        .position(x: picture.midX, y: picture.midY)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func part(_ side: SourceParts.Side) -> some View {
        let box = parts[side], height = picture.height * parts.share(side)
        let whole = CGSize(width: picture.width / box.width, height: height / box.height)
        return Image(decorative: image, scale: 1).resizable()
            .frame(width: whole.width, height: whole.height)
            .offset(x: -box.x * whole.width, y: -box.y * whole.height)
            .frame(width: picture.width, height: height, alignment: .topLeading)
            .clipped()
    }
}

/// Every part of the source that the selected effect shows, as frames on the whole source picture.
struct SourceBoxes: View {
    let model: ClipsWindowModel
    let proposal: ClipsProposal
    @State private var start: ClipsBox?
    private static let space = "clips.source"

    private var params: [ClipsParam] { proposal.params?.filter { $0.kind == .box && $0.of == .source } ?? [] }

    var body: some View {
        let _ = RenderProbe.hit("clips.sourceBoxes")
        GeometryReader { proxy in
            let picture = WebcamFrame.picture(model.player.pictureSize, in: proxy.size)
            ZStack(alignment: .topLeading) {
                ForEach(Array(params.enumerated()), id: \.element.id) { index, param in
                    if let box = model.edit.value(param, of: proposal)?.box { frame(param, box, index, picture) }
                }
            }
            .coordinateSpace(.named(Self.space))
        }
    }

    private func frame(_ param: ClipsParam, _ box: ClipsBox, _ index: Int, _ picture: CGRect) -> some View {
        let rect = WebcamFrame.rect(box, in: picture), color = index == 0 ? HexColor.color("#FFD60A") : HexColor.color("#64D2FF")
        return ZStack(alignment: .topLeading) {
            Rectangle().strokeBorder(color, lineWidth: 2).background(color.opacity(0.08))
                .contentShape(Rectangle())
                .frame(width: rect.width, height: rect.height)
                .onContinuousHover { if case .active = $0 { NSCursor.openHand.set() } else { NSCursor.arrow.set() } }
                .gesture(drag(param, picture) { start, right, down in start.moved(right, down) })
                .position(x: rect.midX, y: rect.midY)
            Text(verbatim: param.label).font(.caption.weight(.semibold)).foregroundStyle(.black)
                .padding(.horizontal, 6).padding(.vertical, 2).background(color, in: RoundedRectangle(cornerRadius: 4))
                .position(x: rect.midX, y: rect.minY + 12).allowsHitTesting(false)
            ForEach(ClipsBox.Corner.allCases, id: \.self) { corner in
                CornerDot()
                    .gesture(drag(param, picture) { start, right, down in
                        // A part of a layout has the shape of its place in the picture.
                        param.part == nil ? start.pulled(corner, right, down) : start.scaled(corner, right)
                    })
                    // A corner at the edge of the picture stays whole.
                    .position(x: min(max(corner.isLeft ? rect.minX : rect.maxX, picture.minX + 6), picture.maxX - 6),
                              y: min(max(corner.isTop ? rect.minY : rect.maxY, picture.minY + 6), picture.maxY - 6))
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(param.label)
        .accessibilityValue(box.words)
    }

    private func drag(_ param: ClipsParam, _ picture: CGRect, _ change: @escaping (ClipsBox, Double, Double) -> ClipsBox) -> some Gesture {
        DragGesture(minimumDistance: 1, coordinateSpace: .named(Self.space))
            .onChanged { hand in
                guard let from = start ?? model.edit.value(param, of: proposal)?.box else { return }
                start = from
                StepPace.step("clips.source.drag")
                model.move(param, to: .box(change(from, hand.translation.width / picture.width, hand.translation.height / picture.height)), of: proposal)
            }
            .onEnded { _ in
                defer { start = nil }
                StepPace.end("clips.source.drag")
                HubMainBusy.measure("clips.editor.boxDrop")
                guard let start, let now = model.edit.value(param, of: proposal) else { return }
                model.settle(model.name(of: param, from: .box(start), to: now, in: proposal))
            }
    }
}

extension ClipsBox {
    /// A corner pulled without a change of the shape; the corner across from it stays.
    func scaled(_ corner: Corner, _ right: Double) -> ClipsBox {
        let ratio = height / max(0.0001, width)
        let roomX = corner.isLeft ? x + width : 1 - x, roomY = corner.isTop ? y + height : 1 - y
        let next = min(roomX, roomY / ratio, max(Self.smallest, width + (corner.isLeft ? -right : right)))
        return ClipsBox(x: corner.isLeft ? x + width - next : x, y: corner.isTop ? y + height - next * ratio : y, width: next, height: next * ratio)
    }
}

/// Under the source picture while its parts are chosen: what to do, and the way back.
struct SourceStrip: View {
    let model: ClipsWindowModel

    var body: some View {
        let _ = RenderProbe.hit("clips.sourceStrip")
        HStack(spacing: 16) {
            VStack(alignment: .leading, spacing: 1) {
                Text("Choose the parts of the source").fontWeight(.medium)
                Text("Drag a frame or a corner. The clip shows what is inside.").font(.callout).foregroundStyle(.secondary)
            }
            .lineLimit(1)
            Spacer(minLength: 0)
            Button { model.preview.picture = .result } label: { KeyedLabel("Done", "V") }.buttonStyle(.clipsKey(.main))
        }
        .padding(.vertical, 6)
    }
}
