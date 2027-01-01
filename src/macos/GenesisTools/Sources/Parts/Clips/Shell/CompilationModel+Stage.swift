import AppKit
import GenesisKitEditing

/// What plays at the right: the video as it was drawn last, or one clip of it while a person sets its ends.
extension CompilationModel {
    /// A movie and the second of it at which it starts to count.
    struct Shot: Equatable {
        let path: String
        /// The second of the movie that is second 0 of what is shown.
        let from: Double
        let seconds: Double
        /// It is the video itself, with its notes and joins.
        let isWhole: Bool
        /// It is the chosen clip in the shape of the video.
        var isShaped = false
    }

    var shownVideo: ClipsCompilations.Row? { list.value?.compilations.first { $0.id == chosenVideo } }
    /// The video that somebody works on: the newest one that is not drawn as it is planned.
    var inWork: ClipsCompilations.Row? { list.value?.compilations.first { !isFinished($0) } }

    /// The movie of the last build. It can be older than the plan, and then the page says so.
    func movie(of video: ClipsCompilation?) -> String? { card(video?.clipId)?.plays }

    var shot: Shot? {
        if face == .list {
            guard let row = shownVideo, let path = card(row.clipId)?.plays else { return nil }
            return Shot(path: path, from: 0, seconds: row.durationSec, isWhole: true)
        }
        // A card is a picture until it is drawn into the movie, and its page shows the picture.
        guard let open, chosenCard == nil else { return nil }
        guard let entry else { return movie(of: open).map { Shot(path: $0, from: 0, seconds: open.durationSec, isWhole: true) } }
        // In the shape of the video once it is drawn; its seconds are those of the clip as it plays.
        if entry.face != "own", let path = shapes[entry.id] { return Shot(path: path, from: 0, seconds: entry.clip.durationSec, isWhole: false, isShaped: true) }
        guard let card = card(entry.clipId) else { return nil }
        // Without a cut inside the clip its wide movie has the same seconds, and a wide video shows that one.
        let isWhole = card.playsSec.map { abs($0 - card.durationSec) < 0.2 } ?? true, wide = (format(open.compilation.format)?.ratio ?? 1) > 1
        guard let path = wide && isWhole ? card.movie ?? card.plays : card.plays else { return nil }
        return Shot(path: path, from: 0, seconds: entry.clip.durationSec, isWhole: false)
    }

    /// The second of the video that is on screen, for the bar and the chapters.
    var videoSecond: Double {
        // Without a movie there is no second, whatever the player had before.
        guard let shot else { return 0 }
        guard let entry, !shot.isWhole else { return player.second }
        return entry.startsSec + max(0, min(entry.playsSec, player.second - entry.played.fromSec))
    }

    /// The player gets another movie when another thing is chosen, and never while it plays the same one.
    func followStage() {
        guard isInFront() else { return }
        askShape()
        guard let shot else {
            if onStage != nil || player.status != .empty { player.clear() }
            onStage = nil
            return
        }
        let start = entry?.played.fromSec ?? 0, own = "\(shot.path) \(chosen ?? "")"
        if !shot.isWhole { strip.load(shot.path, seconds: shot.seconds) }
        let whole = shot.isWhole ? face == .list ? card(shownVideo?.clipId) : card(open?.clipId) : nil, isOld = whole?.previewIsNow == false
        // While a part is still to be drawn, the movie would show the parts of before.
        if let whole, isOld, face == .list ? shownVideo?.state == .ready : open?.state == .ready && !isWorking { drawWhole(whole) }
        // The newer movie of the same video comes in by itself, but never while somebody watches the one before.
        let isRenewed = onStage == own && stageIsOld && !isOld && !player.isPlaying
        guard onStage != own || isRenewed else { return stageIsOld = stageIsOld || isOld }
        // The same clip in another picture stays at its second.
        let stays = isRenewed || chosen != nil && onStage?.hasSuffix(" \(chosen ?? "")") == true && player.status == .ready
        (onStage, stageIsOld) = (own, isOld)
        player.load(URL(fileURLWithPath: shot.path), page: nil, start: wished ?? (stays ? player.second : shot.isWhole ? 0 : start))
    }

    /// The clip that is chosen is drawn in the shape of the video, so that what plays is what the video shows. The service
    /// draws each one once.
    func askShape() {
        guard can(ClipsAPI.CompilationMovie.name), let video = openId, let entry, entry.face != "own", entry.clip.gone == nil else { return }
        let asked = "\(video) \(entry.id) \(reading)"
        guard askedShape != asked else { return }
        askedShape = asked
        Task { [weak self] in
            let span = HubPerf.begin("clips.videos.shapeMovie", entry.id, awaits: true)
            defer { span.end() }
            guard let answer = try? await self?.backend.call(ClipsAPI.CompilationMovie.self, .init(id: video, entry: entry.id)), let self, self.openId == video, self.shapes[entry.id] != answer.path else { return }
            self.shapes[entry.id] = answer.path
            if self.chosen == entry.id { self.followStage() }
        }
    }

    /// Space. A chosen clip plays from its start to its end, as it does in the video.
    func play() {
        HubMainBusy.measure("clips.videos.play")
        if let entry, let shot, !shot.isWhole, !player.isPlaying, player.second < entry.played.fromSec - 0.1 || player.second >= entry.played.toSec - 0.1 { player.seek(entry.played.fromSec) }
        player.toggle()
    }

    /// A second of the whole video: on its movie, or on the clip that has it.
    func seek(_ second: Double) {
        guard let open else { return player.seek(second) }
        if shot?.isWhole == true { return player.seek(second) }
        guard let entry = open.entries.last(where: { $0.startsSec <= second + 0.01 }) ?? open.entries.first else { return }
        choose(entry.id, byHand: false)
        player.seek(entry.played.fromSec + max(0, second - entry.startsSec))
    }

    /// A second of the chosen clip, while a hand sets where it starts or ends.
    func show(second: Double) {
        guard shot?.isWhole == false else { return }
        player.pause()
        player.seek(second)
    }

    func title(ofJoin look: String) -> String { joinStyles.first { $0.id == look }?.title ?? look.replacingOccurrences(of: "-", with: " ").capitalized }

    /// The clip in its editor, as it stands in this video: its shape, its layout there, its captions there.
    func edit(_ id: String) {
        guard let open, let entry = open.entries.first(where: { $0.id == id }) else { return }
        HubMainBusy.measure("clips.videos.editClip")
        choose(id, byHand: false)
        guard entry.clip.gone == nil else { return tell(.init(text: "The movie of \u{201C}\(entry.clip.title)\u{201D} is gone, so it cannot be opened.", isError: true)) }
        guard let format = format(open.compilation.format) else { return showClip(entry.clipId) }
        showInVideo(entry.clipId, ClipShape(id, in: open, format))
    }

    /// The shape of a video that is not open here yet, for a clip that a launch names.
    func shape(of entry: String, in video: String) async -> ClipShape? {
        let span = HubPerf.begin("clips.videos.shape", video, awaits: true)
        defer { span.end() }
        guard let formats = try? await backend.call(ClipsAPI.CompilationList.self, .init()).formats, let found = try? await backend.call(ClipsAPI.CompilationGet.self, .init(id: video)),
              let format = formats.first(where: { $0.id == found.compilation.format }) else { return nil }
        return ClipShape(entry, in: found, format)
    }

    /// The start of the clip before or after the second on screen.
    func jump(_ by: Int) {
        let starts = face == .list ? looks[chosenVideo ?? ""]?.entries.map(\.startsSec) ?? [] : open?.entries.map(\.startsSec) ?? []
        let now = videoSecond
        if by > 0 { if let next = starts.first(where: { $0 > now + 0.2 }) { seek(next) } } else { seek(starts.last { $0 < now - 1.5 } ?? 0) }
    }

    /// From clip to clip with the keys.
    func step(_ by: Int) {
        if face == .list {
            let rows = (list.value?.compilations ?? []).map(\.id), now = rows.firstIndex { $0 == chosenVideo } ?? 0
            if rows.indices.contains(now + by) { choose(video: rows[now + by]) }
            return
        }
        let clips = open?.entries.map(\.id) ?? [], ids = [VideoCard.Kind.intro.entry].filter { open?.has($0) == true } + clips + [VideoCard.Kind.end.entry].filter { open?.has($0) == true }
        guard let now = ids.firstIndex(where: { $0 == chosen }) else { return choose(by > 0 ? clips.first : clips.last) }
        choose(ids[min(ids.count - 1, max(0, now + by))])
    }

    /// ↑ and ↓: the nearest clip of the other row. `moves` takes the chosen clip along.
    func stepRow(down: Bool, moves: Bool = false) {
        guard face == .board, let ids = open?.entries.map(\.id), let now = ids.firstIndex(where: { $0 == chosen }) else { return step(down ? 1 : -1) }
        guard let next = beside(now, down) else { return }
        if moves { move(ids[now], to: next) } else { choose(ids[next]) }
    }

    /// I and O: the chosen clip starts or ends at the second on screen.
    func setEnd(_ isStart: Bool) {
        guard let entry, shot?.isWhole == false else { return }
        trim(entry.id, from: isStart ? player.second : entry.played.fromSec, to: isStart ? entry.played.toSec : player.second)
    }

    /// The part of a page that a picture names: "new", "open:best-of-the-week", "open:best-of-the-week:e-boss",
    /// "carry:best-of-the-week:e-cat:0.6:0.4" (held at that share of the board), "best:6", "post:best-of-the-week".
    /// "@66" at the end is the second on screen.
    func show(face name: String) {
        let ends = name.split(separator: "@").map(String.init), parts = (ends.first ?? "").split(separator: ":").map(String.init)
        wished = ends.count > 1 ? Double(ends[1]) : nil
        switch parts.first {
        case "new": startNew()
        case "post" where parts.count > 1:
            open(parts[1])
            openPost()
        case "open" where parts.count > 1: open(parts[1], entry: parts.count > 2 ? parts[2] : nil)
        case "carry" where parts.count > 4:
            open(parts[1])
            held = Held(entry: parts[2], x: Double(parts[3]) ?? 0.5, y: Double(parts[4]) ?? 0.5)
        case "best" where parts.count > 1:
            startNew()
            takeBest(Int(parts[1]) ?? 6, of: offered { $0.stage })
        default: break
        }
    }
}

/// The pictures of one clip, side by side.
@MainActor
final class FilmstripOfClip {
    let film = Filmstrip(span: "clips.videos.strip")
    private var path: String?

    func load(_ path: String, seconds: Double) {
        guard path != self.path else { return }
        self.path = path
        film.load(video: URL(fileURLWithPath: path), durationUs: Int64(sec: seconds), count: 12)
    }

    func forget() { path = nil }
}
