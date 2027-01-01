import Foundation
import Observation

/// The place "Browse": the channels of Twitch and Kick, what they hold, what is chosen of it and what was taken.
@MainActor
@Observable
final class BrowseModel {
    enum Face: Equatable { case start, found, channel, addresses }
    enum Side: String, CaseIterable { case clips = "Clips of viewers", streams = "Streams" }
    enum Length: String, CaseIterable {
        case any = "Any length", short = "Under 30 s", middle = "30 to 60 s", long = "Over 1 min"

        func holds(_ seconds: Double) -> Bool {
            switch self {
            case .any: true
            case .short: seconds < 30
            case .middle: seconds >= 30 && seconds <= 60
            case .long: seconds > 60
            }
        }
    }

    let backend: ClipsBackend
    @ObservationIgnored var tell: (ClipsWindowModel.Notice) -> Void = { _ in }
    @ObservationIgnored var showClip: (String) -> Void = { _ in }
    @ObservationIgnored var showRecording: (String) -> Void = { _ in }
    @ObservationIgnored var showVideo: (String) -> Void = { _ in }
    /// The sound of the whole window. Without a window there is none: a preview played aloud although "Clips play with sound" was off.
    @ObservationIgnored var isMuted: () -> Bool = { true }

    var field = ""
    private(set) var face = Face.start
    var known: [BrowseKnownStreamer] = []
    private(set) var found: BrowseFound?
    private(set) var head: BrowseHead?
    private(set) var open: BrowseChannelRef?
    var side = Side.clips { didSet { if side != oldValue { HubMainBusy.measure("clips.browse.side"); choice.reset(); Task { await readSide() } } } }
    var range = "week" { didSet { if range != oldValue { HubMainBusy.measure("clips.browse.range"); Task { await readClips() } } } }
    var sort = "views" { didSet { if sort != oldValue { HubMainBusy.measure("clips.browse.sort"); Task { await readClips() } } } }
    var length = Length.any
    var search = ""
    private(set) var clips: ClipsLoad<[BrowseClip]> = .idle
    private(set) var streams: ClipsLoad<[BrowseStream]> = .idle
    private(set) var next: String?
    /// Only so many of a longer list are shown, and the page says so.
    private(set) var partial: Int?
    private(set) var isReadingMore = false
    private(set) var isFinding = false
    var choice = BrowseChoice()
    /// The tile that is looked at large, with Space.
    var looks: String?
    /// How many tiles stand in a row, for the arrows. The page says it.
    @ObservationIgnored var columns = 4
    /// The arrows moved, and the page follows.
    private(set) var walked = 0
    /// The movies of Twitch clips that were asked for, by clip.
    private(set) var movies: [String: URL] = [:]
    private(set) var takes: [BrowseTake] = []
    /// The takes that this window started, and the jobs of the moments of streams.
    private(set) var mine: Set<String> = []
    private(set) var jobs: [String: ClipsJob] = [:]
    private(set) var isTaking = false
    /// Counts the questions, so that a late answer never takes the place of a newer one.
    @ObservationIgnored private var turn = 0

    init(backend: ClipsBackend) { self.backend = backend }

    var isHere: Bool { backend.methods.contains(ClipsAPI.BrowseFind.name) }
    var isSettled: Bool {
        !isFinding && clips.isSettled && streams.isSettled && BrowsePictures.shared.pending == 0
    }

    // MARK: Reading

    func read() async {
        guard isHere else { return }
        if let answer = try? await backend.call(ClipsAPI.BrowseKnown.self, .init()), answer.streamers != known { known = answer.streamers }
        await readTakes()
    }

    func readTakes() async {
        if let answer = try? await backend.call(ClipsAPI.BrowseTakes.self, .init()), answer.takes != takes { takes = answer.takes }
    }

    func hear(_ job: ClipsJob) {
        guard job.kind == "browse.take" || jobs[job.id] != nil else { return }
        jobs[job.id] = job
        Task { await readTakes() }
    }

    func submit() async {
        let input = field.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty else { return home() }
        HubMainBusy.measure("clips.browse.submit")
        turn += 1
        let mineTurn = turn
        isFinding = true
        defer { if mineTurn == turn { isFinding = false } }
        do {
            let answer = try await backend.call(ClipsAPI.BrowseFind.self, .init(input: input))
            guard mineTurn == turn else { return }
            found = answer
            choice.reset()
            looks = nil
            isFinding = false
            if let ref = answer.open { return await show(ref) }
            face = answer.typed == "addresses" ? .addresses : .found
            if face == .addresses { choice.selectAll(answer.addresses.filter { $0.locked == nil && $0.clipId == nil }.map(\.url)) }
        } catch {
            fail(error)
        }
    }

    func home() {
        HubMainBusy.measure("clips.browse.home")
        turn += 1
        isFinding = false
        face = .start
        found = nil
        head = nil
        open = nil
        looks = nil
        choice.reset()
    }

    func show(_ ref: BrowseChannelRef) async {
        HubMainBusy.measure("clips.browse.channel")
        open = ref
        head = found?.found.first { $0.ref == ref }
        face = .channel
        side = .clips
        search = ""
        choice.reset()
        clips = .idle
        streams = .idle
        await readClips()
    }

    private func readSide() async {
        if side == .streams, streams.value == nil { await readStreams() }
    }

    func readClips() async {
        guard let ref = open else { return }
        turn += 1
        let mineTurn = turn
        isFinding = false
        clips = .loading
        next = nil
        choice.reset()
        do {
            let answer = try await backend.call(ClipsAPI.BrowseClips.self, .init(site: ref.site, channel: ref.channel, range: range, sort: sort, cursor: nil))
            guard mineTurn == turn else { return }
            head = answer.head ?? head
            next = answer.next
            partial = answer.partial
            clips = .loaded(answer.clips)
        } catch {
            guard mineTurn == turn else { return }
            clips = .failed(Self.failure(error))
        }
    }

    func readMore() async {
        guard let ref = open, let cursor = next, !isReadingMore, let shown = clips.value else { return }
        let mineTurn = turn
        isReadingMore = true
        defer { isReadingMore = false }
        do {
            let answer = try await backend.call(ClipsAPI.BrowseClips.self, .init(site: ref.site, channel: ref.channel, range: range, sort: sort, cursor: cursor))
            guard mineTurn == turn else { return }
            let have = Set(shown.map(\.id))
            next = answer.next
            clips = .loaded(shown + answer.clips.filter { !have.contains($0.id) })
        } catch {
            fail(error)
        }
    }

    func readStreams() async {
        guard let ref = open else { return }
        let mineTurn = turn
        streams = .loading
        do {
            let answer = try await backend.call(ClipsAPI.BrowseStreams.self, ref)
            guard mineTurn == turn else { return }
            head = answer.head ?? head
            streams = .loaded(answer.streams)
        } catch {
            guard mineTurn == turn else { return }
            streams = .failed(Self.failure(error))
        }
    }

    // MARK: What is shown and chosen

    var shownClips: [BrowseClip] {
        (clips.value ?? []).filter { length.holds($0.durationSec) && (search.isEmpty || $0.title.localizedCaseInsensitiveContains(search)) }
    }

    var shownStreams: [BrowseStream] {
        (streams.value ?? []).filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) }
    }

    /// The names of what a person can choose, in the order of the page.
    var order: [String] {
        switch face {
        case .channel: side == .clips ? shownClips.map(\.id) : shownStreams.filter { $0.locked == nil }.map(\.id)
        case .addresses: (found?.addresses ?? []).filter { $0.locked == nil }.map(\.url)
        case .start, .found: []
        }
    }

    var chosenClips: [BrowseClip] { shownClips.filter { choice.chosen.contains($0.id) } }
    var chosenStreams: [BrowseStream] { shownStreams.filter { choice.chosen.contains($0.id) } }
    var chosenAddresses: [BrowseAddress] { (found?.addresses ?? []).filter { choice.chosen.contains($0.url) } }

    /// The clip on this Mac that was made of a tile: what the site list said, else what a take made since.
    func clipHere(_ clip: BrowseClip) -> String? {
        clip.clipId ?? takes.lazy.flatMap(\.items).first { $0.url == clip.url && $0.clipId != nil }?.clipId
    }

    func click(_ id: String, shift: Bool, command: Bool) {
        HubMainBusy.measure("clips.browse.click")
        choice.click(id, in: order, shift: shift, command: command)
        checkLocked(id)
    }

    /// Twitch says only for one stream at a time whether it is for subscribers, so it is asked when the stream is chosen.
    private func checkLocked(_ id: String) {
        guard side == .streams, face == .channel, choice.chosen.contains(id), let stream = streams.value?.first(where: { $0.id == id }), stream.site == .twitch else { return }
        Task {
            guard let answer = try? await backend.call(ClipsAPI.BrowseLocked.self, .init(site: stream.site, id: stream.id)), let why = answer.locked, var all = streams.value, let index = all.firstIndex(where: { $0.id == id }) else { return }
            all[index].locked = why
            streams = .loaded(all)
            choice.drop(id)
            tell(.init(text: why, isError: true))
        }
    }

    /// False when the key has nothing to do here.
    func takes(keyCode: UInt16, characters: String?, command: Bool, shift: Bool) -> Bool {
        if command {
            guard characters?.lowercased() == "a", !order.isEmpty else { return false }
            choice.selectAll(order)
            return true
        }
        switch keyCode {
        case 123, 124, 125, 126:
            guard !order.isEmpty else { return false }
            let across = keyCode == 123 ? -1 : keyCode == 124 ? 1 : 0, down = keyCode == 126 ? -1 : keyCode == 125 ? 1 : 0
            // A list is one tile wide, so ← and → walk it too.
            let wide = face == .channel && side == .clips
            choice.move(across: across, down: down, columns: wide ? columns : 1, in: order, shift: shift)
            if let focus = choice.focus {
                if looks != nil { looks = focus }
                checkLocked(focus)
            }
            walked += 1
        case 49:
            guard face == .channel, side == .clips, let focus = choice.focus else { return false }
            looks = looks == nil ? focus : nil
        case 36, 76:
            guard face == .channel, side == .clips, let focus = choice.focus, let clip = shownClips.first(where: { $0.id == focus }) else { return false }
            if let here = clipHere(clip) { showClip(here) } else { looks = focus }
        case 53:
            if looks != nil { looks = nil } else if !choice.chosen.isEmpty { choice.clear() } else if face != .start { home() } else { return false }
        default: return false
        }
        return true
    }

    // MARK: Movies

    /// The address of the movie of a clip. Kick lists it; Twitch signs one when it is asked for.
    func movie(of clip: BrowseClip) async -> URL? {
        if let play = clip.play { return URL(string: play) }
        if let known = movies[clip.id] { return known }
        guard let answer = try? await backend.call(ClipsAPI.BrowsePlay.self, .init(site: clip.site, id: clip.id)), let url = URL(string: answer.url) else { return nil }
        movies[clip.id] = url
        return url
    }

    // MARK: Taking

    func takeClips(want: String) async {
        let wanted: [BrowseWanted] = face == .addresses
            ? chosenAddresses.filter { !$0.isStream }.map { BrowseWanted(url: $0.url, title: $0.title) }
            : chosenClips.map { BrowseWanted(url: $0.url, title: $0.title) }
        await take(want: want, wanted)
    }

    func findMoments() async {
        let wanted: [BrowseWanted] = face == .addresses
            ? chosenAddresses.filter(\.isStream).map { BrowseWanted(url: $0.url, title: $0.title) }
            : chosenStreams.map { BrowseWanted(url: $0.url, title: $0.title) }
        await take(want: "moments", wanted)
    }

    func takePart(of stream: BrowseStream, from: Double, to: Double) async {
        await take(want: "part", [BrowseWanted(url: stream.url, title: stream.title, fromSec: from, toSec: to)])
    }

    private func take(want: String, _ wanted: [BrowseWanted]) async {
        guard !wanted.isEmpty, !isTaking else { return }
        HubMainBusy.measure("clips.browse.take")
        isTaking = true
        defer { isTaking = false }
        do {
            let answer = try await backend.call(ClipsAPI.BrowseTakeIt.self, .init(want: want, items: wanted))
            if let id = answer.takeId { mine.insert(id) }
            for job in answer.jobs { jobs[job.id] = job }
            choice.clear()
            await readTakes()
        } catch {
            fail(error)
        }
    }

    func retry(_ take: BrowseTake, _ item: BrowseTake.Item) async {
        do {
            let answer = try await backend.call(ClipsAPI.BrowseRetry.self, .init(takeId: take.id, key: item.key))
            jobs[answer.job.id] = answer.job
            mine.insert(take.id)
            await readTakes()
        } catch {
            fail(error)
        }
    }

    func watch() async {
        guard let ref = open else { return }
        do {
            let answer = try await backend.call(ClipsAPI.BrowseWatch.self, ref)
            tell(.init(text: "\(head?.name ?? answer.slug) is watched now. His new streams show up by themselves."))
            await read()
        } catch {
            fail(error)
        }
    }

    /// The takes that stand at the foot of the page: the ones of this window, and older ones that are not through.
    var openTakes: [BrowseTake] {
        takes.filter { take in mine.contains(take.id) || take.items.contains { $0.state == "waiting" || $0.state == "loading" } }
    }

    /// The jobs that look for the moments of a stream.
    var momentJobs: [ClipsJob] { jobs.values.filter { $0.kind == "recording.open" }.sorted { $0.id < $1.id } }

    func putAway(_ take: BrowseTake) { mine.remove(take.id) }

    func putAway(job: ClipsJob) { jobs[job.id] = nil }

    private static func failure(_ error: Error) -> ClipsFailure {
        error as? ClipsFailure ?? ClipsFailure(sentence: "Clips could not read this.", detail: "\(error)")
    }

    private func fail(_ error: Error) { tell(.init(text: Self.failure(error).sentence, isError: true)) }
}

extension ClipsLoad {
    var isSettled: Bool { if case .loading = self { false } else { true } }
}
