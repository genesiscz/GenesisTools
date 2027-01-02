import Foundation
import Observation

/// What the window shows and does. Every action is a method of the service, which a command calls too.
@MainActor
@Observable
final class ReadoutModel {
    enum Tab: String, CaseIterable { case moment, clues, report }

    let player: ReadoutPlayer
    @ObservationIgnored private let backend: any ReadoutBackend
    @ObservationIgnored private let defaults: UserDefaults

    private(set) var analyses: [ReadoutAnalysis]?
    private(set) var chosen: String?
    private(set) var data: ReadoutData? { didSet { index() } }
    private(set) var preflight: ReadoutPreflight?
    private(set) var runs: [String: ReadoutData.Run] = [:]
    /// The list or the analysis could not be read.
    private(set) var listFailure: FailureReport?
    private(set) var viewFailure: FailureReport?
    /// The last action did not work.
    private(set) var problem: FailureReport?
    /// What the last report or judge file wrote.
    private(set) var written: [String] = []
    private(set) var isWriting = false
    /// There was a film that somebody may have changed. It was not written over.
    private(set) var keptFilm = false

    private(set) var momentID: String?
    var tab = Tab.moment
    var openClues: Set<String> = []
    private(set) var timeline = TimelineWindow(durationUs: 1_000_000, closestUs: 2_000_000)
    /// Curves of the part that a zoom shows.
    private(set) var finer: ReadoutData.Part?

    var showsInspector: Bool { didSet { defaults.set(showsInspector, forKey: Keys.inspector) } }
    /// The moment at the right is the one that plays.
    var follows: Bool { didSet { defaults.set(follows, forKey: Keys.follows) } }
    /// A moment plays as soon as it is chosen, to its end.
    var playsChosen: Bool { didSet { defaults.set(playsChosen, forKey: Keys.playsChosen) } }

    /// How many people speak in a video that nobody measured, as its page says it; 0: nobody knows.
    var people = 0
    /// Waits for a yes before it goes out of the list.
    var asksToRemove: ReadoutAnalysis?

    private enum Keys {
        static let inspector = "readout.inspector", follows = "readout.follows", playsChosen = "readout.playsChosen", last = "readout.last"
    }

    @ObservationIgnored var openEditor: (String, @escaping @MainActor (Error) -> Void) -> Void = { RecorderLaunch.edit($0, failed: $1) }
    @ObservationIgnored private var rowsByID: [String: ReadoutData.Row] = [:]
    @ObservationIgnored private var clueTitles: [String: String] = [:]
    /// A late answer never replaces a newer one.
    @ObservationIgnored private var viewsAsked = 0
    @ObservationIgnored private var listsAsked = 0
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var lanesTask: Task<Void, Never>?
    /// Pictures and tests name the movie of a fixture themselves.
    @ObservationIgnored var movieFile: (ReadoutData.Movie) -> URL? = { $0.state == .gone ? nil : URL(fileURLWithPath: $0.path) }

    init(backend: any ReadoutBackend, defaults: UserDefaults = .standard) {
        self.backend = backend
        self.defaults = defaults
        player = ReadoutPlayer()
        showsInspector = defaults.object(forKey: Keys.inspector) as? Bool ?? true
        follows = defaults.object(forKey: Keys.follows) as? Bool ?? true
        playsChosen = defaults.bool(forKey: Keys.playsChosen)
        player.onTick = { [weak self] second in self?.follow(second) }
        backend.onRun = { [weak self] run in self?.heard(run) }
        backend.onChanged = { [weak self] analysis in self?.readSoon(analysis) }
        backend.onState = { [weak self] state in
            guard state == .connected else { return }
            Task { await self?.readAll() }
        }
    }

    func start() { backend.start() }

    // MARK: - Reading

    func readAll() async {
        await readList()
        await readChosen()
    }

    /// Reads the chosen video again. Without one, and after a command removed it, another one of the list opens.
    private func readChosen() async {
        guard let analyses, !analyses.contains(where: { $0.id == chosen }) else { return await readView() }
        let last = defaults.string(forKey: Keys.last)
        guard let next = analyses.first(where: { $0.id == last }) ?? analyses.first else { return clear() }
        await choose(next.id)
    }

    private func readList() async {
        listsAsked += 1
        let turn = listsAsked
        do {
            let next = try await backend.analyses()
            guard turn == listsAsked else { return }
            (analyses, listFailure) = (next, nil)
        } catch {
            guard turn == listsAsked else { return }
            if analyses == nil { listFailure = report(error, "The list of videos could not be read", "reading the analyses") }
        }
    }

    func readView() async {
        guard let id = chosen else { return }
        viewsAsked += 1
        let turn = viewsAsked
        do {
            let next = try await backend.view(id)
            guard turn == viewsAsked else { return }
            show(next)
            preflight = next.isMeasured || next.movie.state == .gone ? nil : try await backend.preflight(next.movie.path)
        } catch {
            guard turn == viewsAsked else { return }
            let failure = report(error, "This video could not be read", "reading an analysis")
            if data == nil { viewFailure = failure } else { problem = failure }
        }
    }

    private func show(_ next: ReadoutData) {
        let isOther = data?.id != next.id, before = momentID
        if isOther { people = next.speakers ?? 0 }
        if timeline.durationUs != max(1_000_000, Self.us(next.movie.seconds)) || isOther {
            var fresh = TimelineWindow(durationUs: Self.us(next.movie.seconds), width: timeline.width, closestUs: 2_000_000)
            Self.fit(&fresh, to: next.movie)
            timeline = fresh
        }
        (data, viewFailure, finer) = (next, nil, nil)
        if let run = next.run { runs[next.id] = run }
        if !next.moments.contains(where: { $0.id == momentID }) {
            let here = isOther ? nil : next.moments.first { $0.holds(player.second) }
            momentID = (here ?? next.moments.first)?.id
        }
        let start = moment?.fromSec ?? next.movie.fromSec
        player.open(movieFile(next.movie), at: start)
        // The curves of a movie whose file is gone stand at the moment too, and so does a movie that got its first moments now.
        let isNew = !isOther && momentID != before && !player.isPlaying && moment?.holds(player.second) == false
        if isNew || isOther && player.file == nil { player.seek(start) }
        readLanesSoon()
    }

    private func index() {
        rowsByID = Dictionary((data?.rows ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        clueTitles = Dictionary((data?.clues ?? []).map { ($0.id, $0.title) }, uniquingKeysWith: { first, _ in first })
    }

    /// A command that writes three files is one change for the window.
    private func readSoon(_ analysis: String?) {
        reading?.cancel()
        reading = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled, let self else { return }
            await self.readList()
            if analysis == nil || self.chosen == nil || analysis == self.chosen { await self.readChosen() }
        }
    }

    func rows(_ ids: [String]) -> [ReadoutData.Row] { ids.compactMap { rowsByID[$0] } }
    func title(ofClue id: String) -> String { clueTitles[id] ?? id }

    // MARK: - Choosing

    func choose(_ id: String) async {
        guard id != chosen else { return }
        clear()
        chosen = id
        defaults.set(id, forKey: Keys.last)
        await readView()
    }

    private func clear() {
        chosen = nil
        (data, viewFailure, problem, preflight, finer, momentID, written, keptFilm) = (nil, nil, nil, nil, nil, nil, [], false)
        player.open(nil)
    }

    var moments: [ReadoutData.Moment] { data?.moments ?? [] }
    var momentIndex: Int? { moments.firstIndex { $0.id == momentID } }
    var moment: ReadoutData.Moment? { momentIndex.map { moments[$0] } }

    func choose(moment id: String) {
        guard let next = moments.first(where: { $0.id == id }) else { return }
        momentID = id
        tab = .moment
        go(to: next.fromSec)
        if playsChosen { player.play(until: next.toSec) }
    }

    /// From its start to its end, and no further.
    func play(moment id: String) {
        choose(moment: id)
        if let moment { player.play(until: moment.toSec) }
    }

    func canStep(_ by: Int) -> Bool { momentIndex.map { moments.indices.contains($0 + by) } ?? false }

    func step(_ by: Int) {
        guard !moments.isEmpty else { return }
        let next = momentIndex.map { min(moments.count - 1, max(0, $0 + by)) } ?? 0
        if moments[next].id != momentID { choose(moment: moments[next].id) }
    }

    /// Opens a clue in the list, where its research and all its values stand.
    func show(clue id: String) {
        openClues.insert(id)
        (tab, showsInspector) = (.clues, true)
    }

    /// The movie goes there, and the timeline comes along.
    func go(to second: Double) {
        seek(second)
        timeline.reveal(Self.us(second))
    }

    /// The hand of a person on the time: the details go along, as they do with a movie that plays.
    func seek(_ second: Double) {
        player.seek(second)
        followMoment(player.second)
    }

    private func follow(_ second: Double) {
        timeline.reveal(Self.us(second))
        followMoment(second)
    }

    private func followMoment(_ second: Double) {
        guard follows, let now = moments.first(where: { $0.holds(second) }), now.id != momentID else { return }
        momentID = now.id
    }

    // MARK: - The timeline

    nonisolated static func us(_ second: Double) -> Int64 { Int64(second * 1_000_000) }

    private static func fit(_ timeline: inout TimelineWindow, to movie: ReadoutData.Movie) {
        if movie.toSec - movie.fromSec < movie.seconds * 0.98 {
            timeline.show(us(movie.fromSec)..<us(movie.toSec), margin: 0.02)
        } else { timeline.fit() }
    }

    /// All of the measured part is in view.
    var isFitted: Bool {
        guard let movie = data?.movie else { return true }
        return timeline.startUs <= Self.us(movie.fromSec) && timeline.endUs >= Self.us(movie.toSec) - 1000
    }

    func setWidth(_ width: CGFloat) {
        guard width > 1, width != timeline.width else { return }
        timeline.width = width
    }

    func fitTimeline() {
        guard let movie = data?.movie else { return }
        Self.fit(&timeline, to: movie)
        readLanesSoon()
    }

    /// Round the playhead when it is in view, else round the middle.
    func zoom(by factor: Double) {
        let now = player.outUs, middle = timeline.startUs + timeline.spanUs / 2
        zoom(by: factor, around: (timeline.startUs...timeline.endUs).contains(now) ? now : middle)
    }

    func zoom(by factor: Double, around us: Int64) {
        timeline.zoom(by: factor, around: us)
        readLanesSoon()
    }

    func setZoom(_ level: Double) {
        timeline.setLevel(level, around: player.outUs)
        readLanesSoon()
    }

    func pan(by points: CGFloat) {
        timeline.pan(by: points)
        readLanesSoon()
    }

    /// The lanes as they are drawn: the finer curves where they hold all that is in view, on the scale of the whole.
    var curves: (fromSec: Double, toSec: Double, lanes: [ReadoutData.Lane])? {
        guard let data else { return nil }
        let whole = (data.movie.fromSec, data.movie.toSec, data.lanes)
        guard let finer, finer.lanes.map(\.id) == data.lanes.map(\.id),
              Self.us(finer.fromSec) <= max(timeline.startUs, Self.us(data.movie.fromSec)),
              Self.us(finer.toSec) >= min(timeline.endUs, Self.us(data.movie.toSec)) else { return whole }
        return (finer.fromSec, finer.toSec, finer.lanes)
    }

    private func readLanesSoon() {
        lanesTask?.cancel()
        guard let data, !data.lanes.isEmpty else { return }
        let span = Double(timeline.spanUs) / 1_000_000, from = Double(timeline.startUs) / 1_000_000
        guard span < (data.movie.toSec - data.movie.fromSec) / 2 else { return finer = nil }
        lanesTask = Task { [weak self, backend] in
            try? await Task.sleep(for: .milliseconds(200))
            guard !Task.isCancelled else { return }
            // One view more at each side, so that a small pan needs no new answer. Without one, the coarse curve stays.
            guard let part = try? await backend.lanes(data.id, from: max(0, from - span), to: from + 2 * span), !Task.isCancelled else { return }
            if self?.chosen == data.id { self?.finer = part }
        }
    }

    // MARK: - Actions

    var run: ReadoutData.Run? { chosen.flatMap { runs[$0] } }
    var isRunning: Bool { run?.state == .running }

    private func heard(_ run: ReadoutData.Run) {
        runs[run.analysis] = run
        guard run.state != .running else { return }
        if run.state == .failed, run.analysis == chosen {
            problem = .unexpected(run.message, outcome: run.kind == .run ? "The video could not be measured" : "The model wrote nothing",
                                  action: run.kind == .run ? "measuring a video" : "asking a model", area: "readout")
        }
        readSoon(run.analysis)
    }

    func begin(_ kind: ReadoutData.Run.Kind, speakers: Int? = nil) async {
        guard let id = chosen, !isRunning else { return }
        problem = nil
        let isFirst = kind == .run && data?.isMeasured == false
        let speakers = speakers ?? (isFirst && people > 0 ? people : nil)
        await act(kind == .run ? "The measurement did not start" : "The model was not asked", "starting a run") { [self] in
            runs[id] = try await backend.begin(kind, on: id, speakers: speakers)
        }
    }

    func stop() async {
        guard let id = chosen else { return }
        await act("The work was not stopped", "stopping a run") { [backend] in try await backend.stop(id) }
    }

    func add(_ files: [URL]) async {
        var last: String?, failed: FailureReport?
        for file in files {
            await act("\(file.lastPathComponent) was not added", "adding a video") { [backend] in last = try await backend.open(file.path) }
            failed = problem ?? failed
        }
        await readList()
        if let last { await choose(last) }
        problem = failed
    }

    func remove(_ analysis: ReadoutAnalysis) async {
        var isGone = false
        await act("\(analysis.name) was not removed", "removing a video") { [backend] in
            try await backend.remove(analysis.id)
            isGone = true
        }
        if isGone { await readAll() }
    }

    func isRunning(_ analysis: String) -> Bool { runs[analysis]?.state == .running }

    func answer(_ question: String, _ answer: String, of moment: ReadoutData.Moment) async {
        guard let id = chosen else { return }
        await act("The answer was not saved", "answering a question") { [backend] in try await backend.answer(question, answer, voice: moment.voice, in: id) }
    }

    func agreeWithAnswers(of moment: ReadoutData.Moment) async {
        guard let id = chosen else { return }
        await act("The answers were not saved", "agreeing with a model") { [backend] in try await backend.agreeWithAnswers(of: moment.voice, in: id) }
    }

    func agree(_ agreed: Bool, with mark: String) async {
        guard let id = chosen else { return }
        await act("Your word about the mark was not saved", "agreeing with a mark") { [backend] in try await backend.agree(agreed, with: mark, in: id) }
    }

    func name(_ voice: String, _ name: String) async {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let id = chosen, !name.isEmpty else { return }
        await act("The name was not saved", "naming a voice") { [backend] in try await backend.name(voice, name, in: id) }
    }

    func makeReport() async { await write("The report was not made", "making a report") { [backend] in try await backend.report($0) } }
    func makeJudgeFile() async { await write("The file was not written", "writing the judge file") { [backend] in [try await backend.judgeFile($0)] } }

    /// It opens in the editor of the recorder, where a person changes it and makes a movie of it.
    func makeFilm() async {
        await write("The film was not made", "making the film") { [self] id in
            let film = try await backend.film(id)
            guard chosen == id else { return [] }
            keptFilm = film.kept != nil
            openEditor(film.edit) { [weak self] error in
                self?.problem = self?.report(error, "The editor did not open", "opening the film")
            }
            return [film.edit, film.kept].compactMap { $0 }
        }
    }

    private func write(_ outcome: String, _ action: String, _ files: @escaping (String) async throws -> [String]) async {
        guard let id = chosen, !isWriting else { return }
        (isWriting, keptFilm) = (true, false)
        defer { isWriting = false }
        await act(outcome, action) { [self] in
            let made = try await files(id)
            if chosen == id { written = made }
        }
    }

    func forgetProblem() { problem = nil }

    private func act(_ outcome: String, _ action: String, _ work: () async throws -> Void) async {
        do {
            try await work()
            problem = nil
        } catch { problem = report(error, outcome, action) }
    }

    private func report(_ error: Error, _ outcome: String, _ action: String) -> FailureReport {
        var report = FailureReport.unexpected(error.localizedDescription, outcome: outcome, action: action, area: "readout")
        if let refusal = error as? ToolsServiceLink.Refusal, !refusal.detail.isEmpty {
            HubPerf.log("readout: \(action): \(refusal.sentence) \(refusal.detail)")
            report.log = [report.log, refusal.detail].filter { !$0.isEmpty }.joined(separator: "\n")
        }
        return report
    }

    // MARK: - Pictures

    func pretend(run: ReadoutData.Run?) {
        guard let chosen else { return }
        runs[chosen] = run
    }

    func pretend(problem next: FailureReport?) { problem = next }
}
