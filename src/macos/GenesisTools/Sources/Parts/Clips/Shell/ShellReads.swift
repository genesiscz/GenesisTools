import Foundation

/// What the service says, and how it comes into the pages. An older service has no method for a page; then the page is made
/// from the overview, which it always had.
extension ShellModel {
    func hear(_ signal: ClipsSignal) {
        switch signal {
        case .connected: Task { await readAll() }
        case .lost:
            studio.lost()
            compilations.lost()
            if today.value == nil { today = .failed(ClipsFailure(sentence: "Clips does not answer.", detail: "The window tries again by itself. By hand: tools clips serve")) }
        case .job(let job):
            recording?.hear(job)
            studio.hear(job)
            compilations.hear(job)
            browse.hear(job)
            viewers.hear(job)
            _ = looks.start.styles.hears(job)
            drawing.hear(job)
            if isNewStep(job) { Task { await readAll() } } else { Task { await readWork() } }
        case .changed, .prepare: Task { await readAll() }
        }
    }

    func readAll() async {
        async let sides: Void = readSides()
        async let work: Void = readWork()
        async let page: Void = readPage()
        _ = await (sides, work, page)
    }

    func readSides() async {
        let span = HubPerf.begin("clips.reads.sides", awaits: true)
        defer { span.end() }
        guard backend.methods.contains(ClipsAPI.Streamers.name) else {
            guard let read = try? await backend.call(ClipsAPI.Overview.self, .init()) else { return }
            let own = read.streamers.filter { $0.clips > 0 || $0.recordings > 0 || $0.candidates > 0 }
            streamers = own.enumerated().map { ClipsStreamerRow($1, mark: $0 % ClipsSkin.marks.count) }
            counts = ClipsCounts(clips: read.clips.count, posts: 0)
            return
        }
        guard let read = try? await backend.call(ClipsAPI.Streamers.self, .init()) else { return }
        if read.streamers != streamers { streamers = read.streamers }
        let own = read.streamers.compactMap(\.counts), next = own.isEmpty ? nil : ClipsCounts(clips: own.map(\.clips).reduce(0, +), posts: own.map(\.posts).reduce(0, +))
        if next != counts { counts = next }
    }

    func readWork() async {
        let span = HubPerf.begin("clips.reads.work", awaits: true)
        defer { span.end() }
        let now: ClipsWork
        if backend.methods.contains(ClipsAPI.Work.name) {
            guard let read = try? await backend.call(ClipsAPI.Work.self, .init()) else { return }
            now = read
        } else {
            now = ClipsWork(work.jobs)
        }
        if now != activity { activity = now }
        await recording?.readWhy()
        if showsWork { await panel.read() }
    }

    func readPage() async {
        let span = HubPerf.begin("clips.reads.page", awaits: true)
        defer { span.end() }
        if let recording {
            async let cards: Void = readClips()
            async let page: Void = recording.read()
            _ = await (cards, page)
            return
        }
        switch place {
        case .today:
            await readToday()
            // Without a new stream the page shows what is ready to go out.
            if today.value?.clips.isEmpty == true { await readClips() }
        case .clips: await readClips()
        case .browse: await browse.read()
        case .posting:
            // The shelf and the cards of the week are clips, so both are read.
            async let cards: Void = readClips()
            async let week: Void = posting.read()
            _ = await (cards, week)
            if place == .posting, inner == nil { settleWeek() }
        case .streamer(let slug): await readPerson(slug)
        case .looks:
            async let cards: Void = readClips()
            async let effects: Void = looks.read()
            _ = await (cards, effects)
            if place == .looks, inner == nil { chooseFirst() }
        case .compilations:
            // The wagons are clips, and so is what was built of them.
            async let cards: Void = readClips()
            async let videos: Void = compilations.read()
            _ = await (cards, videos)
            compilations.followStage()
        case .studio:
            // A finished video is a clip, and its sound stands under it.
            async let cards: Void = readClips()
            async let videos: Void = studio.read()
            _ = await (cards, videos)
        }
    }

    func readToday() async {
        let span = HubPerf.begin("clips.reads.today", awaits: true)
        defer { span.end() }
        let turn = turn("today")
        do {
            var read = backend.methods.contains(ClipsAPI.Today.name) ? try await backend.call(ClipsAPI.Today.self, .init())
                : ClipsToday(try await backend.call(ClipsAPI.Overview.self, .init()))
            for index in read.streams.indices {
                read.streams[index].clips = await withMovies(read.streams[index].clips)
            }
            if let shown = today.value, shown.rows != read.rows { await attention.pointerRests() }
            guard isNewest("today", turn) else { return }
            settle(read.clips)
            today = .loaded(read)
            unreadable = read.unreadable
            if place == .today, inner == nil, !read.clips.isEmpty { chooseFirst() }
            followMovie()
        } catch {
            guard isNewest("today", turn), today.value == nil else { return }
            today = .failed(ClipsService.failure(error, of: "today.get"))
        }
    }

    func readClips() async {
        let span = HubPerf.begin("clips.reads.clips", awaits: true)
        defer { span.end() }
        let turn = turn("clips")
        if clips.value == nil { clips = .loading }
        do {
            var read: [ClipCard]
            if backend.methods.contains(ClipsAPI.Clips.name) {
                let answer = try await backend.call(ClipsAPI.Clips.self, .init())
                read = answer.clips
                unreadable = answer.unreadable ?? []
            } else {
                let overview = try await backend.call(ClipsAPI.Overview.self, .init()), drafts = overview.drafts ?? []
                let known = Set(drafts.map(\.clipId))
                read = drafts.map { ClipCard(draft: $0, recordingId: $0.sourceId, atSec: $0.fromSec) }
                    + overview.clips.filter { !known.contains($0.id) }.map { ClipCard(clip: $0, posts: overview.publications) }
            }
            read = await withMovies(read)
            guard isNewest("clips", turn) else { return }
            settle(read)
            clips = .loaded(read)
            if place == .clips || place == .today, inner == nil { chooseFirst() }
            followMovie()
            takeMade()
        } catch {
            guard isNewest("clips", turn), clips.value == nil else { return }
            clips = .failed(ClipsService.failure(error, of: "clip.list"))
        }
    }

    /// The overview knows the movie of each clip, and only a clip without a picture needs it.
    private func withMovies(_ cards: [ClipCard]) async -> [ClipCard] {
        let span = HubPerf.begin("clips.reads.movies", "\(cards.count)", awaits: true)
        defer { span.end() }
        guard cards.contains(where: { $0.isShown && ($0.poster == nil || $0.preview == nil) && $0.movie == nil }) else { return cards }
        if work.overview.value == nil { await work.loadOverview() }
        let movies = Dictionary((work.overview.value?.clips ?? []).map { ($0.id, $0.movie) }, uniquingKeysWith: { own, _ in own })
        return cards.map { card in
            var card = card
            if card.movie == nil, let movie = movies[card.id], !movie.isEmpty { card.movie = movie }
            return card
        }
    }

    func turn(_ page: String) -> Int {
        reads[page, default: 0] += 1
        return reads[page, default: 0]
    }

    func isNewest(_ page: String, _ turn: Int) -> Bool { reads[page] == turn }

    /// The service says the same now, so the window's own word can go.
    func settle(_ cards: [ClipCard]) {        for card in cards where decided[card.id] == card.stage { decided[card.id] = nil }
    }
}
