import SwiftUI

/// The first step of a video: its shape, then its clips in their order. Nothing is drawn yet.
struct NewVideoPage: View {
    let shell: ShellModel
    let model: CompilationModel
    let cards: [ClipCard]
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    private var shown: [ClipCard] { cards.filter { model.person == nil || $0.streamer == model.person } }

    var body: some View {
        let _ = RenderProbe.hit("clips.newVideoPage")
        let isSmall = size.width < 1100, left: CGFloat = isSmall ? 220 : 322, right = size.width - left - ClipsMeasure.edge * 2 - (isSmall ? 30 : 48)
        HStack(alignment: .top, spacing: isSmall ? 30 : 48) {
            VStack(alignment: .leading, spacing: 0) {
                HStack {
                    PageTitle("A new video", size: isSmall ? 30 : 38)
                    Spacer(minLength: 0)
                }
                Text("First its shape.").font(ClipsFont.read(isSmall ? 13 : 15)).foregroundStyle(skin(.second)).padding(.top, 8)
                ShapeCards(model: model, cards: cards, width: left).padding(.top, isSmall ? 40 : 74)
                Text("You can change the shape later. The cuts, the words and the sound of each clip stay.").font(ClipsFont.read(13)).lineSpacing(3).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true).padding(.top, 30)
                Spacer(minLength: 0)
                if model.list.value?.compilations.isEmpty == false { Button("All videos") { _ = model.goBack() }.buttonStyle(.clipsKey()) }
            }
            .frame(width: left, alignment: .leading)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 12) {
                    PartTitle("Which clips?", size: isSmall ? 23 : 27)
                    Spacer(minLength: 0)
                    let count = min(6, shown.count)
                    if count > 1 { Button { model.takeBest(count, of: shown) } label: { KeyLabel(title: "Take the \(NumberWords.of(count)) best", symbol: "trophy.fill") }.buttonStyle(.clipsKey(model.picks.isEmpty ? .main : .plain)) }
                }
                .frame(height: 38)
                PersonFilter(shell: shell, model: model, cards: cards).padding(.top, 12)
                let columns = max(4, Int((right + 16) / (110 + 16))), wide = min(118, ((right - 16 * CGFloat(columns - 1)) / CGFloat(columns)).rounded(.down))
                PageScroll {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(wide), spacing: 0, alignment: .top), count: columns).enumerated().map { index, item in GridItem(item.size, spacing: index == columns - 1 ? 0 : (right - wide * CGFloat(columns)) / CGFloat(columns - 1), alignment: .top) }, alignment: .leading, spacing: 30) {
                        ForEach(shown) { card in PickCard(card: card, width: wide, number: model.picks.firstIndex(of: card.id).map { $0 + 1 }) { model.pick(card.id) } }
                    }
                    .padding(.init(top: 32, leading: 12, bottom: 24, trailing: 12))
                }
                .padding(.horizontal, -12)
                PickTray(model: model, cards: cards, width: right).padding(.top, 8)
            }
            .frame(width: right, alignment: .leading)
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .padding(.top, 26).padding(.bottom, 26)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }
}

/// The three shapes in their real proportions. In each of them stands somebody of his own clips.
private struct ShapeCards: View {
    let model: CompilationModel
    let cards: [ClipCard]
    let width: CGFloat

    static let sites = ["16x9": "YouTube", "9x16": "TikTok, Shorts", "1x1": "Instagram"]
    private static let looks: [(tint: ClipsReason, tilt: Double)] = [(.laugh, -1.2), (.viewers, 1.6), (.chat, -2)]

    var body: some View {
        let _ = RenderProbe.hit("clips.shapeCards")
        // A face of its own for each shape: the clearest cut-outs of different clips.
        let covers = Self.faces(cards), formats = Array(model.formats.enumerated())
        let wide = formats.filter { $0.element.ratio > 1.2 }, others = formats.filter { $0.element.ratio <= 1.2 }
        VStack(alignment: .leading, spacing: 58) {
            ForEach(wide, id: \.element.id) { index, format in card(index, format, covers, CGSize(width: width, height: (width / format.ratio).rounded())) }
            HStack(alignment: .top, spacing: 18) {
                ForEach(others, id: \.element.id) { index, format in
                    let own = (width - 18) * (format.ratio < 0.8 ? 0.505 : 0.49)
                    card(index, format, covers, CGSize(width: own.rounded(), height: (own / format.ratio).rounded()))
                }
            }
        }
    }

    /// Everybody comes once before somebody comes twice.
    static func faces(_ cards: [ClipCard]) -> [ClipCard.Cover] {
        let span = HubPerf.begin("clips.video.faces", "\(cards.count) clips")
        defer { span.end() }
        let clear = cards.filter { $0.cover.map { $0.poster != true } == true }.sorted { ($0.cover?.quality ?? 0) > ($1.cover?.quality ?? 0) }
        var seen: [String: Int] = [:]
        return clear.map { card in
            let turn = seen[card.streamer ?? "", default: 0]
            seen[card.streamer ?? ""] = turn + 1
            return (turn, card)
        }
        .enumerated().sorted { ($0.element.0, $0.offset) < ($1.element.0, $1.offset) }.compactMap { $0.element.1.cover }
    }

    private func card(_ index: Int, _ format: ClipsCompilations.Format, _ covers: [ClipCard.Cover], _ size: CGSize) -> some View {
        let look = Self.looks[index % Self.looks.count]
        return ShapeCard(format: format, site: Self.sites[format.id], cover: covers.indices.contains(index) ? covers[index] : covers.first, tint: look.tint, tilt: look.tilt, size: size, isOn: model.shape == format.id) { model.shape = format.id }
    }
}

private struct ShapeCard: View {
    let format: ClipsCompilations.Format
    let site: String?
    let cover: ClipCard.Cover?
    let tint: ClipsReason
    let tilt: Double
    let size: CGSize
    let isOn: Bool
    let act: () -> Void
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.shapeCard")
        let shape = RoundedRectangle(cornerRadius: 26, style: .continuous), isWide = format.ratio > 1.2, foot: CGFloat = isWide ? 0 : max(54, min(62, (size.height * 0.42).rounded())), over: CGFloat = isWide ? 34 : 28
        Button(action: act) {
            ZStack(alignment: .bottomLeading) {
                // A head over the edge makes the stack taller, and a shape without a size of its own would grow with it.
                shape.fill(skin(tint)).frame(width: size.width, height: size.height)
                if let cover, skin.look == .cutouts {
                    let head = isWide ? size.height * 0.78 : min(size.width * 0.88, (size.height - foot) * 0.86), tall = size.height - foot + over
                    StandingPicture(cover: cover, width: head, middle: isWide ? size.width * 0.7 : size.width / 2, tall: tall - 2, lift: isPointed && moves.isFull ? 5 : 0)
                        .frame(width: size.width, height: tall, alignment: .topLeading)
                        .clipShape(OpenTop(corner: isWide ? 26 : 0))
                        .offset(y: -foot)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: format.title).font(.system(size: isWide ? 21 : 18, weight: .heavy, design: .rounded))
                    if let site { Text(verbatim: site).font(ClipsFont.label(12)).opacity(0.75) }
                }
                .foregroundStyle(skin(.ink)).lineLimit(1).padding(.leading, 17).padding(.bottom, 12)
            }
            .frame(width: size.width, height: size.height, alignment: .bottomLeading)
            .background { if isOn { RoundedRectangle(cornerRadius: 33, style: .continuous).inset(by: -8).strokeBorder(skin(.text), lineWidth: 4) } }
            .rotationEffect(.degrees(moves.isFull ? tilt : 0))
            .scaleEffect(isPointed && moves.isFull ? 1.02 : 1)
            .contentShape(shape)
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .animation(moves.animation(ClipsMotion.release), value: isOn)
        .accessibilityLabel([format.title, format.id.replacingOccurrences(of: "x", with: " to "), site.map { "for \($0)" }].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(isOn ? [.isButton, .isSelected] : .isButton)
    }
}

/// Somebody who stands on the lower edge of his card: as large as his head should be, and never larger than the card and the air
/// over it. A card that is higher than he is shows its colour over him.
private struct StandingPicture: View {
    let cover: ClipCard.Cover
    let width: CGFloat
    let middle: CGFloat
    let tall: CGFloat
    let lift: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.standingPicture")
        let share = max(0.05, cover.head.width * HeadPicture.headOfFace)
        ClipsPicture(path: cover.person, pixels: min(1400, width / share * 2)) { image in
            let shape = CGFloat(image.height) / CGFloat(max(1, image.width)), crown = ClipsPictures.shared.crown(of: image, cover.person), whole = min(width / share, tall / max(0.05, (1 - crown) * shape)), height = whole * shape
            Image(decorative: image, scale: 1).resizable().interpolation(.high)
                .frame(width: whole, height: height)
                .offset(x: middle - (cover.head.x + cover.head.width / 2) * whole, y: tall + 2 - height + 6 - lift)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}

/// Everybody, or the clips of one streamer.
private struct PersonFilter: View {
    let shell: ShellModel
    let model: CompilationModel
    let cards: [ClipCard]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.personFilter")
        let counts = Dictionary(grouping: cards.compactMap(\.streamer), by: { $0 }).mapValues(\.count), people = shell.streamers.filter { counts[$0.slug] != nil }
        HStack(spacing: 8) {
            ScrollView(.horizontal) {
                HStack(spacing: 8) {
                    chip("All", cards.count, isOn: model.person == nil) { EmptyView() } act: { model.person = nil }
                    if people.count > 1 {
                        // lint-rules-ignore: short list (the streamers that have clips)
                        ForEach(people, id: \.slug) { row in chip(row.name, counts[row.slug] ?? 0, isOn: model.person == row.slug) { StreamerFace(row: row, size: 20, cover: shell.cover(of: row.slug)) } act: { model.person = model.person == row.slug ? nil : row.slug } }
                    }
                }
                .padding(.vertical, 4)
            }
            .scrollIndicators(.never)
            Text("The best first").font(ClipsFont.label(13)).foregroundStyle(skin(.second)).fixedSize()
        }
    }

    private func chip(_ title: String, _ count: Int, isOn: Bool, @ViewBuilder sign: () -> some View, act: @escaping () -> Void) -> some View {
        Button(action: act) {
            HStack(spacing: 8) {
                sign()
                Text(verbatim: title)
                Text(verbatim: "\(count)").opacity(0.7).monospacedDigit()
            }
            .font(ClipsFont.name(13)).foregroundStyle(isOn ? skin(.mainKeyText) : skin(.text))
            .padding(.horizontal, 12).frame(height: 32)
            .background(isOn ? skin(.mainKey) : skin(.field), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .accessibilityLabel("\(title), \(Plural.count(count, "clip"))")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// The clips that were taken, in their order. They can change places here already.
private struct PickTray: View {
    static let space = "tray"
    let model: CompilationModel
    let cards: [ClipCard]
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var hand = TrainHand()

    private static let gap: CGFloat = 14

    var body: some View {
        let _ = RenderProbe.hit("clips.pickTray")
        let picks = model.picks.compactMap { id in cards.first { $0.id == id } }, inner = width - 40, count = CGFloat(max(1, picks.count))
        let wide = max(84, min(126, (inner - Self.gap * (count - 1)) / count)).rounded(.down), high = (wide * 0.587).rounded(), seconds = picks.map(\.stageSec).reduce(0, +)
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                PartTitle(picks.isEmpty ? "Nothing taken yet" : picks.count == 1 ? "Your first one" : "Your \(NumberWords.of(picks.count)), in this order", size: 19)
                Spacer(minLength: 0)
                if !picks.isEmpty { Text(verbatim: ClipsTime.clock(seconds)).font(ClipsFont.label(13)).monospacedDigit().foregroundStyle(skin(.second)) }
            }
            if !picks.isEmpty {
                ScrollView(.horizontal) { row(picks, CGSize(width: wide, height: high)).padding(.top, 30).padding(.horizontal, 20) }
                    .scrollIndicators(.never)
                    .scrollDisabled(count * (wide + Self.gap) - Self.gap <= inner)
                    .padding(.horizontal, -20)
            }
            HStack(spacing: 12) {
                Text(verbatim: picks.isEmpty ? "Click the clips in the order in which they come." : "Drag them now or later. Each one gets a note with who plays.").font(ClipsFont.label(13)).foregroundStyle(skin(.second)).lineLimit(2)
                Spacer(minLength: 0)
                if !picks.isEmpty { Button(model.isStarting ? "Laying out" : "Lay them out") { model.layOut() }.buttonStyle(.clipsKey(.main, .large)).disabled(model.isStarting) }
            }
            .frame(minHeight: picks.isEmpty ? 24 : 55).padding(.top, picks.isEmpty ? 6 : 10)
        }
        .padding(.init(top: 16, leading: 20, bottom: 16, trailing: 20))
        .frame(width: width, alignment: .leading)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .animation(moves.animation(ClipsMotion.release), value: picks.isEmpty)
    }

    private func row(_ picks: [ClipCard], _ size: CGSize) -> some View {
        let places = picks.indices.map { CGRect(x: CGFloat($0) * (size.width + Self.gap), y: 0, width: size.width, height: size.height) }, whole = (places.last?.maxX ?? 0)
        var order = picks
        if let carried = hand.carried, let from = picks.firstIndex(where: { $0.id == carried.id }) { order.insert(order.remove(at: from), at: min(hand.to, order.count)) }
        return ZStack(alignment: .topLeading) {
            Path { path in
                path.move(to: CGPoint(x: 0, y: size.height / 2))
                path.addLine(to: CGPoint(x: whole, y: size.height / 2))
            }
            .stroke(skin(.third).opacity(0.75), style: StrokeStyle(lineWidth: 2.5, dash: [6, 4])).accessibilityHidden(true)
            ForEach(Array(order.enumerated()), id: \.element.id) { index, card in
                TrayCard(model: model, card: card, number: index + 1, count: order.count, size: size, isHole: hand.carried?.id == card.id, hand: hand, lift: { finger in
                    guard let from = picks.firstIndex(where: { $0.id == card.id }) else { return }
                    hand.lift(card.id, from: from, frame: places[from], at: finger, places: places)
                }, drop: { hand.drop { model.movePick($0, to: $1) } })
                .offset(x: places[index].minX)
                .animation(moves == .none ? nil : TrainBoard.aside, value: index)
                .transition(.opacity)
            }
            if let carried = hand.carried, let card = picks.first(where: { $0.id == carried.id }) { TrayLifted(hand: hand, carried: carried, face: ClipFace(card, id: card.id)).zIndex(3) }
        }
        .frame(width: whole, height: size.height + 26, alignment: .topLeading)
        .background(TrainScroller(hand: hand, isCarrying: hand.isCarrying))
        .modifier(HandMoves(hand: hand))
        .coordinateSpace(.named(Self.space))
    }
}

private struct TrayCard: View {
    let model: CompilationModel
    let card: ClipCard
    let number: Int
    let count: Int
    let size: CGSize
    let isHole: Bool
    let hand: TrainHand
    let lift: (CGPoint) -> Void
    let drop: () -> Void
    @Environment(\.clipsSkin) private var skin
    @GestureState private var isDown = false
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.trayCard")
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        VStack(alignment: .leading, spacing: 9) {
            ZStack(alignment: .topLeading) {
                if isHole { shape.fill(skin(card.reason).opacity(0.12)).overlay(shape.strokeBorder(skin(card.reason), style: StrokeStyle(lineWidth: 2, dash: [6, 4]))) }
                WidePoster(face: ClipFace(card, id: card.id), size: size, corner: 14).equatable()
                    .overlay(alignment: .topLeading) { NumberTag(number: number, size: 24).offset(x: -7, y: -8) }
                    .overlay(alignment: .topTrailing) {
                        // lint-rules-ignore: short list (one key, on the card under the pointer)
                        if isPointed { Button { model.pick(card.id) } label: { Image(systemName: "xmark").font(.system(size: 9, weight: .heavy)).foregroundStyle(.white).frame(width: 20, height: 20).background(.black.opacity(0.7), in: Circle()).contentShape(Rectangle()) }.buttonStyle(CardPress()).instantTooltip("Take it out").offset(x: 6, y: -6) }
                    }
                    .opacity(isHole ? 0 : 1)
            }
            .frame(width: size.width, height: size.height)
            Text(verbatim: ClipsTime.clock(card.stageSec)).font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.second)).lineLimit(1)
        }
        .contentShape(Rectangle())
        .onHover { isPointed = $0 }
        .gesture(DragGesture(minimumDistance: TrainHand.least, coordinateSpace: .named("tray"))
            .updating($isDown) { _, down, _ in down = true }
            .onChanged { drag in
                guard !hand.isLetGo else { return }
                if hand.carried?.id != card.id || hand.isLanding { lift(drag.startLocation) }
                hand.move(to: drag.location, speed: drag.velocity.width)
            })
        .onChange(of: isDown) { if !isDown { drop() } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Clip \(number) of \(count), \(card.title), \(ClipsTime.length(card.stageSec))")
        .accessibilityActions {
            if number > 1 { Button("Move earlier") { model.movePick(card.id, to: number - 2) } }
            if number < count { Button("Move later") { model.movePick(card.id, to: number) } }
            Button("Take it out") { model.pick(card.id) }
        }
    }
}

private struct TrayLifted: View {
    let hand: TrainHand
    let carried: TrainHand.Carried
    let face: ClipFace
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.trayLifted")
        WidePoster(face: face, size: carried.size, corner: 14).equatable()
            .overlay(alignment: .topLeading) { NumberTag(number: hand.to + 1, size: 24).offset(x: -7, y: -8) }
            .shadow(color: .black.opacity(hand.isLanding ? 0 : 0.5), radius: 12, y: 10)
            .rotationEffect(.degrees(hand.lean), anchor: carried.grip)
            .offset(x: hand.at.x - carried.size.width / 2, y: hand.at.y - carried.size.height / 2)
            .allowsHitTesting(false).accessibilityHidden(true)
    }
}
