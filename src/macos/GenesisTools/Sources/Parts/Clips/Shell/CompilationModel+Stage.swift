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
    }

    var shownVideo: ClipsCompilations.Row? { list.value?.compilations.first { $0.id == chosenVideo } }
    /// The video that somebody works on: the newest one that is not drawn as it is planned.
    var inWork: ClipsCompilations.Row? { list.value?.compilations.first { $0.state != .ready } }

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
        guard let shot else {
            if onStage != nil || player.status != .empty { player.clear() }
            onStage = nil
            return
        }
        let start = entry?.played.fromSec ?? 0, own = "\(shot.path) \(chosen ?? "")"
        if !shot.isWhole { strip.load(shot.path, seconds: shot.seconds) }
        guard onStage != own else { return }
        onStage = own
        player.load(URL(fileURLWithPath: shot.path), page: nil, start: wished ?? (shot.isWhole ? 0 : start))
    }

    /// Space. A chosen clip plays from its start to its end, as it does in the video.
    func play() {
        if let entry, let shot, !shot.isWhole, !player.isPlaying, player.second < entry.played.fromSec - 0.1 || player.second >= entry.played.toSec - 0.1 { player.seek(entry.played.fromSec) }
        player.toggle()
    }

    /// A second of the whole video: on its movie, or on the clip that has it.
    func seek(_ second: Double) {
        guard let open else { return player.seek(second) }
        if shot?.isWhole == true { return player.seek(second) }
        guard let entry = open.entries.last(where: { $0.startsSec <= second + 0.01 }) ?? open.entries.first else { return }
        choose(entry.id)
        player.seek(entry.played.fromSec + max(0, second - entry.startsSec))
    }

    /// A second of the chosen clip, while a hand sets where it starts or ends.
    func show(second: Double) {
        guard shot?.isWhole == false else { return }
        player.pause()
        player.seek(second)
    }

    func title(ofJoin look: String) -> String { joinStyles.first { $0.id == look }?.title ?? look.replacingOccurrences(of: "-", with: " ").capitalized }

    /// The clip in its editor. Until the editor of a clip can open another shape of it, this is the clip in its own shape.
    func edit(_ id: String) {
        guard let entry = open?.entries.first(where: { $0.id == id }) else { return }
        choose(id)
        guard entry.clip.gone == nil else { return tell(.init(text: "The movie of \u{201C}\(entry.clip.title)\u{201D} is gone, so it cannot be opened.", isError: true)) }
        showClip(entry.clipId)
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
    /// "carry:best-of-the-week:e-cat:0.6:0.4" (held at that share of the board), "best:6".
    /// "@66" at the end is the second on screen.
    func show(face name: String) {
        let ends = name.split(separator: "@").map(String.init), parts = (ends.first ?? "").split(separator: ":").map(String.init)
        wished = ends.count > 1 ? Double(ends[1]) : nil
        switch parts.first {
        case "new": startNew()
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
