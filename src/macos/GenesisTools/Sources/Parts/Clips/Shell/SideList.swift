import SwiftUI

/// The places, the streamers, and what the app does now. In a small window only the signs stay.
struct SideList: View {
    let shell: ShellModel
    let isNarrow: Bool
    @Environment(\.clipsSkin) private var skin

    private static let signs: [ShellModel.Place: (symbol: String, tint: ClipsReason)] = [
        .today: ("sun.max.fill", .laugh), .browse: ("globe", .quiet), .clips: ("rectangle.stack.fill", .viewers), .compilations: ("film.stack.fill", .shout), .studio: ("wand.and.stars", .game),
        .posting: ("paperplane.fill", .chat), .looks: ("paintpalette.fill", .sound),
    ]

    var body: some View {
        let _ = RenderProbe.hit("clips.sideList")
        VStack(alignment: .leading, spacing: 0) {
            ForEach(ShellModel.Place.fixed, id: \.self) { place in
                let sign = Self.signs[place] ?? ("circle", .quiet)
                SideRow(isOn: shell.listed == place, isNarrow: isNarrow, title: place.title, count: count(place)) {
                    Image(systemName: sign.symbol).font(.system(size: 15, weight: .semibold)).foregroundStyle(skin(sign.tint, .sign)).frame(width: 19, height: 19)
                } act: { shell.go(place) }
            }
            if !shell.streamers.isEmpty {
                if isNarrow {
                    skin(.hairline).frame(height: 1).padding(.horizontal, 10).padding(.vertical, 12)
                } else {
                    StreamersHead(shell: shell)
                }
                ScrollView(.vertical) {
                    VStack(spacing: 0) {
                        ForEach(shell.streamers) { row in
                            SideRow(isOn: shell.listed == .streamer(row.slug), isNarrow: isNarrow, title: row.name, count: row.waiting, isLive: row.live) {
                                StreamerFace(row: row, size: 21, cover: shell.cover(of: row.slug))
                            } act: { shell.go(.streamer(row.slug)) }
                        }
                    }
                }
                .scrollIndicators(.never)
            }
            if !isNarrow, shell.streamers.isEmpty { StreamersHead(shell: shell) }
            if shell.streamers.isEmpty {
                SideRow(isOn: false, isNarrow: isNarrow, title: "Add one", isDim: true) {
                    Image(systemName: "plus").font(.system(size: 13, weight: .bold)).foregroundStyle(skin(.second)).frame(width: 21, height: 21)
                } act: { shell.work.asksForAddress = true }
            }
            Spacer(minLength: 12)
            SideRow(isOn: false, isNarrow: isNarrow, title: VoicesKey.title, tooltip: VoicesKey.tooltip) {
                Image(systemName: VoicesKey.symbol).font(.system(size: 15, weight: .semibold)).foregroundStyle(skin(.second)).frame(width: 21, height: 21)
            } act: { shell.studio.openVoices() }
            if shell.showsWorkLine { WorkLine(shell: shell, isNarrow: isNarrow) }
        }
        .padding(.horizontal, isNarrow ? 8 : 10)
        .padding(.top, 54)
        .padding(.bottom, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(skin(.side))
        .overlay(alignment: .topTrailing) {
            if !isNarrow {
                IconButton(systemName: "sidebar.left", tooltip: "Hide the list (⌃⌘S)") { shell.isListHidden = true }
                    .foregroundStyle(skin(.second)).padding(.top, 13).padding(.trailing, 12)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Places")
    }

    private func count(_ place: ShellModel.Place) -> Int? {
        switch place {
        case .clips: shell.clips.value?.count ?? shell.counts?.clips
        case .compilations: shell.compilations.list.value?.compilations.count
        case .posting: shell.counts?.posts
        default: nil
        }
    }
}

/// The word over the streamers, and the way to one more. The empty list says it with a row of its own.
private struct StreamersHead: View {
    let shell: ShellModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        HStack(spacing: 0) {
            Text("Streamers").font(ClipsFont.name(12)).foregroundStyle(skin(.third))
            Spacer(minLength: 0)
            if !shell.streamers.isEmpty { IconButton(systemName: "plus", tooltip: "Add a streamer, or paste a link") { shell.work.asksForAddress = true }.foregroundStyle(skin(.second)) }
        }
        .padding(.leading, 9).padding(.trailing, 3)
        .frame(height: 22)
        .padding(.top, 14).padding(.bottom, 3)
    }
}

/// One row: its sign, its name, a number, and a red dot while he is live.
private struct SideRow<Sign: View>: View {
    let isOn: Bool
    let isNarrow: Bool
    let title: String
    var count: Int?
    var isDim = false
    var isLive = false
    /// Says more than the name; without it only a narrow list has one, which is the name.
    var tooltip: String?
    @ViewBuilder let sign: Sign
    let act: () -> Void

    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.sideRow")
        // lint-rules-ignore: short list (the places and the watched streamers)
        Button(action: act) {
            HStack(spacing: 9) {
                sign
                if !isNarrow {
                    Text(verbatim: title).font(.system(size: 14, weight: isOn ? .bold : .semibold, design: .rounded)).foregroundStyle(isDim ? skin(.second) : skin(.text)).lineLimit(1)
                    Spacer(minLength: 4)
                    if isLive { Circle().fill(skin(.live)).frame(width: 8, height: 8) }
                    if let count, count > 0 { Text(verbatim: "\(count)").font(ClipsFont.name(12)).foregroundStyle(skin(.second)).monospacedDigit().contentTransition(.numericText()) }
                }
            }
            .padding(.horizontal, isNarrow ? 0 : 9)
            .frame(maxWidth: .infinity, alignment: isNarrow ? .center : .leading)
            .frame(height: 34)
            .overlay(alignment: .topTrailing) { if isNarrow, isLive { Circle().fill(skin(.live)).frame(width: 8, height: 8).padding(6) } }
            .background(isOn ? skin(.chosenRow) : skin(.chosenRow).opacity(isPointed ? 0.5 : 0), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .modifier(TooltipWhen(text: tooltip ?? (isNarrow ? title : nil)))
        .accessibilityLabel([title, count.map { "\($0)" }, isLive ? "live now" : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// His picture in the ring of his colour, or the first letter of his name.
struct StreamerFace: View {
    let row: ClipsStreamerRow
    let size: CGFloat
    /// His best cut-out, for a streamer whose own picture nobody has loaded.
    var cover: ClipCard.Cover?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.streamerFace")
        ZStack {
            Circle().fill(skin(.chosenRow))
            Text(verbatim: String(row.name.prefix(1)).uppercased()).font(.system(size: size * 0.48, weight: .semibold, design: .rounded)).foregroundStyle(skin(.second))
            if row.picture == nil, let cover {
                skin(streamer: row.mark)
                HeadPicture(path: cover.person, head: cover.head, width: size * 0.86, middle: size / 2, top: size * 0.08, foot: size)
            } else {
                ClipsPicture(filling: row.picture, pixels: size * 2)
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .padding(2)
        .overlay(Circle().inset(by: -1.25).strokeBorder(skin(streamer: row.mark, .sign), lineWidth: 2.5))
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// What the app does now, with Snip on his way along the dashed line. A click opens the list of the work.
private struct WorkLine: View {
    let shell: ShellModel
    let isNarrow: Bool
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    private var work: ClipsWork { shell.activity }
    private var isWorking: Bool { work.running > 0 }
    /// Nothing is done now, and something waits for him.
    private var isAsking: Bool { !isWorking && !work.paused && work.needsYou > 0 }
    private var line: String { isAsking ? "\(Plural.count(work.needsYou, "question")) \(work.needsYou == 1 ? "waits" : "wait") for you" : work.say }

    var body: some View {
        let _ = RenderProbe.hit("clips.workLine")
        Button { shell.showsWork.toggle() } label: {
            VStack(alignment: .leading, spacing: 4) {
                if isNarrow {
                    Snip(size: 24, mood: mood).frame(maxWidth: .infinity)
                } else {
                    HStack(spacing: 6) {
                        Text(verbatim: line).font(ClipsFont.label(12.5)).foregroundStyle(isAsking ? skin(.text) : skin(.second)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        // A bare number says nothing, so it always has its word.
                        if work.needsYou > 0, !isAsking { Text(verbatim: "\(work.needsYou) for you").font(ClipsFont.name(11.5)).foregroundStyle(skin(.ink)).fixedSize().padding(.horizontal, 7).frame(height: 18).background(skin(.laugh), in: Capsule()) }
                    }
                    if shell.choices.snip != .never, isWorking || shell.choices.snip == .everywhere { CutLine(share: isWorking ? work.share : nil, mood: mood).frame(height: 26) }
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 8)
            .background(skin(.chosenRow).opacity(isPointed ? 0.5 : 0), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        // Two lines hold about 50 letters, and a longer sentence is cut there.
        .modifier(TooltipWhen(text: isNarrow || line.count > 50 ? line : nil))
        .accessibilityLabel([line.hasSuffix(".") ? String(line.dropLast()) : line, work.needsYou > 0 && !isAsking ? "\(work.needsYou) \(work.needsYou == 1 ? "needs" : "need") you" : nil, "Show the work"].compactMap { $0 }.joined(separator: ", "))
    }

    private var mood: SnipDrawing.Mood { isWorking ? .works : work.needsYou > 0 ? .looks : .sleeps }
}

/// The dashed line that Snip cuts: his place is the real share that is done.
struct CutLine: View {
    let share: Double?
    var mood = SnipDrawing.Mood.works
    var size: CGFloat = 27
    @Environment(\.clipsSkin) private var skin
    @Environment(\.clipsIsLookedAt) private var isLookedAt
    @Environment(\.colorScheme) private var face
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.cutLine")
        GeometryReader { place in
            let way = place.size.width - size, at = way * min(1, max(0, share ?? (mood == .works ? 0.41 : 0)))
            ZStack(alignment: .topLeading) {
                if mood == .works {
                    Path { path in
                        // He lies on his side, so his middle is half his length down.
                        path.move(to: CGPoint(x: at + size * 0.9, y: size * 0.625 - 1))
                        path.addLine(to: CGPoint(x: place.size.width, y: size * 0.625 - 1))
                    }
                    .stroke(skin(.third), style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                }
                Group {
                    // He cuts only while there is work, somebody looks, and movement is wanted.
                    if mood == .works, isLookedAt, moves.isFull { SnipAtWork(size: size).id(face) } else { Snip(size: size, mood: mood) }
                }
                .rotationEffect(.degrees(mood == .works ? -90 : 0)).offset(x: at, y: -1)
            }
            .animation(moves.animation(ClipsMotion.number), value: share)
        }
    }
}
