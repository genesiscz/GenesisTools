import SwiftUI

/// The right part of the window: the whole video, or the clip of it that is chosen. Its colour is the one of the clip on screen.
struct CompilationRoom: View {
    let shell: ShellModel
    let layout: ShellLayout
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    private var model: CompilationModel { shell.compilations }

    var body: some View {
        let _ = RenderProbe.hit("clips.compilationRoom")
        let entry = model.face == .board ? model.entry : nil, card = model.card(entry?.clipId ?? shownFirst)
        let edge: CGFloat = layout.stage >= 480 ? 50 : 28, inner = CGSize(width: layout.stage - edge * 2, height: layout.size.height)
        Group {
            if let card = model.chosenCard, model.face == .board, let video = model.open { CardRoom(model: model, video: video, card: card, size: inner).id(card.kind) } else if let entry, let video = model.open { EntryRoom(model: model, video: video, entry: entry, size: inner).id(entry.id) } else if model.face == .board, let video = model.open { VideoRoom(shell: shell, model: model, video: video, size: inner) } else if let row = model.shownVideo { MadeRoom(shell: shell, model: model, row: row, size: inner) }
        }
        .frame(width: inner.width, height: inner.height, alignment: .top)
        .frame(width: layout.stage, height: layout.size.height)
        .background(card.map { skin($0.reason, .room) } ?? skin(.side))
        .clipped()
        .animation(moves.animation(ClipsMotion.fade), value: entry?.id)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(entry == nil ? model.chosenCard?.kind.title ?? "The video" : "The chosen clip")
    }

    /// The first clip gives the room its colour, so that it does not change while the video plays.
    private var shownFirst: String? { (model.face == .board ? model.open : model.looks[model.chosenVideo ?? ""])?.entries.first?.clipId }
}

/// A list on the coloured ground of the room. What goes on fades out, whatever colour is behind it.
struct RoomScroll<Content: View>: View {
    @ViewBuilder let content: Content
    @State private var goesOn = false

    var body: some View {
        let _ = RenderProbe.hit("clips.roomScroll")
        ScrollView(.vertical) {
            content.onGeometryChange(for: Bool.self) { page in page.bounds(of: .named("room")).map { page.frame(in: .named("room")).maxY > $0.height + 8 } ?? false } action: { goesOn = $0 }
        }
        .coordinateSpace(.named("room"))
        .scrollIndicators(.never)
        .mask {
            VStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .black.opacity(goesOn ? 0 : 1)], startPoint: .top, endPoint: .bottom).frame(height: 34)
            }
        }
    }
}

/// The head of the room: what stands in it, and one fact about it.
struct RoomHead: View {
    let title: String
    let fact: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.roomHead")
        HStack(alignment: .firstTextBaseline, spacing: 10) {
            Text(verbatim: title).font(ClipsFont.part(19)).monospacedDigit().foregroundStyle(skin(.text)).lineLimit(1).truncationMode(.tail).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            Text(verbatim: fact).font(ClipsFont.label(13)).foregroundStyle(skin(.second)).lineLimit(1).fixedSize()
        }
        .frame(height: 26)
        .padding(.top, 20)
    }
}

/// The picture of the room, in the shape of the video. An upright one is never higher than its part of the window.
struct RoomPicture: View {
    let model: CompilationModel
    let ratio: Double
    let size: CGSize
    /// What stands there until there is a movie.
    let still: ClipFace?
    var words: String?
    /// The chosen clip as the video will show it, over the movie that the clip has.
    var shaped: EntryInShape?
    @Environment(\.clipsSkin) private var skin

    static func size(_ ratio: Double, in room: CGSize) -> CGSize {
        let most = max(200, room.height * (ratio >= 1.2 ? 0.4 : 0.44)), height = min(most, room.width / ratio)
        return CGSize(width: (height * ratio).rounded(), height: height.rounded())
    }

    /// The movie does not fill the shape of the video.
    static func isOther(_ picture: CGSize, than ratio: Double) -> Bool { picture.height > 0 && abs(picture.width / picture.height / ratio - 1) > 0.06 }

    var body: some View {
        let _ = RenderProbe.hit("clips.roomPicture")
        let own = Self.size(ratio, in: size), shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        ZStack {
            Color.black
            // A clip with cuts has only its upright movie. Beside it stands its own soft light, and never a second sharp picture.
            let isOther = model.shot != nil && model.player.status == .ready && Self.isOther(model.player.pictureSize, than: ratio)
            ClipsPicture(filling: ratio >= 1 ? still?.wide : still?.upright, pixels: max(own.width, own.height) * 2).blur(radius: isOther ? 26 : 0, opaque: true).overlay(.black.opacity(isOther ? 0.45 : model.onStage == nil ? 0.3 : 0))
            if model.shot != nil, model.player.status == .ready { PlayerSurface(player: model.player) }
            if let shaped { shaped.frame(width: own.width, height: own.height).clipped() }
            if let words, model.shot == nil {
                Text(verbatim: words).font(ClipsFont.label(13)).foregroundStyle(skin(.ink)).multilineTextAlignment(.center).padding(.horizontal, 14).padding(.vertical, 9)
                    .background(skin(.paper), in: RoundedRectangle(cornerRadius: 16, style: .continuous)).shadow(color: .black.opacity(0.3), radius: 6, y: 3)
                    .padding(.horizontal, 16).frame(maxHeight: .infinity, alignment: .bottom).padding(.bottom, 18)
            }
        }
        .frame(width: own.width, height: own.height)
        .clipShape(shape)
        .overlay(shape.strokeBorder(.white.opacity(0.2), lineWidth: 0.5))
        .shadow(color: skin(.stageShadow), radius: 18, y: 14)
        .contentShape(shape)
        .onTapGesture { model.play() }
        .frame(maxWidth: .infinity)
        .accessibilityElement()
        .accessibilityLabel("The picture")
        .accessibilityAddTraits(.startsMediaSession)
        .accessibilityAction { model.play() }
    }
}

/// Back to the clip before, play, the next clip, the time and the sound.
struct RoomTransport: View {
    let model: CompilationModel
    let seconds: Double
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.roomTransport")
        HStack(spacing: 10) {
            key("backward.end.fill", "The clip before") { model.jump(-1) }
            Button { model.play() } label: { Image(systemName: model.player.isPlaying ? "pause.fill" : "play.fill").font(.system(size: 14, weight: .bold)).frame(width: 26) }
                .buttonStyle(.clipsKey(.main)).disabled(model.shot == nil).instantTooltip(model.shot == nil ? "Nothing is drawn yet" : "Play or pause (Space)").accessibilityLabel(model.player.isPlaying ? "Pause" : "Play")
            key("forward.end.fill", "The next clip") { model.jump(1) }
            RoomClock(model: model, seconds: seconds)
            Spacer(minLength: 0)
            StageSpeaker(player: model.player)
        }
        .foregroundStyle(skin(.text))
    }

    private func key(_ symbol: String, _ words: String, _ act: @escaping () -> Void) -> some View {
        Button(action: act) { Image(systemName: symbol).font(.system(size: 13, weight: .bold)).frame(width: 24, height: 30).contentShape(Rectangle()) }.buttonStyle(.genHoverPlain()).instantTooltip(words).accessibilityLabel(words)
    }
}

/// Only this and the bar read the clock, so a video that plays draws no page again.
private struct RoomClock: View {
    let model: CompilationModel
    let seconds: Double
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.roomClock")
        (Text(verbatim: ClipsTime.clock(model.videoSecond)).foregroundColor(skin(.text)) + Text(verbatim: " / \(ClipsTime.clock(seconds))").foregroundColor(skin(.second)))
            .font(ClipsFont.name(14)).monospacedDigit().lineLimit(1).fixedSize()
    }
}

/// The video as a line: one part for each clip in its colour, as long as it plays, and where the picture is. A press goes there.
struct VideoBar: View {
    struct Part: Equatable, Identifiable { let id: String; let from: Double; let seconds: Double; let tint: ClipsSkin.Tint }
    let model: CompilationModel
    let parts: [Part]
    let seconds: Double
    @Environment(\.clipsSkin) private var skin

    static func parts(_ video: ClipsCompilation, _ reason: (String) -> ClipsReason?) -> [Part] {
        var parts = video.entries.map { Part(id: $0.id, from: $0.startsSec, seconds: $0.playsSec, tint: .reason(reason($0.clipId) ?? .other)) }
        if let intro = video.intro { parts.insert(Part(id: "intro", from: 0, seconds: intro.seconds, tint: .streamer(2)), at: 0) }
        if let end = video.end { parts.append(Part(id: "end", from: video.durationSec - end.seconds, seconds: end.seconds, tint: .reason(.viewers))) }
        return parts
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.videoBar")
        GeometryReader { place in
            let gap: CGFloat = parts.count > 40 ? 1 : 3, scale = (place.size.width - gap * CGFloat(max(0, parts.count - 1))) / max(0.1, seconds), now = model.videoSecond
            ZStack(alignment: .topLeading) {
                ForEach(Array(parts.enumerated()), id: \.element.id) { index, part in
                    Capsule().fill(color(part.tint)).opacity(part.from <= now + 0.05 ? 1 : 0.42)
                        .frame(width: max(2, part.seconds * scale), height: 9).offset(x: part.from * scale + gap * CGFloat(index), y: 4)
                }
                Capsule().fill(skin(.text)).frame(width: 3, height: 23).offset(x: x(now, scale, gap) - 1.5, y: -3)
            }
            .frame(width: place.size.width, height: 17, alignment: .topLeading)
            .contentShape(Rectangle().inset(by: -5))
            .gesture(DragGesture(minimumDistance: 0).onChanged { drag in
                StepPace.step("clips.video.scrub")
                model.seek(Self.second(at: drag.location.x, parts: parts, scale: scale, gap: gap, seconds: seconds))
            }.onEnded { _ in StepPace.end("clips.video.scrub") })
        }
        .frame(height: 17)
        .accessibilityElement()
        .accessibilityLabel("Where the video is")
        .accessibilityValue("\(ClipsTime.clock(model.videoSecond)) of \(ClipsTime.clock(seconds))")
        .accessibilityAdjustableAction { model.jump($0 == .increment ? 1 : -1) }
    }

    /// The second under a point of the bar. A point in the gap before a part is the start of that part, so a pointer that
    /// moves right never goes back in time.
    static func second(at x: CGFloat, parts: [Part], scale: CGFloat, gap: CGFloat, seconds: Double) -> Double {
        let index = parts.indices.last { parts[$0].from * scale + gap * CGFloat($0) <= x } ?? 0
        let next = parts.indices.contains(index + 1) ? parts[index + 1].from : seconds
        return min(seconds, next, max(0, (x - gap * CGFloat(index)) / scale))
    }

    private func x(_ second: Double, _ scale: CGFloat, _ gap: CGFloat) -> CGFloat { min(seconds, second) * scale + gap * CGFloat(parts.lastIndex { $0.from <= second + 0.001 } ?? 0) }

    private func color(_ tint: ClipsSkin.Tint) -> Color {
        switch tint {
        case .reason(let reason): skin(reason)
        case .streamer(let mark): skin(streamer: mark)
        }
    }
}

/// The chapters for the text of the post. The one that plays has the colour of its clip.
struct ChapterList: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let title: String
    /// Of one row. In a small window all chapters of a usual video still have their place.
    var height: CGFloat = 31
    @Environment(\.clipsSkin) private var skin
    @State private var isCopied = false

    var body: some View {
        let _ = RenderProbe.hit("clips.chapterList")
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(verbatim: title).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if !video.chapters.text.isEmpty {
                    Button {
                        Clipboard.copy(video.chapters.text)
                        isCopied = true
                    } label: { KeyLabel(title: isCopied ? "Copied" : "Copy", symbol: isCopied ? "checkmark" : "doc.on.doc.fill") }
                        .buttonStyle(.clipsKey(.room)).instantTooltip("Copy them for the text of the post")
                }
            }
            .frame(height: 32)
            if video.chapters.chapters.isEmpty {
                Text(verbatim: video.chapters.why ?? "This video has no chapters yet.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            } else {
                RoomScroll {
                    LazyVStack(spacing: 0) { ForEach(video.chapters.chapters, id: \.atSec) { ChapterRow(model: model, chapter: $0, next: next($0), reason: reason($0), height: height) } }
                }
                .padding(.horizontal, -12)
            }
        }
        .task(id: isCopied) {
            guard isCopied else { return }
            try? await Task.sleep(for: .seconds(2))
            isCopied = false
        }
    }

    private func next(_ chapter: ClipsCompilation.Entry.Chapter) -> Double { video.chapters.chapters.first { $0.atSec > chapter.atSec }?.atSec ?? .infinity }
    /// The first chapter begins at 0:00, also when an intro stands before its clip.
    private func reason(_ chapter: ClipsCompilation.Entry.Chapter) -> ClipsReason? { model.card((video.entries.last { $0.startsSec <= chapter.atSec + 0.05 } ?? video.entries.first)?.clipId)?.reason }
}

private struct ChapterRow: View {
    let model: CompilationModel
    let chapter: ClipsCompilation.Entry.Chapter
    let next: Double
    let reason: ClipsReason?
    let height: CGFloat

    var body: some View {
        ClockReader(key: [chapter.atSec, next], { isOn }) { isOn in
            let _ = RenderProbe.hit("clips.chapterRow")
            ChapterFace(chapter: chapter, reason: reason, height: height, isOn: isOn) { model.seek(chapter.atSec) }.equatable()
        }
    }

    private var isOn: Bool {
        let now = model.videoSecond
        return now >= chapter.atSec - 0.05 && now < next - 0.05
    }
}

/// The clock ticks ten times a second, and this row is drawn again only when it begins or ends.
private struct ChapterFace: View, Equatable {
    let chapter: ClipsCompilation.Entry.Chapter
    let reason: ClipsReason?
    let height: CGFloat
    let isOn: Bool
    let go: () -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    static func == (a: ChapterFace, b: ChapterFace) -> Bool { a.chapter == b.chapter && a.reason == b.reason && a.isOn == b.isOn && a.height == b.height }

    var body: some View {
        let _ = RenderProbe.hit("clips.chapterFace")
        Button(action: go) {
            HStack(spacing: 0) {
                Text(verbatim: ClipsTime.clock(chapter.atSec)).monospacedDigit().foregroundStyle(isOn ? skin(.inkSecond) : skin(.second)).frame(width: 52, alignment: .leading)
                Text(verbatim: chapter.title).foregroundStyle(isOn ? skin(.ink) : skin(.text)).lineLimit(1)
                Spacer(minLength: 0)
            }
            .font(.system(size: 13.5, weight: .semibold, design: .rounded))
            .padding(.horizontal, 12).frame(height: height)
            .background(isOn ? skin(reason) : skin(.text).opacity(isPointed ? 0.07 : 0), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .accessibilityLabel("\(chapter.title), at \(ClipsTime.clock(chapter.atSec))")
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// The whole video: its picture, its line, its chapters, what is still to draw, and the two ways on.
struct VideoRoom: View {
    let shell: ShellModel
    let model: CompilationModel
    let video: ClipsCompilation
    let size: CGSize

    var body: some View {
        let _ = RenderProbe.hit("clips.videoRoom")
        let first = video.entries.first, isWide = size.width >= 360, ratio = model.format(video.compilation.format)?.ratio ?? 16 / 9
        // A square or upright picture leaves room for the chapters: with its usual height only one of them was seen.
        let forPicture = CGSize(width: size.width, height: size.height * (ratio >= 1.2 ? 1 : 0.72))
        VStack(alignment: .leading, spacing: 0) {
            RoomHead(title: ClipsTime.clock(video.durationSec), fact: Self.fact(of: video, hasMovie: model.movie(of: video) != nil, isOld: model.card(video.clipId)?.previewIsNow == false, isWide: isWide))
            RoomPicture(model: model, ratio: ratio, size: forPicture, still: first.map(model.face), words: video.entries.isEmpty ? "Put a clip on the board." : model.isWorking ? "It plays here as soon as it is drawn." : video.made?.kind == .finished ? "Its movie is not on this Mac any more." : "Draw it once, and it plays here.").padding(.top, 10)
            VideoBar(model: model, parts: VideoBar.parts(video) { model.card($0)?.reason }, seconds: video.durationSec).padding(.top, 20)
            RoomTransport(model: model, seconds: video.durationSec).padding(.top, 14)
            ChapterList(model: model, video: video, title: "Chapters for YouTube", height: size.height > 800 ? 31 : 27).padding(.top, size.height > 800 ? 26 : 12)
            Spacer(minLength: 10)
            VideoWork(model: model, video: video, isTight: size.height <= 800)
            Button("Title, text and thumbnail", action: model.openPost).buttonStyle(.clipsKey(.room, .small, fills: true))
                .disabled(video.entries.isEmpty || !model.can(ClipsAPI.CompilationPost.name)).padding(.top, size.height > 800 ? 40 : 14)
                .instantTooltip("The picture, the title and the text for YouTube")
            keys(isWide).padding(.top, 11)
        }
        .padding(.bottom, 28)
    }

    /// What stands behind the player, beside its length.
    static func fact(of video: ClipsCompilation, hasMovie: Bool, isOld: Bool = false, isWide: Bool) -> String {
        if video.made?.kind == .finished, video.state != .working { return "Finished" }
        if !hasMovie { return "Not drawn yet" }
        // While the finished file is made, the draft is still the one of this board.
        let isNow = video.state == .ready && !isOld || video.state == .working && video.entries.allSatisfy { $0.part.draft == .have }
        if isNow { return isWide ? "Draft, the finished one is sharper" : "Draft" }
        // The draft is the one of this board. Only the picture of it with its notes and joins is missing, and the window makes that by itself.
        if video.state == .ready { return isWide ? "The preview is made new now" : "Made new now" }
        return isWide ? "The draft is older than the board" : "Older draft"
    }

    private func keys(_ isWide: Bool) -> some View {
        HStack(spacing: 11) {
            Button(isWide ? "Edit the video" : "Edit it", action: model.editWhole).buttonStyle(.clipsKey(.room, .large, fills: true))
                .disabled(video.clipId == nil).instantTooltip(video.clipId == nil ? "Draw it first, then every note and every join can be changed" : "Its notes, joins and sound, in the recording editor (E)")
            if model.isFinished, let clip = video.clipId {
                Button("Post it") { model.postClip(clip) }.buttonStyle(.clipsKey(.main, .large, fills: true))
            } else {
                Button("Finish it") { model.order(.finished) }.buttonStyle(.clipsKey(model.question == nil ? .main : .room, .large, fills: true)).disabled(video.entries.isEmpty || model.isWorking || !model.can(ClipsAPI.CompilationExport.name))
                    .instantTooltip("Makes the file that goes out. \(video.toRender.full.say)")
            }
        }
    }
}
