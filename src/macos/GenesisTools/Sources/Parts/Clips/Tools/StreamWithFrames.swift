import SwiftUI

/// The streamer's picture beside the clip: what the clip shows of it is bright, the rest is dark. Each part has a frame with
/// its name. A click takes a frame, and with it the tool of the layout; the taken one has grips. What a person put onto the
/// picture itself (a zoom, a blurred part, a mark) has a frame too.
struct StreamWithFrames: View {
    let model: ClipsWindowModel
    @State private var start: ClipsBox?
    @State private var guides = HandleSnap.Guides()
    @State private var held: (item: String, box: ClipsBox)?
    private static let space = "clips.stream"
    private static let corner: CGFloat = 18
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.streamWithFrames")
        GeometryReader { proxy in
            let size = proxy.size
            ZStack(alignment: .topLeading) {
                picture(size)
                shade(size)
                // The taken one lies over the others, so that its grips can be reached.
                ForEach(model.streamParts.filter { $0 != model.chosenPart } + [model.chosenPart].compactMap { $0 }, id: \.self) { part in if let box = model.box(part) { frame(part, box, size) } }
                ClockReader({ marks }) { marks in
                    ForEach(marks) { item in if let box = held?.item == item.id ? held?.box : model.streamBox(of: item) { mark(item, model.drawn(box), size) } }
                }
                HandleGuideLines(guides, size: size).allowsHitTesting(false)
            }
            .coordinateSpace(.named(Self.space))
        }
        .aspectRatio(model.sourceShape, contentMode: .fit)
        .clockTask({ Rest(second: model.player.isPlaying ? (model.player.second * 4).rounded(.down) / 4 : model.player.second, isPlaying: model.player.isPlaying) }) {
            // A playing clip has a new frame four times a second here: enough to find a moment, and it costs little.
            try? await Task.sleep(for: .milliseconds(model.player.isPlaying ? 0 : 60))
            guard !Task.isCancelled, !model.player.isPlaying || abs(model.layout.second - model.player.second) > 0.2 else { return }
            model.followStream(model.player.second)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The stream")
    }

    private struct Rest: Equatable { let second: Double; let isPlaying: Bool }

    private var marks: [ClipsItem] {
        let second = model.player.second
        return model.items.filter { $0.isOnStream && $0.box != nil && ($0.holds(second) || model.isChosen($0)) && $0.by.who != .effect }
    }

    @ViewBuilder private func picture(_ size: CGSize) -> some View {
        let shape = RoundedRectangle(cornerRadius: Self.corner, style: .continuous)
        Group {
            if let frame = model.layout.frame { Image(decorative: frame, scale: 1).resizable() } else { Rectangle().fill(skin(.field)) }
        }
        .frame(width: size.width, height: size.height)
        .clipShape(shape)
        .contentShape(shape)
        .onTapGesture { if model.chosen == nil { model.player.toggle() } else { model.letGo() } }
        .accessibilityHidden(true)
    }

    /// Everything that the clip does not show.
    private func shade(_ size: CGSize) -> some View {
        let shown = model.streamParts.compactMap { part in model.box(part).map { model.shown(part, of: $0) } }
        return Path { path in
            path.addRoundedRect(in: CGRect(origin: .zero, size: size), cornerSize: CGSize(width: Self.corner, height: Self.corner), style: .continuous)
            for box in shown { path.addRect(rect(box, size)) }
        }
        .fill(.black.opacity(shown.isEmpty ? 0 : 0.5), style: FillStyle(eoFill: true))
        .allowsHitTesting(false)
    }

    private func rect(_ box: ClipsBox, _ size: CGSize) -> CGRect { CGRect(x: box.x * size.width, y: box.y * size.height, width: box.width * size.width, height: box.height * size.height) }

    // MARK: The parts of the layout

    private func frame(_ part: String, _ box: ClipsBox, _ size: CGSize) -> some View {
        let rect = rect(box, size), isTaken = model.chosenPart == part, color = ToolNames[.layout].color
        return ZStack(alignment: .topLeading) {
            Rectangle().strokeBorder(color, lineWidth: isTaken ? 3 : 2)
                .contentShape(Rectangle())
                .frame(width: rect.width, height: rect.height)
                .onContinuousHover { if case .active = $0 { (isTaken ? NSCursor.openHand : .pointingHand).set() } else { NSCursor.arrow.set() } }
                .onTapGesture { model.choose(ItemRef(kind: ClipsKind.part, id: part)) }
                .gesture(drag(part, size, nil))
                .position(x: rect.midX, y: rect.midY)
                .accessibilityElement()
                .accessibilityLabel(ClipsPart.title(part))
                .accessibilityValue(box.words)
                .accessibilityAddTraits(isTaken ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { model.choose(ItemRef(kind: ClipsKind.part, id: part)) }
            // On a page the stream is so small that the names of two frames lie over each other.
            if isTaken || size.width > 420 { tag(ClipsPart.title(part), color, rect, size, isOver: isTaken) }
            if isTaken { ForEach(HandleGrip.all, id: \.self) { grip in dot(grip).gesture(drag(part, size, grip)).position(point(grip, rect)) } }
        }
    }

    /// The name stands in its frame, and over it while the frame has grips.
    private func tag(_ words: String, _ color: Color, _ rect: CGRect, _ size: CGSize, isOver: Bool) -> some View {
        let height: CGFloat = 20, over = isOver && rect.minY > height + 6
        return Text(verbatim: words).font(ClipsFont.name(11.5)).foregroundStyle(skin(.ink)).padding(.horizontal, 7).frame(height: height)
            .background(color, in: UnevenRoundedRectangle(topLeadingRadius: over ? 7 : 0, bottomLeadingRadius: over ? 7 : 0, bottomTrailingRadius: 7, topTrailingRadius: over ? 7 : 0))
            .fixedSize()
            .offset(x: min(rect.minX, size.width - 60), y: over ? rect.minY - height - 7 : rect.minY)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
    }

    private func dot(_ grip: HandleGrip) -> some View {
        let isCorner = grip.isCorner, isFlat = grip.across == 0
        return RoundedRectangle(cornerRadius: 5, style: .continuous).fill(.white)
            .frame(width: isCorner ? 11 : isFlat ? 18 : 7, height: isCorner ? 11 : isFlat ? 7 : 18)
            .shadow(color: .black.opacity(0.6), radius: 1.5)
            .frame(width: 22, height: 22).contentShape(Rectangle())
            .onContinuousHover { if case .active = $0 { NSCursor.crosshair.set() } else { NSCursor.arrow.set() } }
            .accessibilityHidden(true)
    }

    private func point(_ grip: HandleGrip, _ rect: CGRect) -> CGPoint { grip.point(of: rect) }
    private static func corner(of grip: HandleGrip) -> HandleCorner { HandleCorner.allCases.first { HandleGrip($0) == grip } ?? .bottomRight }

    private func drag(_ part: String, _ size: CGSize, _ grip: HandleGrip?) -> some Gesture {
        DragGesture(minimumDistance: 2, coordinateSpace: .named(Self.space))
            .onChanged { hand in
                guard let from = start ?? model.box(part) else { return }
                if start == nil, model.chosenPart != part { model.choose(ItemRef(kind: ClipsKind.part, id: part)) }
                start = from
                StepPace.step("clips.stream.drag")
                let right = hand.translation.width / size.width, down = hand.translation.height / size.height
                let free = grip.map { from.pulled($0, right, down) } ?? from.moved(right, down)
                guard !NSEvent.modifierFlags.contains(.option) else {
                    guides = HandleSnap.Guides()
                    return model.layout.hold(part, free)
                }
                let (box, lines) = BoxSnap(part: part, scene: model.scene, others: model.streamParts.filter { $0 != part }.compactMap(model.box)).snapped(free, grip, in: size)
                if lines != guides, lines != HandleSnap.Guides() { NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .now) }
                guides = lines
                model.layout.hold(part, box)
            }
            .onEnded { _ in
                StepPace.end("clips.stream.drag")
                HubMainBusy.measure("clips.stream.boxDrop")
                (start, guides) = (nil, HandleSnap.Guides())
                model.settle(box: part)
            }
    }

    // MARK: Zooms, blurred parts and marks

    private func mark(_ item: ClipsItem, _ box: ClipsBox, _ size: CGSize) -> some View {
        let rect = rect(box, size), isTaken = model.isChosen(item), tool = ToolNames[model.toolTable.tool(owning: item.kind)?.id ?? TimelineContent.tool(item.kind)]
        return ZStack(alignment: .topLeading) {
            Rectangle().strokeBorder(tool.color, style: StrokeStyle(lineWidth: isTaken ? 3 : 2, dash: isTaken ? [] : [6, 4]))
                .contentShape(Rectangle())
                .frame(width: rect.width, height: rect.height)
                .onContinuousHover { if case .active = $0 { (isTaken ? NSCursor.openHand : .pointingHand).set() } else { NSCursor.arrow.set() } }
                .onTapGesture { model.choose(item.ref) }
                .gesture(pull(item, size, nil))
                .position(x: rect.midX, y: rect.midY)
                .accessibilityElement()
                .accessibilityLabel(item.title)
                .accessibilityValue(box.words)
                .accessibilityAddTraits(isTaken ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction { model.choose(item.ref) }
            tag(item.title, tool.color, rect, size, isOver: isTaken)
            if isTaken { ForEach(HandleGrip.all.filter(\.isCorner), id: \.self) { grip in dot(grip).gesture(pull(item, size, grip)).position(point(grip, rect)) } }
        }
    }

    private func pull(_ item: ClipsItem, _ size: CGSize, _ grip: HandleGrip?) -> some Gesture {
        DragGesture(minimumDistance: 2, coordinateSpace: .named(Self.space))
            .onChanged { hand in
                guard let from = start ?? model.streamBox(of: item) else { return }
                if start == nil, !model.isChosen(item) { model.choose(item.ref) }
                start = from
                StepPace.step("clips.stream.drag")
                let right = hand.translation.width / size.width, down = hand.translation.height / size.height
                // A zoom has the shape of the picture, so its corners keep it.
                let next = grip.map { item.kind == "zoom" ? from.scaled(Self.corner(of: $0), right) : from.pulled($0, right, down) } ?? from.moved(right, down)
                held = (item.id, next)
            }
            .onEnded { _ in
                StepPace.end("clips.stream.drag")
                defer { (start, held) = (nil, nil) }
                guard let held, let old = start, held.box != old else { return }
                HubMainBusy.measure("clips.stream.markDrop")
                model.set(item, model.values(of: item, at: held.box), named: "\(abs(held.box.width - old.width) < 0.0001 ? "Move" : "Size of") \(item.title)")
            }
    }
}

extension ClipsWindowModel {
    /// The part of a frame that the layout really shows, when it is not the whole frame.
    func shown(_ part: String, of box: ClipsBox) -> ClipsBox {
        guard let source = layoutShown?.parts.first(where: { $0.id == part && !$0.soft })?.source, abs(source.width - box.width) + abs(source.height - box.height) > 0.02 else { return box }
        return source
    }

    /// What a frame on the stream means for an element of this kind, in the words of the editor's operation.
    func values(of item: ClipsItem, at box: ClipsBox) -> [String: ClipsJSON] {
        func point(_ x: Double, _ y: Double) -> ClipsJSON { .fields(["x": .number(min(1, max(0, x))), "y": .number(min(1, max(0, y)))]) }
        switch item.kind {
        case "zoom" where item.space == .canvas: return canvasZoom(item, at: box)
        case "zoom": return ["scale": .number((min(4, max(1, 1 / max(0.25, box.width))) * 100).rounded() / 100), "focus": point(box.middle.x, box.middle.y)]
        case "redaction": return ["rect": .fields(["x": .number(box.x), "y": .number(box.y), "width": .number(box.width), "height": .number(box.height)])]
        case "shape": return ["start": point(box.x, box.y), "end": point(box.x + box.width, box.y + box.height)]
        default: return [:]
        }
    }
}
