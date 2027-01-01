import SwiftUI

/// The video as a train: the intro, the clips as wagons that are as long as they play, a chip where two of them couple, and the
/// end. A wagon is lifted with the pointer or moved with ⌥ and the arrows, and the others make room for it.
struct TrainBoard: View {
    static let space = "train"
    /// The others are aside after a fifth of a second: 0.18 s of a spring without a bounce has 99 % of its way behind it then.
    static let aside = Animation.spring(duration: 0.18, bounce: 0)

    let model: CompilationModel
    let video: ClipsCompilation
    /// What a person sees of the board at once, without the edges of the page.
    let size: CGSize
    /// The height that the wagons are measured for. A message under the page takes room of the board for some seconds, and the
    /// wagons keep their size then.
    let whole: CGFloat

    @Environment(\.clipsSkin) private var skin
    @Environment(\.clipsIsLookedAt) private var isLookedAt
    @ClipsMoves private var moves
    @State private var memory = Memory()
    @State private var goesOn = false

    /// The size of the wagons that is on screen. It stays while a hand holds one, and as long as the same clips fit.
    private final class Memory { var last: (measure: TrainMeasure, place: TrainMeasure.Place)? }

    private var hand: TrainHand { model.hand }

    private func measure(_ seconds: [Double]) -> TrainMeasure {
        if hand.carried != nil, let last = memory.last { return last.measure }
        let ratio = model.format(video.compilation.format)?.ratio ?? 16 / 9, next = TrainMeasure.of(seconds, width: size.width, height: whole, ratio: ratio, keeping: memory.last)
        memory.last = (next, .init(seconds, width: size.width, height: whole, ratio: ratio))
        return next
    }

    /// The order on screen: the one of the plan, with the clip in the hand at the place where it hangs.
    static func order(_ entries: [ClipsCompilation.Entry], carried: String?, to: Int) -> [ClipsCompilation.Entry] {
        guard let carried, let from = entries.firstIndex(where: { $0.id == carried }) else { return entries }
        var order = entries
        order.insert(order.remove(at: from), at: min(max(0, to), order.count))
        return order
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.trainBoard")
        let order = Self.order(video.entries, carried: hand.carried?.id, to: hand.to), measure = measure(video.entries.map(\.playsSec))
        let layout = HubPerf.measure("clips.train.layout", "\(order.count) clips") { TrainLayout(order.map(\.playsSec), measure) }, aside = moves == .none ? nil : Self.aside
        let faces = Dictionary(order.map { ($0.id, model.face(of: $0)) }, uniquingKeysWith: { own, _ in own })
        ScrollViewReader { reader in
            ScrollView(.vertical) {
                ZStack(alignment: .topLeading) {
                    TrainLines(layout: layout)
                    // Only a real row can be scrolled to; a wagon stands where its offset puts it.
                    VStack(spacing: 0) { ForEach(0..<layout.rows, id: \.self) { row in Color.clear.frame(width: 1, height: measure.row).id("row \(row)") } }.padding(.top, measure.top).accessibilityHidden(true)
                    CardCell(model: model, video: video, kind: .intro, size: layout.intro.size).offset(x: layout.intro.minX, y: layout.intro.minY)
                    AddCard(model: model, at: layout.addAt, size: layout.add.size).offset(x: layout.add.minX, y: layout.add.minY).animation(aside, value: layout.add)
                    CardCell(model: model, video: video, kind: .end, size: layout.end.size).offset(x: layout.end.minX, y: layout.end.minY).animation(aside, value: layout.end)
                    ForEach(Array(order.enumerated()), id: \.element.id) { index, entry in
                        let frame = layout.wagons[index], face = faces[entry.id] ?? ClipFace(nil, entry: entry.clip, id: entry.id)
                        Wagon(model: model, entry: entry, face: face, number: index + 1, frame: frame, measure: measure, isHole: hand.carried?.id == entry.id, lift: lift)
                            .equatable()
                            .offset(x: frame.minX, y: frame.minY)
                            .animation(aside, value: frame)
                            .transition(.opacity)
                    }
                    ForEach(Array(order.enumerated()), id: \.element.id) { index, entry in
                        if let at = layout.joins[index], let join = entry.shows.transition ?? usual(entry) {
                            JoinChip(model: model, entry: entry, join: join, size: measure.chip).equatable().offset(x: at.x - measure.chip / 2, y: at.y - measure.chip / 2).animation(aside, value: at)
                        }
                    }
                    if let carried = hand.carried, let entry = order.first(where: { $0.id == carried.id }), let face = faces[entry.id] {
                        LiftedWagon(hand: hand, carried: carried, entry: entry, face: face, saysNote: measure.saysNote).zIndex(5)
                    }
                }
                .frame(width: size.width, height: max(layout.height, size.height), alignment: .topLeading)
                .background(TrainScroller(hand: hand, isCarrying: hand.isCarrying))
                .coordinateSpace(.named(Self.space))
                .contentShape(Rectangle())
                .onTapGesture { model.choose(nil) }
                .padding(.horizontal, ClipsMeasure.edge)
                .onGeometryChange(for: Bool.self) { page in page.bounds(of: .named("board")).map { page.frame(in: .named("board")).maxY > $0.height + 12 } ?? false } action: { goesOn = $0 }
            }
            .coordinateSpace(.named("board"))
            .scrollIndicators(.never)
            .scrollDisabled(layout.height <= size.height + 1)
            .overlay(alignment: .bottom) { PageFade(isShown: goesOn) }
            .onChange(of: model.chosen) { reveal(reader, layout, order) }
            .onChange(of: order.map(\.id)) { if hand.carried == nil { reveal(reader, layout, order) } }
        }
        // The trackpad ticks when the others make room, as it does in the apps of the Mac.
        .onChange(of: hand.to) { if isLookedAt, hand.isCarrying { NSHapticFeedbackManager.defaultPerformer.perform(.alignment, performanceTime: .drawCompleted) } }
        .onAppear { model.beside = { index, down in layout.beside(index, down: down) } }
        .onChange(of: layout) { model.beside = { index, down in layout.beside(index, down: down) } }
        .modifier(HandMoves(hand: hand))
        .onAppear { hold(order, measure) }
        .onChange(of: video.entries.map(\.id)) { hold(order, measure) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The clips of the video, in their order")
    }

    /// While the first clip hangs at another place, the one that is first then has no join, and the one from before gets the
    /// usual one for the moment.
    private func usual(_ entry: ClipsCompilation.Entry) -> ClipsCompilation.Entry.ShownJoin? {
        let usual = video.compilation.defaults.transition
        return .init(look: usual.look, ms: usual.ms ?? model.lengths[usual.look] ?? 300, byHand: false)
    }

    private func reveal(_ reader: ScrollViewProxy, _ layout: TrainLayout, _ order: [ClipsCompilation.Entry]) {
        guard let index = order.firstIndex(where: { $0.id == model.chosen }) else { return }
        withAnimation(moves.animation(ClipsMotion.release)) { reader.scrollTo("row \(layout.rowOf[index])") }
    }

    // MARK: The hand

    /// A wagon that did not change keeps the function of an earlier drawing, so this reads the plan of now and not `video`.
    private func lift(_ id: String, at finger: CGPoint) {
        guard let entries = model.open?.entries, let measure = memory.last?.measure, let from = entries.firstIndex(where: { $0.id == id }) else { return }
        let places = TrainLayout.places(for: from, of: entries.map(\.playsSec), measure)
        hand.lift(id, from: from, frame: places[from], at: finger, places: places)
    }

    /// A picture shows a clip in the hand.
    private func hold(_ order: [ClipsCompilation.Entry], _ measure: TrainMeasure) {
        guard let held = model.held, let from = video.entries.firstIndex(where: { $0.id == held.entry }) else { return }
        model.held = nil
        let places = TrainLayout.places(for: from, of: video.entries.map(\.playsSec), measure)
        hand.hold(held.entry, from: from, frame: places[from], at: CGPoint(x: size.width * held.x, y: size.height * held.y), places: places)
    }
}

/// How much a card in the hand may move: the setting of the window and the one of the Mac.
struct HandMoves: ViewModifier {
    let hand: TrainHand
    @ClipsMoves private var moves

    func body(content: Content) -> some View {
        content.onChange(of: moves, initial: true) { (hand.leans, hand.landing) = (moves.isFull, moves == .none ? nil : ClipsMotion.land) }
    }
}

/// The track under the wagons.
private struct TrainLines: View {
    let layout: TrainLayout
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.trainLines")
        Path { path in
            for line in layout.lines {
                path.move(to: CGPoint(x: line.from, y: line.y))
                path.addLine(to: CGPoint(x: line.to, y: line.y))
            }
        }
        .stroke(skin(.third).opacity(0.75), style: StrokeStyle(lineWidth: 2.5, dash: [6, 4]))
        .accessibilityHidden(true)
    }
}

/// The wagon in the hand: a card that hangs from the finger. It alone reads where the hand is, so nothing else is drawn again.
private struct LiftedWagon: View {
    let hand: TrainHand
    let carried: TrainHand.Carried
    let entry: ClipsCompilation.Entry
    let face: ClipFace
    let saysNote: Bool
    private static let edge: CGFloat = 9

    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isUp = false

    var body: some View {
        let _ = RenderProbe.hit("clips.liftedWagon")
        let up = isUp && !hand.isLanding, corner = carried.size.height * 0.13 + Self.edge
        WagonFace(entry: entry, face: face, number: hand.to + 1, size: carried.size, saysNote: saysNote)
            .equatable()
            .padding(.init(top: Self.edge, leading: Self.edge, bottom: 11, trailing: Self.edge))
            .background(RoundedRectangle(cornerRadius: corner, style: .continuous).fill(skin(.key)).shadow(color: .black.opacity(0.5), radius: 22, y: 18).opacity(up ? 1 : 0))
            .scaleEffect(up && moves.isFull ? 1.03 : 1, anchor: carried.grip)
            .rotationEffect(.degrees(hand.lean), anchor: carried.grip)
            .offset(x: hand.at.x - carried.size.width / 2 - Self.edge, y: hand.at.y - carried.size.height / 2 - Self.edge)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onAppear { withAnimation(moves == .none ? nil : ClipsMotion.pointIn) { isUp = true } }
    }
}

/// The lower edge of a page that goes on, so nobody takes a cut picture for its end.
struct PageFade: View {
    let isShown: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.pageFade")
        LinearGradient(colors: [skin(.window).opacity(0), skin(.window)], startPoint: .top, endPoint: .bottom).frame(height: 40).opacity(isShown ? 1 : 0)
            .animation(ClipsMotion.fade, value: isShown).allowsHitTesting(false).accessibilityHidden(true)
    }
}
