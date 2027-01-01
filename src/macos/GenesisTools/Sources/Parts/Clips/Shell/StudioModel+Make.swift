import Foundation

/// From sentences to a movie: the voice and the pictures that cost nothing, the bill for the rest, and the clip.
extension StudioModel {
    /// The one thing that a person does next. The large key says it.
    enum Next: Equatable {
        case fix(String)
        case words(String)
        /// It costs something, and nobody orders for a sentence that has no yes yet.
        case read(String)
        case pay(String, usd: Double?, blocked: String?)
        case again(String)
        case working(String, share: Double?)
        case make
        case open(String)
    }

    var isBuilt: Bool {
        guard let studio, let built = studio.video.built else { return false }
        // The service also sees what no row shows: other spoken words, another picture, a build that was cut off.
        if let movie = studio.movie, movie != "now" { return false }
        return built.scenes.map(\.id) == rows.map(\.id) && built.scenes.map(\.say) == rows.map(\.say)
    }

    var isMadeOnce: Bool { studio?.video.built != nil }

    var next: Next? {
        guard let studio, !rows.isEmpty else { return nil }
        if isWorking { return .working(workWords, share: workShare) }
        if let writing { return .working(writing.kind == .write ? "Claude is writing" : "Claude is reading", share: writing.share) }
        // The chosen sentence comes first, so that the key is about what a person looks at.
        let order = rows.filter { $0.id == chosen } + rows.filter { $0.id != chosen }
        if let row = order.first(where: { $0.sign == .wrong }) { return .fix(row.id) }
        if let row = order.first(where: \.needsWords) { return .words(row.id) }
        let unread = studio.needs.first { $0.state == "claims-open" }?.scene
        if blocked == nil, let unread { return .read(unread) }
        if let row = order.first(where: { $0.price != .free }) { return .pay(row.id, usd: openUsd, blocked: blocked) }
        if let row = order.first(where: { $0.trouble != nil }) { return .again(row.id) }
        return isBuilt ? .open(studio.clipId) : .make
    }

    // MARK: Money

    /// What the open parts cost at most; nil when a part has no price.
    var openUsd: Double? {
        let open = studio?.needs.filter { $0.costs == "money" && !$0.isThere } ?? []
        return open.contains { $0.maxUsd == nil } ? nil : open.compactMap(\.maxUsd).reduce(0, +)
    }

    /// Why nothing can be ordered now. The limit is a person's, and nothing here raises it.
    var blocked: String? {
        guard let studio else { return nil }
        guard let usd = openUsd else { return "Nobody knows the price, so nothing is ordered." }
        return studio.limit.heldUsd + usd <= studio.limit.usd ? nil : "Your limit is \(StudioRow.dollars(studio.limit.usd))."
    }

    /// "The moving picture", "2 pictures"
    var openParts: String {
        let open = studio?.needs.filter { !$0.isFree && !$0.isThere } ?? []
        guard open.count == 1, let one = open.first else { return "\(open.count) parts" }
        return one.part == "voice" ? "The voice" : one.isMotion ? "The moving picture" : "The made picture"
    }

    /// The two halves of the line at the foot: what was paid until now, and what would cost.
    var moneyWords: (first: String, rest: String) {
        guard let studio else { return ("", "") }
        let paid = studio.needs.contains { $0.costs == "money" && $0.isThere }, open = studio.needs.contains { !$0.isFree && !$0.isThere }
        let first = paid ? "Paid parts are made." : "Free so far."
        guard open else { return (first, paid ? "" : " Nothing in it costs money.") }
        guard let usd = openUsd else { return (first, " \(openParts) has no price yet, so nothing is ordered.") }
        if usd == 0 { return (first, " \(openParts) would use your plan.") }
        let price = "\(openParts) \(openParts.first?.isNumber == true ? "cost" : "costs") \(StudioRow.dollars(usd))"
        return (first, blocked == nil ? " \(price). Your limit is \(StudioRow.dollars(studio.limit.usd))." : " \(price), and your limit is \(StudioRow.dollars(studio.limit.usd)). A drawing does it too.")
    }

    /// How many sentences a post still waits for. A video that is ready says it before somebody plans one.
    var unread: Int { rows.count { row in studio?.check.scenes.first { $0.scene == row.id && $0.say == row.say }?.yes != "person" } }

    /// Reads the bill. The free parts begin with the same call, and nothing that costs is sent.
    func readBill() {
        HubMainBusy.measure("clips.studio.bill")
        guard blocked == nil, !isAsking, let id = openId else { return }
        start(ClipsAPI.StudioMake.name) { [self] in
            let answer = try await backend.call(ClipsAPI.StudioMake.self, .init(videoId: id))
            bill = answer.bill
            return answer.jobs
        }
    }

    /// Only the key with the price calls this. It says yes to the bill that stands on the page and to nothing else.
    func payBill() {
        guard let bill, let id = openId, !isAsking else { return }
        self.bill = nil
        HubMainBusy.measure("clips.studio.pay")
        start(ClipsAPI.StudioYes.name) { [self] in try await backend.call(ClipsAPI.StudioYes.self, .init(videoId: id, fingerprint: bill.fingerprint)).jobs }
    }

    // MARK: Making

    var isWorking: Bool { wantsMovie || isAsking || !waiting.isEmpty || jobs.values.contains(where: \.isOpen) }

    private var workWords: String {
        if let build = jobs.values.first(where: { $0.kind == "studio.build" && $0.isOpen }) { return build.message ?? "Putting it together" }
        let voices = studio?.needs.filter { $0.part == "voice" } ?? [], ready = voices.count(where: \.isThere)
        return ready < voices.count ? "\(ready) of \(voices.count) sentences are spoken" : "Getting ready"
    }

    private var workShare: Double? {
        if let build = jobs.values.first(where: { $0.kind == "studio.build" && $0.isOpen }) { return build.progress }
        let parts = studio?.needs ?? []
        return parts.isEmpty ? nil : Double(parts.count(where: \.isThere)) / Double(parts.count)
    }

    /// The voice first, and then the movie, without a second click. All of it costs nothing.
    func make() {
        guard let id = openId, !isWorking else { return }
        guard can(ClipsAPI.StudioBuild.name), can(ClipsAPI.StudioMake.name) else { return tell(.init(.newerService("Making the video"))) }
        (question, wantsMovie) = (nil, true)
        HubMainBusy.measure("clips.studio.make")
        start(ClipsAPI.StudioMake.name) { [self] in
            guard studio?.needs.contains(where: { !$0.isThere }) == true else { return [] }
            return try await backend.call(ClipsAPI.StudioMake.self, .init(videoId: id)).jobs
        }
    }

    /// Asks for jobs and waits for them. They may have ended before the call that started them was answered, so nothing goes on
    /// before the answer.
    private func start(_ method: String, _ jobs: @escaping () async throws -> [String]) {
        (failure, isAsking) = (nil, true)
        Task {
            do {
                await settled()
                let span = HubPerf.begin("clips.studio.start", method, awaits: true)
                defer { span.end() }
                wait(for: try await jobs())
                isAsking = false
                if waiting.isEmpty { await goOn() }
            } catch {
                (isAsking, wantsMovie) = (false, false)
                failure = ClipsService.failure(error, of: method)
            }
        }
    }

    private func wait(for started: [String]) { waiting.formUnion(Set(started).subtracting(ended)) }

    /// Every voice and every picture had its turn: the movie, or the reason why there is none.
    private func goOn() async {
        await readVideo()
        guard wantsMovie else { return }
        if let row = rows.first(where: { $0.trouble != nil }) {
            wantsMovie = false
            failure = ClipsFailure(sentence: row.trouble?.words ?? "")
        } else { await build() }
    }

    private func build(confirmed: Bool = false) async {
        let span = HubPerf.begin("clips.studio.build", awaits: true)
        defer { span.end() }
        guard let id = openId else { return }
        do {
            let answer = try await backend.call(ClipsAPI.StudioBuild.self, .init(videoId: id, confirmed: confirmed ? true : nil))
            if answer.status == "confirm" {
                (question, wantsMovie) = ((answer.question ?? "Your changes in the clip would move.", answer.lost ?? []), false)
            } else if let job = answer.jobId { wait(for: [job]) }
        } catch { stop(error, of: ClipsAPI.StudioBuild.name) }
    }

    /// The person read what moves in the clip that he changed by hand.
    func buildAnyway() {
        HubMainBusy.measure("clips.studio.buildAnyway")
        (question, wantsMovie) = (nil, true)
        Task { await build(confirmed: true) }
    }

    func again(_ id: String) {
        HubMainBusy.measure("clips.studio.again")
        guard let video = openId, let trouble = rows.first(where: { $0.id == id })?.trouble, trouble.canRepeat else { return }
        start(ClipsAPI.StudioAgain.name) { [self] in [try await backend.call(ClipsAPI.StudioAgain.self, .init(videoId: video, scene: id, part: trouble.part)).jobId] }
    }

    private func stop(_ error: Error, of method: String) {
        wantsMovie = false
        failure = ClipsService.failure(error, of: method)
    }

    // MARK: What the service says

    /// A new connection heard nothing in between, so what is still made is asked for again.
    func lost() {
        (jobs, waiting, wantsMovie) = ([:], [], false)
        writing = nil
        (voiceLoads, voiceAsked) = ([:], nil)
    }

    func hear(_ job: ClipsJob) {
        if job.kind == ClipPreview.jobKind { return preview.heard(job) }
        if job.kind == "voice.load" { return heardVoice(job) }
        guard job.kind.hasPrefix("studio."), let studio, job.target.clipId == studio.clipId else { return }
        if Writing.Kind(rawValue: job.kind) != nil { return heardWriter(job) }
        if job.isOpen {
            jobs[job.id] = job
            return
        }
        jobs[job.id] = nil
        ended.insert(job.id)
        waiting.remove(job.id)
        if job.kind == "studio.build" {
            if job.state == .failed { failure = ClipsFailure(sentence: "The video was not made.", detail: job.message ?? "") }
            // The page says "ready" only with the movie that is ready, and not for a moment with the one before.
            Task {
                await readVideo()
                wantsMovie = false
            }
        } else if waiting.isEmpty, !isAsking {
            Task { await goOn() }
        }
    }

    // MARK: The movie on the stage

    /// The clip as its last build left it. It is loaded once for each build.
    func readMovie() async {
        guard let built = studio?.video.built, movie?.key != built.key else { return }
        let span = HubPerf.begin("clips.studio.movie", awaits: true)
        defer { span.end() }
        guard let clip = try? await backend.call(ClipsAPI.GetClip.self, .init(clipId: built.clipId)).clip, studio?.video.built?.key == built.key, movie?.key != built.key else { return }
        movie = (built.key, clip.movie, clip.durationSec)
        sound.load(video: URL(fileURLWithPath: clip.movie), buckets: 960)
        preview.open(clip: built.clipId, movie: clip.movie, page: nil)
        seek()
    }

    /// The sound of the movie of the last build. The curve of the service holds its peaks, and in speech over music all of them are high.
    private var hill: [Double]? {
        // The loudest sample of a third of a second is nearly the same everywhere in speech; the middle of ten shows the pauses.
        guard movie != nil, let voice = sound.peaks.first else { return nil }
        let levels = stride(from: 0, to: voice.count, by: 10).map { from in Double(voice[from..<min(voice.count, from + 10)].reduce(0, +)) }
        guard let top = levels.max(), top > 0 else { return nil }
        // Speech over music is loud all the time, so the quiet places are pulled down to be seen.
        return levels.map { pow($0 / top, 2.5) }
    }

    private var part: ClipsStudio.Built.Part? {
        guard movie != nil, let row else { return nil }
        return studio?.video.built?.scenes.first { $0.id == row.id && $0.say == row.say }
    }

    /// The movie goes to the chosen sentence.
    func seek() {
        guard let part, !player.isPlaying else { return }
        player.seek(part.fromUs / 1_000_000 + 0.05)
    }

    /// The first look draws the clip with its captions, as it would be posted.
    func play() {
        guard part != nil else { return tell(.init(text: movie == nil ? "There is no movie yet. \"Make the video\" makes one." : "These words are new, so the movie does not have them yet.")) }
        if preview.shown == nil, preview.failure == nil, !preview.isRendering, can(ClipsAPI.Preview.name) {
            preview.ask(for: nil, plays: true, after: .zero)
        } else if !preview.isRendering { player.toggle() }
    }

    /// What stands on the stage: the movie, or the picture of a sentence that no movie has yet.
    func card(like clip: ClipCard?) -> ClipCard? {
        guard let studio, let row else { return nil }
        let isIn = part != nil
        return ClipCard(clipId: studio.clipId, title: row.say, streamer: nil, durationSec: movie?.seconds ?? studio.check.seconds, stage: .new, ready: true, step: nil, atSec: nil,
                        recordingId: nil, origin: "studio", decidedBy: nil, why: [], main: row.tint, marks: nil, warnings: [], gone: nil,
                        poster: large[row.id] ?? stills[row.id], preview: isIn ? movie?.path : nil, sound: hill ?? clip?.sound, cover: nil, out: nil, emote: nil)
    }
}
