import SwiftUI

/// What came in since the last look: the clips that viewers made, each night as a landscape, and what goes out today.
struct TodayPage: View {
    let shell: ShellModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.todayPage")
        switch shell.today {
        case .idle, .loading: PageWaits(title: "Reading what came in")
        case .failed(let failure): PageFailed(failure: failure) { shell.start() }
        case .loaded(let today):
            if !today.streams.isEmpty {
                filled(today)
            } else if shell.isFirstStart {
                FirstStart(shell: shell, size: size)
            } else if shell.clips.value == nil, shell.clips.failure == nil, (shell.counts?.clips ?? 0) > 0 {
                // The clips come a moment after the streams, and "Nothing new" would jump away again.
                PageWaits(title: "Reading what came in")
            } else if !shell.kept.isEmpty || !today.asks.isEmpty {
                QuietToday(shell: shell, today: today, size: size)
            } else {
                TodayEmpty(shell: shell, today: today)
            }
        }
    }

    private func filled(_ today: ClipsToday) -> some View {
        let width = size.width - ClipsMeasure.edge * 2
        return PageScroll {
            VStack(alignment: .leading, spacing: 0) {
                TodayHead(shell: shell, today: today, width: width)
                if let best = today.best, let clip = shell.card(best.clipId) { BetterThanUsual(title: clip.title, views: best) { shell.choose(clip.id) }.padding(.top, 10) }
                if let held = shell.heldWords { HeldRow(words: held) { shell.panel.pause(false) }.padding(.top, 16) }
                ForEach(today.asks.filter { $0.isUrgent }) { AskRow(shell: shell, ask: $0).padding(.top, 16) }
                let theirs = today.streams.flatMap(\.ofViewers)
                if !theirs.isEmpty {
                    PartTitle(today.streams.count { !$0.ofViewers.isEmpty } == 1 ? "What his viewers clipped" : "What viewers clipped").padding(.top, 18)
                    CardRows(shell: shell, cards: theirs, width: width, size: ClipsMeasure.card).padding(.top, 34)
                }
                let others = today.streams.flatMap(\.withoutHour)
                if !others.isEmpty {
                    PartTitle(theirs.isEmpty ? "The clips" : "More clips").padding(.top, 22)
                    CardRows(shell: shell, cards: others, width: width, size: ClipsMeasure.card).padding(.top, 38)
                }
                ForEach(today.streams.filter { !$0.isFolder && (!$0.ofNight.isEmpty || !$0.moments.isEmpty || $0.ofViewers.isEmpty && $0.withoutHour.isEmpty) }) { stream in
                    NightField(shell: shell, stream: stream, width: width).padding(.top, 24)
                }
                TodayFoot(shell: shell, today: today, width: width).padding(.top, 14)
                if !today.unreadable.isEmpty {
                    Button { shell.go(.clips) } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 12)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
                            Text(verbatim: "\(Plural.count(today.unreadable.count, "clip")) cannot be read. Clips says why.").font(ClipsFont.read(13)).foregroundStyle(skin(.second))
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .padding(.top, 16)
                }
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .padding(.top, 26)
            .padding(.bottom, 28)
            .frame(width: size.width, alignment: .leading)
        }
    }
}

/// All work is stopped and something waits for it: what, and the way on.
struct HeldRow: View {
    let words: String
    let act: () -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.heldRow")
        HStack(spacing: 14) {
            Image(systemName: "pause.fill").font(.system(size: 15)).foregroundStyle(skin(.text)).accessibilityHidden(true)
            Text(verbatim: words).font(ClipsFont.part(15)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button("Go on", action: act).buttonStyle(.clipsKey(.main)).fixedSize()
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .background(skin(.quiet, .band), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }
}

/// One line for the clip that does better than his posts usually do. Only the site's numbers, and no paper.
private struct BetterThanUsual: View {
    let title: String
    let views: ClipsToday.Views
    let act: () -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.betterThanUsual")
        Button(action: act) {
            HStack(spacing: 8) {
                SiteSign(platform: views.platform, size: 17)
                Text(verbatim: "\(title): \(ClipsNumbers.whole(views.now)) views, usual \(ClipsNumbers.whole(Int((views.usual ?? 0).rounded())))").font(ClipsFont.label(13.5)).foregroundStyle(skin(.text)).monospacedDigit().lineLimit(1)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
    }
}

struct TodayHead: View {
    let shell: ShellModel
    let today: ClipsToday
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.todayHead")
        let clips = today.clips.filter(\.ready), open = clips.count { shell.stage(of: $0) == .new }
        let isDone = open == 0 && !clips.isEmpty, unmade = today.clips.count { !$0.isShown } + today.streams.flatMap(\.unmade).count
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 12) {
                Text(verbatim: isDone ? "All done" : clips.isEmpty ? unmade > 0 ? "\(Plural.count(unmade, "clip")) on the way" : "Nothing to decide" : Plural.count(clips.count, "new clip"))
                    .font(ClipsFont.page()).tracking(ClipsFont.tracking(46)).foregroundStyle(skin(.text))
                    .contentTransition(.numericText())
                    .lineLimit(1).minimumScaleFactor(0.7)
                    .frame(height: 46)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                let kept = shell.kept.count
                if isDone, kept > 0 { Button { shell.planWeek() } label: { KeyLabel(title: "Plan the \(Plural.count(kept, "clip"))", letter: "⏎") }.buttonStyle(.clipsKey(.main)) }
                UndoKey(shell: shell)
                if clips.count <= 24 { ClipDots(shell: shell, cards: clips).padding(.trailing, 2) }
            }
            Text(verbatim: Self.lead(today, done: clips.count - open, open: open, kept: clips.count { [.kept, .planned, .out].contains(shell.stage(of: $0)) }))
                .font(ClipsFont.read(15)).foregroundStyle(skin(.second)).lineLimit(2)
        }
        .animation(moves.animation(ClipsMotion.number), value: open)
    }

    static func lead(_ today: ClipsToday, done: Int, open: Int, kept: Int, now: Date = .now) -> String {
        if open == 0, done > 0 { return "\(done) looked at, \(kept) kept." }
        let names = today.streams.map(\.name).filter { !$0.isEmpty }.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
        var words = ""
        if today.streams.contains(where: \.isFolder) {
            // Clips of a folder are no stream, so the sentence counts what came from where.
            let theirs = today.streams.filter(\.isFolder).flatMap(\.clips).filter(\.ready).count
            let rest = today.streams.filter { !$0.isFolder }.map { stream in
                "\(stream.clips.count(where: \.ready)) from \(ClipsTime.date(stream.startedAt).map { "the stream of \(ClipsTime.date($0))" } ?? (stream.name.isEmpty ? "a stream" : "a stream of \(stream.name)"))"
            }
            words = ([Plural.count(theirs, "clip") + " from viewers"] + rest).joined(separator: ", ") + "."
        } else if let only = today.streams.first, today.streams.count == 1 {
            // Only what is known: a stream can come without its name, its start or its length.
            let long = only.durationSec > 0 ? "for \(ClipsTime.spoken(only.durationSec))" : nil
            let night = ClipsTime.date(only.startedAt).map { ClipsTime.night($0, lasting: only.durationSec, now: now).lowercasedFirst(unlessDay: true) }
            words = [only.name.isEmpty ? "Somebody streamed" : "\(only.name) streamed", long, night].compactMap { $0 }.joined(separator: " ") + "."
        } else if names.count > 1 {
            words = "\(names.dropLast().joined(separator: ", ")) and \(names.last ?? "") streamed."
        } else {
            words = names.first.map { "\($0) streamed \(today.streams.count) times." } ?? "\(today.streams.count) streams came in."
        }
        return done == 0 ? words : words + " You did \(done), \(open) to go."
    }
}

private extension String {
    /// "last night" in the middle of a sentence; the name of a day keeps its large letter and gets its "on".
    func lowercasedFirst(unlessDay: Bool) -> String {
        ["Last night", "Yesterday", "Today"].contains(self) ? prefix(1).lowercased() + dropFirst() : "on \(self)"
    }
}

/// One dot for each clip: a tick is kept, a ring is dropped, a pale one waits, and the one on the stage has a frame.
struct ClipDots: View {
    let shell: ShellModel
    let cards: [ClipCard]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        HStack(spacing: 7) {
            // What is decided stands first, so the row fills from the left like a line that he works off.
            ForEach(cards.filter { shell.stage(of: $0) != .new } + cards.filter { shell.stage(of: $0) == .new }) { card in
                let stage = shell.stage(of: card), isNow = shell.chosen == card.id
                Button { shell.choose(card.id) } label: {
                    ZStack {
                        if stage == .dropped {
                            Circle().strokeBorder(skin(.third), lineWidth: 2.5)
                        } else {
                            Circle().fill(skin(card.reason)).opacity(stage == .new && !isNow ? 0.45 : 1)
                        }
                        if stage != .new, stage != .dropped { Image(systemName: "checkmark").font(.system(size: 8, weight: .heavy)).foregroundStyle(skin(.ink)) }
                    }
                    .frame(width: 17, height: 17)
                    .overlay { if isNow { Circle().inset(by: -4.5).strokeBorder(skin(.text), lineWidth: 2.5) } }
                    .contentShape(Rectangle().inset(by: -3.5))
                }
                .buttonStyle(.plain)
                .instantTooltip(card.title)
                .accessibilityLabel("\(card.title), \(stage == .new ? "not decided" : stage.rawValue)")
            }
        }
    }
}

struct PartTitle: View {
    let words: String
    var size: CGFloat = 20
    @Environment(\.clipsSkin) private var skin

    init(_ words: String, size: CGFloat = 20) {
        self.words = words
        self.size = size
    }

    var body: some View {
        Text(verbatim: words).font(ClipsFont.part(size)).tracking(ClipsFont.tracking(size)).foregroundStyle(skin(.text)).lineLimit(1).accessibilityAddTraits(.isHeader)
    }
}

/// Cards in rows that fill the width. The heads need air above each row.
struct CardRows: View {
    let shell: ShellModel
    let cards: [ClipCard]
    let width: CGFloat
    let size: CGSize
    var setting = ClipCell.Setting.row

    var body: some View {
        let _ = RenderProbe.hit("clips.cardRows")
        let row = ShellLayout.row(in: width, card: size.width, of: cards.count)
        let shape = CGSize(width: row.width, height: (size.height * row.width / size.width).rounded())
        LazyVGrid(columns: Array(repeating: GridItem(.fixed(row.width), spacing: row.gap, alignment: .top), count: row.count), alignment: .leading, spacing: 40) {
            ForEach(cards) { ClipCell(shell: shell, card: $0, size: shape, setting: setting) }
        }
        .frame(width: width, alignment: .leading)
        .onChange(of: row.count, initial: true) { _, count in shell.rowLength = count }
    }
}

/// What goes out today, and the questions that can wait. One question stands beside the posts as in the design; more of them
/// have a row each.
struct TodayFoot: View {
    let shell: ShellModel
    let today: ClipsToday
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.todayFoot")
        let quiet = shell.quietAsks(today), goes = today.posts.filter { $0.group == .waits || $0.group == .moving }
        let isBeside = !goes.isEmpty && quiet.count == 1 && quiet[0].answers.count == 1
        let left = isBeside ? ((width - 14) * 1.35 / 2.35).rounded() : width, fits = max(1, Int((left - 110) / 128))
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 14) {
                if !goes.isEmpty {
                    HStack(spacing: 0) {
                        Text("Goes out\ntoday").font(ClipsFont.part(15)).foregroundStyle(skin(.text)).fixedSize().accessibilityLabel("Goes out today")
                        ForEach(goes.prefix(fits)) { post in
                            Button { shell.go(.posting) } label: { PostHour(shell: shell, post: post) }
                                .buttonStyle(CardPress())
                                .padding(.leading, 20)
                        }
                        Spacer(minLength: 0)
                        if goes.count > fits { Button("\(goes.count - fits) more") { shell.go(.posting) }.buttonStyle(.clipsKey(.plain, .panel)) }
                    }
                    .padding(.leading, 12)
                    .padding(.trailing, 16)
                    .frame(width: left, height: 76)
                    .background(skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                }
                if isBeside { AskCard(shell: shell, ask: quiet[0], isBeside: true) }
            }
            if !isBeside { ForEach(quiet) { AskCard(shell: shell, ask: $0) } }
        }
    }
}

private struct PostHour: View {
    let shell: ShellModel
    let post: ClipsPlanRow
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.postHour")
        let card = shell.card(post.clipId)
        HStack(spacing: 10) {
            if let card { ClipCover(card: card, size: CGSize(width: 44, height: 48), head: 8, gameHeight: 18, headWidth: 32).padding(.top, 8) }
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: post.date.map { ClipsTime.hour($0) } ?? "").font(ClipsFont.part(16)).monospacedDigit().foregroundStyle(skin(.text))
                Text(verbatim: card?.title ?? SiteSign.name(post.platform)).font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1)
            }
            .frame(width: 62, alignment: .leading)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(card?.title ?? "A clip"), \(SiteSign.name(post.platform)). \(post.title)")
    }
}

extension ClipsAsk {
    /// A post that will not go out stands on top; a question that can wait stands at the foot.
    var isUrgent: Bool { key.hasPrefix("post") || key.hasPrefix("alarm") || key.hasPrefix("paused") || key.hasPrefix("night") }
}

/// A question that can wait: what, its price, and its keys. "Not now" is always there, because a question that a person cannot
/// send away is an order.
struct AskCard: View {
    let shell: ShellModel
    let ask: ClipsAsk
    /// Beside the posts of the day there is room for its words and its key, and for nothing else.
    var isBeside = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.askCard")
        let faces = Array(ask.answers.lazy.compactMap { answer in answer.streamer.flatMap(shell.cover(of:)) }.prefix(1))
        HStack(alignment: isBeside ? .center : .top, spacing: isBeside ? 6 : 14) {
            if !isBeside { Group { if faces.isEmpty { Snip(size: 30, mood: .looks).frame(width: 42, height: 42) } else { ForEach(Array(faces.enumerated()), id: \.offset) { AskFace(cover: $1) } } }.padding(.top, 1) }
            // The question keeps its line. When the keys do not fit beside it, they stand under it.
            if isBeside {
                HStack(spacing: 10) {
                    words(2).frame(maxWidth: .infinity, alignment: .leading)
                    keys
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 14) {
                        words(1).fixedSize()
                        Spacer(minLength: 0)
                        keys
                    }
                    VStack(alignment: .leading, spacing: 11) {
                        words(3)
                        keys
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(minHeight: 44)
            }
            Button { shell.putOff(ask) } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).frame(width: 24, height: 24) }
                .buttonStyle(.genHoverPlain()).foregroundStyle(skin(.second)).instantTooltip("Not now").accessibilityLabel("Not now").padding(.top, isBeside ? 0 : 9)
        }
        .padding(.leading, 14)
        .padding(.trailing, isBeside ? 8 : 12)
        .padding(.vertical, isBeside ? 0 : 12)
        .frame(maxWidth: .infinity)
        .frame(minHeight: isBeside ? 76 : 70)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    private func words(_ lines: Int) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: ask.text).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).lineLimit(lines)
            if let costs = ask.costs { Text(verbatim: costs).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(lines) }
        }
    }

    private var keys: some View {
        HStack(spacing: 8) {
            ForEach(ask.answers, id: \.label) { answer in
                Button(answer.label) { if !SecondClick.isNow { shell.answer(ask, answer) } }.buttonStyle(.clipsKey(.plain, .panel)).fixedSize()
            }
        }
    }
}

/// Whom the question is about.
private struct AskFace: View {
    let cover: ClipCard.Cover
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.askFace")
        ZStack {
            Circle().fill(skin(.laugh))
            HeadPicture(path: cover.person, head: cover.head, width: 34, middle: 21, top: 3, foot: 42)
        }
        .frame(width: 42, height: 42)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }
}

/// The second half of a double click was meant for what stood there before: a row that is answered goes, and the next one comes
/// to its place.
enum SecondClick {
    @MainActor static var isNow: Bool { NSApp.currentEvent.map { [.leftMouseDown, .leftMouseUp].contains($0.type) && $0.clickCount > 1 } ?? false }
}

/// A question that must be settled now, over the whole width.
struct AskRow: View {
    let shell: ShellModel
    let ask: ClipsAsk
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.askRow")
        // Three keys and more would leave the sentence a column of two words, so they stand under it.
        let isTall = ask.answers.count + (ask.look == nil ? 0 : 1) > 2
        HStack(alignment: isTall ? .top : .center, spacing: 14) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 16)).foregroundStyle(skin(.warning)).padding(.top, isTall ? 2 : 0).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: ask.text).font(ClipsFont.part(15)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                if let costs = ask.costs { Text(verbatim: costs).font(ClipsFont.read(13)).foregroundStyle(skin(.second)) }
                if isTall { FlowRow(gap: 8) { keys }.padding(.top, 9) }
            }
            Spacer(minLength: 0)
            if !isTall { keys }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 14)
        .background(skin(.shout, .band), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    @ViewBuilder private var keys: some View {
        let address = ask.look.flatMap(URL.init)
        if let address { Button("Look") { ExternalOpener.open(address) }.buttonStyle(.clipsKey(.main)).fixedSize() }
        ForEach(Array(ask.answers.enumerated()), id: \.offset) { index, answer in
            Button(answer.label) { if !SecondClick.isNow { shell.answer(ask, answer) } }.buttonStyle(.clipsKey(index == 0 && address == nil ? .main : .plain)).fixedSize()
        }
    }
}
