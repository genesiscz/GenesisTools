import Foundation
import Observation

/// The page of one recording: what happened in it, the part that is in front, and what is cut from it. A clip in front is the
/// choice of the shell; a moment without a clip and a part by hand are the choice of this model.
@MainActor
@Observable
final class RecordingModel {
    typealias Moment = ClipsActivity.Spike
    /// Asked for, and then the job as the service tells it.
    enum Making: Equatable {
        case asked, job(ClipsJob)
        var job: ClipsJob? { if case .job(let job) = self { job } else { nil } }
    }

    /// The key of `making` for a part that a person marked.
    static let hand = "hand"

    let id: String
    let player: ClipsPlayer
    let thumbnails = SpikeThumbnails()
    /// His words, and the reading that finds the stories in them.
    let reading: ReadingModel
    let measure: MeasureModel
    /// The stories that a reader found, the best first.
    private(set) var stories: [ClipsCandidate] = []
    /// What the lists said about it before its own data came.
    let known: ClipsOverview.Recording?
    private(set) var activity: ClipsLoad<ClipsActivity> = .loading
    private(set) var row: ClipsRecordingRow?
    private(set) var words: ClipsRecordingWords?
    private(set) var nothingBecause: String?
    private(set) var camera: ClipsBox?
    /// A person said that this is his camera.
    private(set) var isCameraSure = false
    /// Whether he sits there at the second on screen.
    let sight = CameraSight()

    private(set) var moment: String?
    private(set) var isByHand = false
    /// What a cut would take.
    private(set) var range: ClosedRange<Double>?
    private(set) var isTrimmed = false
    /// The part around the range that the stage shows. It stands still while a handle moves.
    private(set) var near: ClosedRange<Double> = 0...1
    private(set) var fine: ClipsNear?
    /// The jobs that cut now, by the moment they were started for.
    private(set) var making: [String: Making] = [:]
    /// The part that each of them takes, and the jobs that ended before their call was answered.
    @ObservationIgnored private var takes: [String: ClosedRange<Double>] = [:]
    @ObservationIgnored private var ended: [String: ClipsJob] = [:]
    /// The moments that the service has now. The page of an older look can lack one of them.
    @ObservationIgnored private var candidates: [ClipsCandidate] = []
    private var why: [String: String] = [:]
    /// How often each moment was judged since the page opened, so that a late answer never puts an old level back.
    @ObservationIgnored private var ratings: [String: Int] = [:]
    /// What the list of moments shows and in which order.
    var choice = MomentChoice() { didSet { if choice != oldValue { keep(choice) } } }
    @ObservationIgnored var keep: (MomentChoice) -> Void = { _ in }
    private(set) var lookJob: String?

    @ObservationIgnored private let backend: ClipsBackend
    @ObservationIgnored private var stream: URL?
    @ObservationIgnored private var isAsked = false
    @ObservationIgnored private var holdsStream = false
    @ObservationIgnored private var wished: (second: Double, plays: Bool)?
    @ObservationIgnored private var fineTurn = 0
    @ObservationIgnored var tell: (ClipsFailure) -> Void = { _ in }
    /// The part that is still in front became this clip.
    @ObservationIgnored var onMade: (String) -> Void = { _ in }

    init(id: String, backend: ClipsBackend, player: ClipsPlayer, known: ClipsOverview.Recording?) {
        self.id = id
        self.backend = backend
        self.player = player
        self.known = known
        reading = ReadingModel(vod: id, backend: backend)
        measure = MeasureModel(vod: id, backend: backend)
    }

    var duration: Double { max(1, activity.value?.vod.durationSec ?? known?.durationSec ?? 1) }
    var title: String { activity.value?.vod.title ?? known?.title ?? "Recording" }
    private var page: URL? { (activity.value?.vod.url ?? known?.url).flatMap(URL.init) }
    /// A moment or a part by hand is in front, and not a clip.
    var isInFront: Bool { moment != nil || isByHand }
    var chosen: Moment? { activity.value?.spikes.first { $0.id == moment } }
    /// The story of the moment in front.
    var told: ClipsTold? { moment.flatMap { id in stories.first { $0.id == id }?.told } }
    /// What is in front, as `making` names it.
    var front: String { moment ?? Self.hand }
    var isCutting: Bool { making[front] != nil }
    /// Why the cut has not started, in the words of the service; nil while it runs.
    var waits: String? {
        guard let job = making[front]?.job, job.state == .queued else { return nil }
        return why[job.id] ?? job.message ?? "It waits."
    }

    /// Why each job waits stands in the list of all work, because it depends on the others and on "Stop all".
    func readWhy() async {
        guard making.values.contains(where: { $0.job?.state == .queued }), backend.methods.contains(ClipsAPI.WorkList.name),
              let list = try? await backend.call(ClipsAPI.WorkList.self, .init()) else { return }
        let span = HubPerf.begin("clips.recording.why", awaits: true)
        defer { span.end() }
        let next = Dictionary(list.rows.compactMap { row in row.waits.map { (row.job.id, $0.say) } }) { $1 }
        if next != why { why = next }
    }

    // MARK: What the service knows

    func read() async {
        let span = HubPerf.begin("clips.recording.read", id, awaits: true)
        defer { span.end() }
        async let own: Void = readActivity()
        async let said: Void = readWords()
        async let read: Void = reading.ask()
        _ = await (own, said, read)
    }

    private func readActivity() async {
        let span = HubPerf.begin("clips.recording.activity", id, awaits: true)
        defer { span.end() }
        do {
            var read = try await backend.call(ClipsAPI.Activity.self, .init(vodId: id))
            let found = try? await backend.call(ClipsAPI.Candidates.self, .init(vodId: id))
            candidates = found?.candidates ?? candidates
            read.apply(candidates)
            sortStories()
            if nothingBecause != found?.nothingBecause { nothingBecause = found?.nothingBecause }
            if activity.value != read { activity = .loaded(read) }
            guard let slug = read.vod.streamer else { return }
            if !isCameraSure, let known = try? await backend.call(ClipsAPI.GetWebcam.self, .init(streamer: slug)) {
                // Before his yes, the window that the app found in his newest clip is better than a cut around his face.
                // It is asked again on each reading until the yes is there.
                let box = known.box ?? known.seen?.box, isSure = known.box != nil
                if camera != box { camera = box }
                if isCameraSure != isSure { isCameraSure = isSure }
            }
            guard backend.methods.contains(ClipsAPI.StreamerRecordings.name) else { return }
            row = try? await backend.call(ClipsAPI.StreamerRecordings.self, .init(streamer: slug)).recordings.first { $0.recordingId == id }
        } catch {
            if activity.value == nil { activity = .failed(ClipsService.failure(error, of: "recording.activity")) }
        }
    }

    private func sortStories() {
        let span = HubPerf.begin("clips.recording.sortStories", "\(candidates.count)")
        defer { span.end() }
        let told = candidates.filter { $0.told != nil && $0.state != .dropped }.sorted { ($0.score ?? 0, $1.fromSec) > ($1.score ?? 0, $0.fromSec) }
        if told != stories { stories = told }
    }

    /// A story that was skipped leaves the page with its moment, and comes back with it.
    private func note(_ id: String, _ state: ClipsDecision, level: ClipsLevel? = nil) {
        guard let index = candidates.firstIndex(where: { $0.id == id }) else { return }
        candidates[index].state = state
        candidates[index].level = level ?? candidates[index].level
        sortStories()
    }

    private func readWords() async {
        let span = HubPerf.begin("clips.recording.words", id, awaits: true)
        defer { span.end() }
        guard backend.methods.contains(ClipsAPI.RecordingWords.name) else { return }
        if let read = try? await backend.call(ClipsAPI.RecordingWords.self, .init(vodId: id)), read != words { words = read }
    }

    /// Asks the site where the recording plays, once. The small pictures of the moments come from the same answer.
    func openStream() async {
        guard !isAsked else { return }
        isAsked = true
        let span = HubPerf.begin("clips.recording.stream", id, awaits: true)
        defer { span.end() }
        do {
            let answer = try await backend.call(ClipsAPI.Stream.self, .init(vodId: id))
            stream = URL(string: answer.url)
            thumbnails.use(URL(string: answer.previewUrl))
            if let wished { show(wished.second, plays: wished.plays) }
        } catch {
            isAsked = false
            guard isInFront else { return }
            player.fail(ClipsService.failure(error, of: "recording.stream").sentence, page: page)
        }
    }

    // MARK: What is in front

    /// Whether the page has this moment. One that only the newer list has comes onto the page.
    func bring(_ id: String) -> Bool {
        guard var read = activity.value else { return false }
        if read.spikes.contains(where: { $0.id == id }) { return true }
        guard let own = candidates.first(where: { $0.id == id }) else { return false }
        read.spikes.append(.init(own))
        activity = .loaded(read)
        return true
    }

    func choose(_ next: Moment, plays: Bool) {
        moment = next.id
        isByHand = false
        isTrimmed = false
        range = next.fromSec...max(next.fromSec + 1, next.toSec)
        look(around: range)
        show(next.fromSec, plays: plays)
    }

    /// A second of the recording that no moment and no clip stands on.
    func byHand(at second: Double, plays: Bool) {
        let at = min(duration, max(0, second))
        letGo()
        isByHand = true
        look(around: at...at)
        show(at, plays: plays)
    }

    /// A part that a person drew over the landscape.
    func byHand(_ part: ClosedRange<Double>) {
        moment = nil
        isByHand = true
        isTrimmed = true
        range = max(0, part.lowerBound)...min(duration, part.upperBound)
    }

    /// The drag is over: the stage shows that part and plays it from its start.
    func take() {
        guard let range else { return }
        look(around: range)
        show(range.lowerBound, plays: false)
    }

    /// Another thing took the player: a clip is in front again.
    func letGo() {
        moment = nil
        isByHand = false
        isTrimmed = false
        range = nil
        wished = nil
        holdsStream = false
    }

    /// The keys I and O: the part starts or ends at the playhead. The other end stays, or stands 30 s away.
    func markStart() { mark { second, old in second...(old.flatMap { $0.upperBound > second ? $0.upperBound : nil } ?? min(self.duration, second + 30)) } }
    func markEnd() { mark { second, old in (old.flatMap { $0.lowerBound < second ? $0.lowerBound : nil } ?? max(0, second - 30))...second } }

    private func mark(_ next: (Double, ClosedRange<Double>?) -> ClosedRange<Double>) {
        guard isInFront else { return }
        range = next(min(duration - 1, max(1, player.second)), range)
        isTrimmed = true
        if let range, !near.contains(range.lowerBound) || !near.contains(range.upperBound) { look(around: range) }
    }

    /// A handle of the stage. A clip is at least two seconds long.
    func trim(start: Double? = nil, end: Double? = nil) {
        guard let range else { return }
        let from = min(max(near.lowerBound, start ?? range.lowerBound), range.upperBound - 2)
        let to = max(min(near.upperBound, end ?? range.upperBound), from + 2)
        guard from...to != range else { return }
        self.range = from...to
        isTrimmed = true
    }

    private func look(around part: ClosedRange<Double>?) {
        guard let part else { return }
        let air = max(40, (part.upperBound - part.lowerBound) * 0.7)
        near = max(0, part.lowerBound - air)...min(duration, max(part.upperBound + air, 2))
        fine = nil
        guard backend.methods.contains(ClipsAPI.RecordingNear.name), near.upperBound - near.lowerBound <= 600 else { return }
        fineTurn += 1
        let turn = fineTurn, asked = near
        Task {
            let span = HubPerf.begin("clips.recording.near", id, awaits: true)
            defer { span.end() }
            let read = try? await backend.call(ClipsAPI.RecordingNear.self, .init(vodId: id, fromSec: asked.lowerBound, toSec: asked.upperBound))
            if turn == fineTurn { fine = read }
        }
    }

    private func show(_ second: Double, plays: Bool) {
        wished = (second, plays)
        guard let stream else {
            player.waiting()
            Task { await openStream() }
            return
        }
        if holdsStream { player.seek(second) } else { player.load(stream, page: page, start: second) }
        holdsStream = true
        if plays { player.play() } else { player.pause() }
    }

    // MARK: What is made of it

    func cut() {
        guard let range, !isCutting else { return }
        HubMainBusy.measure("clips.recording.cut")
        let key = front
        let asked = moment != nil && !isTrimmed ? ClipsAPI.Cut.Params(vodId: id, candidateId: moment) : ClipsAPI.Cut.Params(vodId: id, fromSec: range.lowerBound.rounded(), toSec: range.upperBound.rounded())
        making[key] = .asked
        takes[key] = range
        Task {
            do {
                let span = HubPerf.begin("clips.recording.cut", id, awaits: true)
                defer { span.end() }
                let job = try await backend.call(ClipsAPI.Cut.self, asked).job
                take(ended.removeValue(forKey: job.id) ?? job, for: key)
                await readWhy()
            } catch {
                making[key] = nil
                tell(ClipsService.failure(error, of: "clip.cut"))
            }
        }
    }

    private func take(_ job: ClipsJob, for key: String) {
        making[key] = job.isOpen ? .job(job) : nil
        guard job.state == .done, let clip = job.result?.clipId, isInFront, key == front, range == takes[key] else { return }
        onMade(clip)
    }

    /// Skipped, or taken back. The page changes at once and goes back when it was not saved.
    func set(_ id: String, _ state: ClipsDecision) {
        guard var read = activity.value, let index = read.spikes.firstIndex(where: { $0.id == id }), read.spikes[index].state != state else { return }
        let before = read.spikes[index]
        read.spikes[index].state = state
        // The service gives a skipped one the level low, and a taken back one the guess again, which comes with its answer.
        read.spikes[index].level = state == .dropped ? .person(.low) : state == .new ? nil : read.spikes[index].level
        activity = .loaded(read)
        note(id, state)
        let turn = turnOfRating(id)
        Task {
            do {
                let span = HubPerf.begin("clips.recording.setCandidate", id, awaits: true)
                defer { span.end() }
                let saved = try await backend.call(ClipsAPI.SetCandidate.self, .init(vodId: self.id, id: id, state: state)).candidate
                if let level = saved.level, turn == ratings[id] { settle(id, level: level, state: saved.state) }
            } catch {
                if turn == ratings[id] { restore(before) }
                tell(ClipsService.failure(error, of: "candidate.set"))
            }
        }
    }

    /// The level a person gives a moment, or nil to take it back. The page changes at once and goes back when it was not saved.
    func rate(_ id: String, _ level: ClipsLevelName?) {
        guard var read = activity.value, let index = read.spikes.firstIndex(where: { $0.id == id }) else { return }
        let before = read.spikes[index], state = ClipsLevelName.decision(of: level)
        read.spikes[index].level = level.map { .person($0) }
        read.spikes[index].state = state
        activity = .loaded(read)
        note(id, state)
        let turn = turnOfRating(id)
        Task {
            do {
                let span = HubPerf.begin("clips.recording.momentLevel", id, awaits: true)
                defer { span.end() }
                let saved = try await backend.call(ClipsAPI.MomentLevel.self, .init(moment: id, level: level)).candidate
                // A later press wins over the answer of an earlier one.
                if turn == ratings[id] { settle(id, level: saved.level, state: saved.state) }
            } catch {
                if turn == ratings[id] { restore(before) }
                tell(ClipsService.failure(error, of: ClipsAPI.MomentLevel.name))
            }
        }
    }

    private func turnOfRating(_ id: String) -> Int {
        let turn = (ratings[id] ?? 0) + 1
        ratings[id] = turn
        return turn
    }

    private func settle(_ id: String, level: ClipsLevel?, state: ClipsDecision) {
        guard var read = activity.value, let index = read.spikes.firstIndex(where: { $0.id == id }) else { return }
        read.spikes[index].level = level
        read.spikes[index].state = state
        activity = .loaded(read)
        note(id, state, level: level)
    }

    private func restore(_ before: Moment) {
        guard var read = activity.value, let index = read.spikes.firstIndex(where: { $0.id == before.id }) else { return }
        read.spikes[index].state = before.state
        read.spikes[index].level = before.level
        activity = .loaded(read)
        note(before.id, before.state, level: before.level)
    }

    /// Reads the chat and the clips of the viewers, and finds the moments. Also the way to a chat that did not come.
    func find() {
        HubMainBusy.measure("clips.recording.find")
        guard lookJob == nil, let page else { return }
        start("recording.open") { [backend] in try await backend.call(ClipsAPI.OpenRecording.self, .init(url: page.absoluteString)).job }
    }

    /// Only the key under the sentence that says how long it takes calls this.
    func lookAround() {
        HubMainBusy.measure("clips.recording.lookAround")
        guard lookJob == nil else { return }
        measure.isOpen = false
        start(ClipsAPI.Measure.name) { [backend, id, names = measure.names] in try await backend.call(ClipsAPI.Measure.self, .init(vodId: id, groups: names, confirmed: true)).job }
    }

    private func start(_ method: String, _ call: @escaping () async throws -> ClipsJob?) {
        lookJob = ""
        Task {
            do {
                let span = HubPerf.begin("clips.recording.look", method, awaits: true)
                defer { span.end() }
                let job = try await call()
                lookJob = job?.isOpen == true ? job?.id : nil
            } catch {
                lookJob = nil
                tell(ClipsService.failure(error, of: method))
            }
        }
    }

    /// The work belongs to this recording and brings its moments. It names the recording, or only its address.
    func isFinding(_ job: ClipsJob) -> Bool {
        guard job.kind == ClipsAPI.OpenRecording.name || job.kind == "prepare" else { return false }
        return job.target.vodId == id || job.target.url != nil && job.target.url == known?.url
    }

    func hear(_ job: ClipsJob) {
        if let key = making.first(where: { $0.value.job?.id == job.id })?.key { take(job, for: key) } else if job.kind == ClipsAPI.Cut.name, !job.isOpen { ended[job.id] = job }
        if reading.hear(job) { Task { await read() } }
        guard !job.isOpen else { return }
        guard lookJob == job.id || isFinding(job) else { return }
        if lookJob == job.id { lookJob = nil }
        Task { await read() }
    }
}
