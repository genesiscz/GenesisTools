import SwiftUI

/// Seven days with their posts at their hour, and the kept clips that have no time yet. A week without a post is no grey wall:
/// its days are low, each shows the hour at which a post usually goes out, and the clips stand large under them.
struct WeekBoard: View {
    private static let shelf: CGFloat = 150
    private static let first = 8.0
    private static let low: CGFloat = 176
    /// The hours at which most people look at a phone. The page of the text offers the same ones.
    private static let usual = [(19, 30), (17, 0), (21, 0)]

    let shell: ShellModel
    let plan: ClipsPlan
    let start: Date
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var carried: Carried?

    struct Carried: Equatable { let clip: String; var at: CGPoint; var speed: CGFloat }

    private var kept: [ClipCard] { shell.offeredClips ?? [] }
    private var invites: Bool { shell.invitesPosts }

    var body: some View {
        let _ = RenderProbe.hit("clips.weekBoard")
        GeometryReader { place in
            let day = (width - 8 * 6) / 7, height = invites ? Self.low : max(240, place.size.height - Self.shelf - 22)
            ZStack(alignment: .topLeading) {
                HStack(spacing: 8) { ForEach(0..<7, id: \.self) { index in column(index, height: height, width: day) } }
                if invites { wall(day: day, height: height, room: place.size.height - height - 24).offset(y: height + 24) } else { shelf(day: day, height: height).offset(y: height + 20) }
                if let carried, let card = shell.card(carried.clip) {
                    ClipCover(card: card, size: CGSize(width: 82, height: 92), head: 13)
                        .rotationEffect(.degrees(moves.isFull ? max(-7, min(7, carried.speed / 60)) : 0))
                        .scaleEffect(1.05)
                        .shadow(color: .black.opacity(0.45), radius: 7, y: 16)
                        .position(carried.at)
                        .allowsHitTesting(false)
                }
            }
            .coordinateSpace(.named("week"))
        }
    }

    private func date(_ index: Int) -> Date { Calendar.current.date(byAdding: .day, value: index, to: start) ?? start }

    private func y(_ date: Date, _ height: CGFloat) -> CGFloat {
        let parts = Calendar.current.dateComponents([.hour, .minute], from: date), hour = Double(parts.hour ?? 0) + Double(parts.minute ?? 0) / 60
        return 40 + (height - 40 - 122) * (max(Self.first, hour) - Self.first) / (24 - Self.first)
    }

    /// The cards of a day at their hour, pushed down so that none covers another.
    static func tops(_ wished: [CGFloat], tall: CGFloat, in height: CGFloat) -> [CGFloat] {
        guard !wished.isEmpty else { return [] }
        let step = min(tall, (height - 40) / CGFloat(wished.count))
        var tops = wished
        for index in tops.indices.dropFirst() { tops[index] = max(tops[index], tops[index - 1] + step) }
        var limit = height - step
        for index in tops.indices.reversed() {
            tops[index] = max(40, min(tops[index], limit))
            limit = tops[index] - step
        }
        return tops
    }

    /// The hour that a day offers: the usual one, or another one when that has gone by or has a post. A day that is over offers none.
    static func offer(on day: Date, now: Date = .now, taken: [Date] = [], calendar: Calendar = .current) -> Date? {
        usual.compactMap { calendar.date(bySettingHour: $0.0, minute: $0.1, second: 0, of: day) }
            .first { time in PublishModel.isAhead(time, now) && !taken.contains { abs($0.timeIntervalSince(time)) < 3600 } }
    }

    private func column(_ index: Int, height: CGFloat, width: CGFloat) -> some View {
        let date = date(index), isToday = Calendar.current.isDateInToday(date), cards = plan.cards.filter { $0.date.map { Calendar.current.isDate($0, inSameDayAs: date) } ?? false }.sorted { $0.at < $1.at }
        let tops = Self.tops(cards.map { y($0.date ?? date, height) }, tall: 122, in: height), slot = slot(in: index, width: width, height: height)
        let offer = cards.isEmpty && slot == nil && !kept.isEmpty ? Self.offer(on: date) : nil
        return ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: 18, style: .continuous).fill(skin(.field))
            if isToday { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(skin(.text).opacity(0.5), lineWidth: 2) }
            Text(verbatim: isToday ? "Today" : ClipsTime.day(date)).font(ClipsFont.name(12))
                .foregroundStyle(isToday ? skin(.mainKeyText) : skin(.second))
                .padding(.horizontal, 9).frame(height: 22).background { if isToday { Capsule().fill(skin(.mainKey)) } }
                .frame(width: width).padding(.top, 9)
            if let offer { offered(offer, height: height, width: width) }
            ForEach(Array(cards.enumerated()), id: \.element.id) { place, card in
                PlannedCard(shell: shell, card: card, width: width - 16, showsLabel: plan.sharedLabel == nil, isTight: cards.count > 1 && (height - 40) / CGFloat(cards.count) < 122).offset(x: 8, y: tops[place])
            }
            if let slot {
                RoundedRectangle(cornerRadius: 14, style: .continuous).fill(skin(.sound, .band))
                    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(skin(.sound), style: StrokeStyle(lineWidth: 2, dash: [6, 4])))
                    .overlay(alignment: .bottom) { Text(verbatim: ClipsTime.hour(slot)).font(ClipsFont.part(12)).foregroundStyle(skin(.text)).padding(.bottom, 8) }
                    .frame(width: width - 16, height: 118)
                    .offset(x: 8, y: min(height - 126, y(slot, height)))
            }
        }
        .frame(width: width, height: height)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(isToday ? "Today" : ClipsTime.day(date)), \(Plural.count(cards.count, "post"))")
    }

    /// The place that a day keeps free. A clip is dropped on it, or a click takes the next clip that has no time.
    @ViewBuilder private func offered(_ time: Date, height: CGFloat, width: CGFloat) -> some View {
        if let next = shell.pickedClip ?? kept.first {
            let hour = ClipsTime.hour(time)
            Button { shell.open(text: next.id, at: time) } label: { OfferedPlace(hour: hour, isLit: carried != nil).frame(width: width - 16, height: 118) }
                .buttonStyle(CardPress())
                .instantTooltip("Drop a clip here, or click to plan \u{201C}\(next.title)\u{201D}")
                .accessibilityLabel("Plan \(next.title) for \(ClipsTime.day(time)), \(hour)")
                .offset(x: 8, y: min(height - 126, y(time, height)))
        }
    }

    /// The time under the carried card, in the day where it hangs. A time that is over is none.
    private func slot(in index: Int, width: CGFloat, height: CGFloat) -> Date? {
        guard let carried, let day = time(at: carried.at, width: width, height: height), Calendar.current.isDate(day, inSameDayAs: date(index)) else { return nil }
        return day
    }

    /// The day under a point of the week, or nil when the point is beside it.
    static func day(at x: CGFloat, width: CGFloat) -> Int? {
        // `Int` rounds towards zero, so a point left of the week would else be the first day.
        guard x >= 0 else { return nil }
        let index = Int(x / (width + 8))
        return index < 7 ? index : nil
    }

    private func time(at point: CGPoint, width: CGFloat, height: CGFloat) -> Date? {
        guard let index = Self.day(at: point.x, width: width), point.y > 0, point.y < height else { return nil }
        // A low day has no room for hours, so it takes the one that it shows.
        if invites { return Self.offer(on: date(index)) }
        let share = max(0, min(1, (point.y - 60 - 40) / max(1, height - 40 - 122))), half = ((Self.first + share * (24 - Self.first)) * 2).rounded() / 2
        let time = Calendar.current.date(byAdding: .minute, value: Int(min(23.5, half) * 60), to: date(index)) ?? date(index)
        return time > .now ? time : nil
    }

    // MARK: Without a time

    /// The clips of an empty week: large, under the days, seven in a row.
    private func wall(day: CGFloat, height: CGFloat, room: CGFloat) -> some View {
        let size = CGSize(width: day - 16, height: ((day - 16) * 1.24).rounded())
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 10) {
                PartTitle("Drag one to a day")
                unmade
                Spacer(minLength: 8)
                planner
            }
            ScrollViewReader { reader in
                ScrollView(.vertical) {
                    LazyVGrid(columns: Array(repeating: GridItem(.fixed(day), spacing: 8, alignment: .top), count: 7), alignment: .leading, spacing: 34) {
                        ForEach(kept) { shelfCard($0, size: size, head: 20, day: day, height: height).id($0.id) }
                    }
                    .padding(.top, 34)
                    .padding(.bottom, 26)
                }
                .scrollIndicators(.never)
                .onChange(of: shell.walked) { if let id = shell.pickedClip?.id { withAnimation(moves.animation(ClipsMotion.release)) { reader.scrollTo(id) } } }
            }
        }
        .frame(width: width, height: max(120, room), alignment: .topLeading)
    }

    /// The same without a mouse: the marked clip, its next free day, and the other days in a menu.
    @ViewBuilder private var planner: some View {
        if let clip = shell.pickedClip, let first = shell.posting.offer(on: nil) {
            Button { shell.planPicked() } label: { KeyLabel(title: "Plan it for \(PublishModel.inLine(first))", letter: "P") }
                .buttonStyle(.clipsKey()).instantTooltip("\u{201C}\(clip.title)\u{201D}. The arrows mark another clip, and 1 to 7 take another day")
                .accessibilityLabel("Plan \(clip.title) for \(PublishModel.words(of: first))")
            MenuButton(style: .clipsKey(), items: {
                (0..<7).compactMap { index in shell.posting.offer(on: index).map { time in MenuButtonItem.action(PublishModel.words(of: time)) { shell.planPicked(on: index) } } }
            }) { Image(systemName: "chevron.down").font(.system(size: 10, weight: .bold)) }
                .accessibilityLabel("Plan \(clip.title) for another day")
        }
    }

    @ViewBuilder private var unmade: some View {
        let count = shell.keptUnmade
        if count > 0 { Button(count == 1 ? "One more is not ready" : "\(count) more are not ready") { shell.go(.clips) }.buttonStyle(.plain).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).instantTooltip("Look at them on Clips") }
    }

    private func shelf(day: CGFloat, height: CGFloat) -> some View {
        let kept = kept, keepers = Set(plan.cards.flatMap(\.rows).compactMap(\.keeper))
        return VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                PartTitle("Kept, no time yet", size: 16)
                if kept.count > 5 { Text(verbatim: "\(kept.count)").font(ClipsFont.name(13)).monospacedDigit().foregroundStyle(skin(.second)) }
                unmade
                Spacer(minLength: 8)
                planner
            }
            .frame(height: 30)
            HStack(alignment: .bottom, spacing: 14) {
                if kept.isEmpty {
                    Text(verbatim: plan.cards.contains { $0.group == .waits } ? "Every clip that you kept has its day." : "Keep a clip on Today, and it waits here for its hour.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).frame(height: 70)
                    Spacer(minLength: 0)
                } else {
                    ScrollView(.horizontal) {
                        LazyHStack(alignment: .bottom, spacing: 14) { ForEach(kept) { shelfCard($0, size: CGSize(width: 72, height: 70), head: 11, day: day, height: height) } }
                            // The heads over the cards and the names under them belong to the row, or its edge would cut them.
                            .padding(.init(top: 22, leading: 4, bottom: 22, trailing: 4))
                    }
                    .scrollIndicators(.never)
                    .frame(height: 114)
                    .padding(.init(top: -22, leading: -4, bottom: -22, trailing: 0))
                }
                // What the two signs on the posts mean, and only the ones that are there.
                // A shelf that is full needs the room, and the signs say it themselves under the pointer.
                if CGFloat(kept.count) * 86 + 290 < width { VStack(alignment: .leading, spacing: 9) {
                    if keepers.contains("mac") { legend("laptopcomputer", "This Mac sends it, so it must be awake") }
                    if keepers.contains("site") { legend("icloud.fill", "The site has it and posts it by itself") }
                } }
            }
            .padding(.top, 22)
        }
        .frame(width: width, alignment: .leading)
    }

    private func legend(_ symbol: String, _ words: String) -> some View {
        HStack(spacing: 9) {
            Image(systemName: symbol).font(.system(size: 12)).foregroundStyle(skin(.text)).frame(width: 17)
            Text(verbatim: words).font(ClipsFont.label(12.5)).foregroundStyle(skin(.second))
        }
        .fixedSize()
        .accessibilityElement(children: .combine)
    }

    private func shelfCard(_ card: ClipCard, size: CGSize, head: CGFloat, day: CGFloat, height: CGFloat) -> some View {
        let isAway = carried?.clip == card.id, isLarge = size.width > 100, isPicked = shell.posting.picked == card.id && shell.pickedClip != nil
        return Button { shell.open(text: card.id) } label: {
            VStack(spacing: isLarge ? 9 : 4) {
                ZStack {
                    if isAway {
                        RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(skin(.third), style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                    } else if isLarge {
                        ClipCover(card: card, size: size, head: head)
                    } else {
                        ClipCover(card: card, size: size, head: head, gameHeight: 28, headWidth: 44)
                    }
                }
                .frame(width: size.width, height: size.height)
                .background { if isPicked { RoundedRectangle(cornerRadius: ClipsMeasure.cardCorner + 5, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                if isLarge { Text(verbatim: ClipsWords.title(card.title)).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).lineLimit(2).multilineTextAlignment(.leading).frame(width: size.width, alignment: .leading).opacity(isAway ? 0.4 : 1) }
            }
            .overlay(alignment: .bottom) { if !isAway, !isLarge { Text(verbatim: card.title).font(ClipsFont.label(11)).foregroundStyle(skin(.second)).lineLimit(1).frame(width: 78).offset(y: 18) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .frame(width: isLarge ? day : nil)
        .contextMenu {
            Button("Text to Post…") { shell.open(text: card.id) }
            Divider()
            ForEach(0..<7, id: \.self) { index in if let time = shell.posting.offer(on: index) { Button("Plan for \(PublishModel.words(of: time))") { shell.open(text: card.id, at: time) } } }
        }
        .instantTooltip("\(card.title). Drag it to a day, or click to write its text.")
        .accessibilityLabel("\(card.title), kept, no time yet")
        .highPriorityGesture(DragGesture(minimumDistance: 6, coordinateSpace: .named("week"))
            .onChanged { StepPace.step("clips.week.drag"); carried = Carried(clip: card.id, at: $0.location, speed: $0.velocity.width) }
            .onEnded { end in
                StepPace.end("clips.week.drag")
                carried = nil
                if let time = time(at: end.location, width: day, height: height) { shell.open(text: card.id, at: time) }
            })
    }
}

/// A free place in a day, with its hour. It answers the pointer, and it lights up while a clip is carried.
private struct OfferedPlace: View {
    let hour: String
    let isLit: Bool
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.offeredPlace")
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous), isOn = isPointed || isLit
        VStack(spacing: 7) {
            Image(systemName: "plus").font(.system(size: 15, weight: .bold)).opacity(isOn ? 1 : 0.7)
            Text(verbatim: hour).font(ClipsFont.part(13)).monospacedDigit()
        }
        .foregroundStyle(isOn ? skin(.text) : skin(.second))
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(shape.fill(skin(.text).opacity(isOn ? 0.08 : 0)))
        .overlay(shape.strokeBorder(isOn ? skin(.text) : skin(.third), style: StrokeStyle(lineWidth: 2, dash: [6, 5])))
        .contentShape(Rectangle())
        .onHover { isPointed = $0 }
    }
}

/// A post in the week. A laptop: this Mac sends it. A cloud: the site has it.
struct PlannedCard: View {
    let shell: ShellModel
    let card: ClipsPlan.Card
    let width: CGFloat
    /// Not every post of the week has the same label.
    var showsLabel = true
    /// The next post of the day stands so near that there is no room under the hour.
    var isTight = false
    @Environment(\.clipsSkin) private var skin
    @Environment(\.clipsIsLookedAt) private var isLookedAt
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.plannedCard")
        let clip = shell.card(card.clipId), isChosen = shell.posting.chosen == card.id && shell.pickedClip == nil, views = card.rows.compactMap(\.views).max()
        // lint-rules-ignore: short list (the posts of one week)
        Button { shell.choose(post: card) } label: {
            VStack(alignment: .leading, spacing: 0) {
                Group {
                    if let clip { ClipCover(card: clip, size: CGSize(width: width, height: width), head: 13, gameHeight: (width * 0.41).rounded(), headWidth: width * 0.59) } else {
                        RoundedRectangle(cornerRadius: 18, style: .continuous).fill(skin(.key)).frame(width: width, height: width)
                    }
                }
                .background { if isChosen { RoundedRectangle(cornerRadius: 24, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                .overlay { if shell.posting.justOut.contains(card.id), shell.choices.celebrates == .posted, moves.isFull, isLookedAt { Paper(id: card.id).frame(width: width * 3.4, height: width * 3.4) } }
                .overlay(alignment: .bottomTrailing) {
                    if let keeper = card.rows.first?.keeper {
                        Image(systemName: keeper == "mac" ? "laptopcomputer" : "icloud.fill").font(.system(size: 9.5)).foregroundStyle(skin(.text))
                            .frame(width: 21, height: 21).background(skin(.window), in: Circle()).shadow(color: .black.opacity(0.3), radius: 2, y: 1).offset(x: 5, y: 1)
                            .instantTooltip(keeper == "mac" ? "This Mac sends it, so it must be awake" : "The site has it and posts it by itself")
                    }
                }
                .overlay(alignment: .bottomLeading) { if isNarrow { signs.padding(5).shadow(color: .black.opacity(0.35), radius: 2, y: 1) } }
                .overlay(alignment: .topLeading) {
                    if showsLabel, let label = card.label { Text(verbatim: label).font(.system(size: 10, weight: .heavy, design: .rounded)).foregroundStyle(skin(.ink)).padding(.horizontal, 6).frame(height: 17).background(skin(.paper), in: Capsule()).shadow(color: .black.opacity(0.3), radius: 2, y: 1).offset(x: -4, y: -4) }
                }
                HStack(spacing: 2) {
                    Text(verbatim: card.date.map { ClipsTime.hour($0) } ?? "").font(ClipsFont.part(12.5)).monospacedDigit().foregroundStyle(skin(.text)).lineLimit(1).fixedSize()
                    Spacer(minLength: 0)
                    if !isNarrow { signs }
                }
                .frame(width: width, alignment: .leading)
                .padding(.top, 6)
                if !isTight, let link = shell.linkSays(card) { Text(verbatim: link.words).font(ClipsFont.label(11.5)).foregroundStyle(link.isMissing ? skin(.warning) : skin(.second)).lineLimit(1).minimumScaleFactor(0.85).padding(.top, 3) }
                if !isTight, let views { Text(verbatim: "\(ClipsNumbers.whole(views)) views").font(ClipsFont.label(11.5)).foregroundStyle(skin(.second)).lineLimit(1).padding(.top, 3) }
            }
            .frame(width: width)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .contextMenu {
            ForEach(PostingModel.acts(of: card), id: \.self) { act in Button(act.title) { shell.posting.act(act, on: card) } }
        }
        .accessibilityLabel("\(clip?.title ?? "A clip"), \(card.rows.map { SiteSign.name($0.platform) }.joined(separator: " and ")). \(card.rows.first?.title ?? "")")
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }

    /// A narrow day has no room for them beside the hour, so they lie on the picture there.
    private var isNarrow: Bool { width < 72 }

    @ViewBuilder private var signs: some View {
        let shown = card.rows.count > 2 ? 1 : 2
        HStack(spacing: 2) {
            ForEach(card.rows.prefix(shown)) { SiteSign(platform: $0.platform, size: 14) }
            if card.rows.count > shown { Text(verbatim: "+\(card.rows.count - shown)").font(ClipsFont.name(11)).foregroundStyle(isNarrow ? .white : skin(.second)).shadow(color: .black.opacity(isNarrow ? 0.8 : 0), radius: 2).fixedSize() }
        }
    }
}
