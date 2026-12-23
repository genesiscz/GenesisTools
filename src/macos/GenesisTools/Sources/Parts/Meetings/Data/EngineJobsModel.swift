import Foundation
import GenesisToolsHost
import Observation

/// The engine's jobs of every meeting, as the window shows them: the strip of the open meeting, the toolbar's list, the
/// mark on a library row and the gates all read this one model. `jobs.list` fills it once, `job.changed` keeps it, and
/// nothing polls. A service of an older version has no jobs: then nothing of this shows.
@Observable
@MainActor
final class EngineJobsModel {
    /// What the toolbar item says. A stored value, so a step of a run redraws only what shows the step.
    struct Summary: Equatable {
        var active = 0
        /// The failed runs nobody has seen yet.
        var failed = 0
        var running = false
        /// The last read of the list failed: the item stays, because its list holds the reason and Try again.
        var unread = false
        var isEmpty: Bool { active == 0 && failed == 0 && !unread }
    }

    @ObservationIgnored private weak var window: MeetingsWindowModel?
    /// Every job this window knows, the newest first.
    private(set) var all: [EngineJob] = []
    private(set) var summary = Summary()
    /// The meetings with an active job, for the mark on their library rows.
    private(set) var activeMeetings: Set<String> = []
    /// False when the connected service does not know the engine's jobs.
    private(set) var isSupported = true
    /// Why the last read of the list failed; the jobs that were read stay.
    private(set) var failure: MeetingsCLI.Failure?
    /// The jobs being cancelled and the meetings whose run is being asked for: their buttons wait.
    private(set) var cancelling: Set<String> = []
    private(set) var starting: Set<String> = []
    /// The log sheet that is open.
    var openLog: EngineLogModel?
    /// The toolbar's list is open. Its item stays while it is, and a failure counts as seen once it was read there.
    var isListOpen = false {
        didSet { if oldValue, !isListOpen { markFailuresSeen() } }
    }
    var showsToolbarItem: Bool { !summary.isEmpty || isListOpen }

    /// The finished runs whose strip was closed, and the failed ones that were seen. They outlive the window, so a
    /// closed result does not come back tomorrow.
    private var closed: [String]
    private var seen: [String]
    static let closedKey = "meetings.jobs.closed"
    static let seenKey = "meetings.jobs.seen"
    static let remembered = 300

    @ObservationIgnored private var read: Task<Void, Never>?
    @ObservationIgnored private var duringRead: [String: EngineJob] = [:]

    init(window: MeetingsWindowModel) {
        self.window = window
        closed = window.defaults.stringArray(forKey: Self.closedKey) ?? []
        seen = window.defaults.stringArray(forKey: Self.seenKey) ?? []
    }

    private var service: MeetingsService? { window?.service }

    // MARK: Reading

    func load() {
        read?.cancel()
        duringRead.removeAll()
        let service = service
        read = Task {
            if let service, await !service.answers(MeetingsAPI.JobsList.name) {
                guard !Task.isCancelled else { return }
                // This service never says that a run ended, so a run known from before would block the meeting for good.
                isSupported = false
                failure = nil
                duringRead.removeAll()
                show([])
                read = nil
                return
            }
            do {
                let listed = try await MeetingsRead.service(MeetingsAPI.JobsList.self, .init(), orRun: ["jobs", "list", "--json"])
                    .run(service: service)
                guard !Task.isCancelled else { return }
                // An event after the read started is newer than the answer.
                let ids = Set(listed.map(\.id))
                let heard = duringRead.values.filter { !ids.contains($0.id) }
                failure = nil
                if !isSupported { isSupported = true }
                show(listed.map { duringRead[$0.id] ?? $0 } + heard)
            } catch {
                guard !Task.isCancelled else { return }
                failure = asFailure(error)
                summarize()
                HubPerf.log("meetings.jobs: the list did not load (\(asFailure(error).sentence))")
            }
            duringRead.removeAll()
            read = nil
        }
    }

    func receive(_ signal: MeetingsServiceSignal) {
        switch signal {
        case .resumed:
            load()
            openLog?.refresh()
        case .event(.engineJob(let job)): receive(job)
        case .event, .lost: break
        }
    }

    func receive(_ job: EngineJob) {
        if read != nil { duringRead[job.id] = job }
        if !isSupported { isSupported = true }
        var next = all
        if let index = next.firstIndex(where: { $0.id == job.id }) { next[index] = job } else { next.append(job) }
        show(next)
        openLog?.receive(job)
    }

    /// The list as it was read or as an event changed it.
    func show(_ jobs: [EngineJob]) {
        let sorted = jobs.sorted { $0.queuedAt > $1.queuedAt }
        if all != sorted { all = sorted }
        summarize()
    }

    private func summarize() {
        let active = all.filter(\.isActive)
        let next = Summary(active: active.count, failed: unseenFailures.count, running: active.contains { $0.phase == .running },
                           unread: failure != nil)
        if summary != next { summary = next }
        let meetings = Set(active.map(\.meeting))
        if activeMeetings != meetings { activeMeetings = meetings }
    }

    // MARK: Questions of the views

    /// The runs of a meeting, the newest first.
    func jobs(of meeting: String) -> [EngineJob] { all.filter { $0.meeting == meeting } }

    /// The newest run of a meeting.
    func newest(of meeting: String) -> EngineJob? { all.first { $0.meeting == meeting } }

    /// The run the meeting's strip shows: an active one, or how the newest one ended until it is closed. With the
    /// setting off, a good end shows nothing; a failure always shows.
    func strip(of meeting: String, showsResult: Bool) -> EngineJob? {
        guard let job = newest(of: meeting) else { return nil }
        if job.isActive { return job }
        if closed.contains(job.id) { return nil }
        return showsResult || job.phase == .failed ? job : nil
    }

    /// The job that writes this meeting's guesses now, so a command that writes the same items must wait. The service
    /// refuses only while a run writes: a job that still waits blocks nothing.
    func blocking(_ meeting: String) -> EngineJob? {
        all.first { $0.meeting == meeting && $0.phase == .running }
    }

    /// The active jobs, the running one first, and the last ones that ended.
    var active: [EngineJob] {
        let active = all.filter(\.isActive)
        return active.filter { $0.phase == .running } + active.filter { $0.phase != .running }
    }

    static let recentCount = 12
    var recent: [EngineJob] {
        Array(all.lazy.filter { !$0.isActive }.sorted { $0.lastMoment > $1.lastMoment }.prefix(Self.recentCount))
    }

    /// The failed runs nobody saw and no later run of their meeting replaced.
    private var unseenFailures: [EngineJob] {
        var newest: Set<String> = []
        return all.filter { newest.insert($0.meeting).inserted && $0.phase == .failed && !seen.contains($0.id) }
    }

    func title(of job: EngineJob) -> String {
        window?.meeting(job.meeting)?.displayTitle ?? "Meeting \(job.meeting)"
    }

    // MARK: Actions

    /// Closes the strip of a run that ended.
    func close(_ job: EngineJob) {
        remember(job.id, in: \.closed, key: Self.closedKey)
        markSeen([job])
    }

    /// The failures the reader saw leave the toolbar's count.
    func markSeen(_ jobs: [EngineJob]) {
        for job in jobs where job.phase == .failed { remember(job.id, in: \.seen, key: Self.seenKey) }
        summarize()
    }

    func markFailuresSeen() { markSeen(unseenFailures) }

    private func remember(_ id: String, in list: ReferenceWritableKeyPath<EngineJobsModel, [String]>, key: String) {
        guard !self[keyPath: list].contains(id) else { return }
        self[keyPath: list] = Array(([id] + self[keyPath: list]).prefix(Self.remembered))
        window?.defaults.set(self[keyPath: list], forKey: key)
    }

    /// Asks for a run on a meeting ("Let the engine guess", "Try again"). The service answers the job it already has
    /// when one is active.
    func start(_ meeting: String) {
        guard starting.insert(meeting).inserted else { return }
        Task {
            defer { starting.remove(meeting) }
            do {
                receive(try await MeetingsService.write(MeetingsAPI.JobsStart.self, .init(meeting: meeting), service: service,
                                                        orRun: ["jobs", "start", meeting, "--json"]))
            } catch {
                window?.notices.push(.meetingsFailure(error) { [weak self] in self?.start(meeting) })
            }
        }
    }

    func cancel(_ job: EngineJob) {
        guard job.isActive, cancelling.insert(job.id).inserted else { return }
        Task {
            defer { cancelling.remove(job.id) }
            do {
                if let ended = try await MeetingsService.write(MeetingsAPI.JobsCancel.self, .init(id: job.id), service: service,
                                                               orRun: ["jobs", "cancel", job.id, "--json"]) {
                    receive(ended)
                } else {
                    window?.notices.push(StackedNotice(text: "This run is no longer in the engine's list."))
                    load()
                }
            } catch {
                window?.notices.push(.meetingsFailure(error) { [weak self] in self?.cancel(job) })
            }
        }
    }

    // MARK: The log

    /// Opens the log of a run, or of the meeting's newest one: the lines, and the model calls of the meeting.
    func showLog(meeting: String, job: String? = nil) {
        let log = EngineLogModel(meeting: meeting, job: job ?? newest(of: meeting)?.id, service: service)
        log.isVisible = { [weak window] in window?.windowVisible ?? true }
        openLog = log
        log.refresh()
    }

    /// The window is on screen again: the open log reads what it missed, and a failure that the open meeting's strip
    /// shows is seen now.
    func windowShown() {
        openLog?.refreshIfStale()
        guard let window, let meeting = window.detail?.id,
              let job = strip(of: meeting, showsResult: MeetingsPreferences.Panes.engineResult.value(window.defaults)) else { return }
        markSeen([job])
    }

    // MARK: Gates

    /// Why a command that writes the meeting's items cannot run now, in one sentence.
    static let gateText = "The engine writes the guesses of this meeting now, so this must wait until it is done."

    /// A `job-running` refusal as a notice with its way out: the reason and "Show Progress". Nil for every other error.
    /// The service's own message names a terminal command, so the notice says it in the window's words.
    func gateNotice(_ error: Error, meeting: String) -> StackedNotice? {
        guard let failure = error as? MeetingsCLI.Failure, failure.code == EngineJobRefusal.code else { return nil }
        let job = failure.decodeData(EngineJobRefusal.self)?.job
        if let job { receive(job) }
        return gateNotice(meeting: meeting, job: job)
    }

    func gateNotice(for job: EngineJob) -> StackedNotice { gateNotice(meeting: job.meeting, job: job) }

    private func gateNotice(meeting: String, job: EngineJob?) -> StackedNotice {
        StackedNotice(text: Self.gateText, detail: job?.sentence, actions: [
            StackedNotice.Action("Show Progress", symbol: "text.alignleft") { [weak self] _ in self?.showLog(meeting: meeting, job: job?.id) },
        ])
    }
}

/// The log of one run and the model calls of its meeting. A change of the run reads only the new lines; while the
/// window is hidden nothing reads, and the first look after that reads what was missed.
@Observable
@MainActor
final class EngineLogModel: Identifiable {
    let id = UUID()
    let meeting: String
    /// The run whose lines show; nil for a meeting the engine never ran on, which can still have model calls.
    private(set) var job: String?
    private(set) var lines: Loadable<[EngineJobLine]> = .idle
    private(set) var calls: Loadable<MeetingsAPI.ModelsCalls.Result> = .idle
    /// The whole texts of the calls that were opened, by call id.
    private(set) var texts: [String: Loadable<EngineModelCall>] = [:]
    /// The one call that is open.
    private(set) var openCall: String?

    @ObservationIgnored var isVisible: () -> Bool = { true }
    @ObservationIgnored private let service: MeetingsService?
    @ObservationIgnored private var linesRead: Task<Void, Never>?
    @ObservationIgnored private var callsRead: Task<Void, Never>?
    @ObservationIgnored private var textReads: [String: Task<Void, Never>] = [:]
    /// A change came while a read ran or while the window was hidden.
    @ObservationIgnored private var isStale = false
    @ObservationIgnored private var knownCalls: [String]?
    @ObservationIgnored private var knownState: String?

    init(meeting: String, job: String?, service: MeetingsService?) {
        self.meeting = meeting
        self.job = job
        self.service = service
    }

    /// The log as one text, for Copy and for a selection over many lines.
    static func text(_ lines: [EngineJobLine]) -> String {
        lines.map { "\(MeetingsFormat.clockTime($0.at))  \($0.text)" }.joined(separator: "\n")
    }

    func pick(job: String) {
        guard self.job != job else { return }
        linesRead?.cancel()
        linesRead = nil
        self.job = job
        lines = .idle
        readLines()
    }

    func refresh() {
        readLines()
        readCalls()
    }

    func refreshIfStale() {
        guard isStale else { return }
        isStale = false
        refresh()
    }

    /// A step, a wait or an end of the run: its new lines, and the calls when the run made one or ended.
    func receive(_ change: EngineJob) {
        guard change.id == job else { return }
        guard isVisible() else {
            isStale = true
            return
        }
        readLines()
        if change.calls != knownCalls || change.state != knownState {
            knownCalls = change.calls
            knownState = change.state
            readCalls()
        }
    }

    func readLines() {
        guard let job else { return }
        guard linesRead == nil else {
            isStale = true
            return
        }
        let shown = lines.value ?? []
        if lines.value == nil { lines = .loading(previous: nil) }
        let after = shown.last?.n ?? 0
        linesRead = Task {
            do {
                let new = try await MeetingsRead.service(MeetingsAPI.JobsLog.self, .init(id: job, after: after),
                                                         orRun: ["jobs", "log", job, "--after", String(after), "--json"]).run(service: service)
                guard !Task.isCancelled else { return }
                let next = shown + new.filter { $0.n > after }
                if lines != .loaded(next) { lines = .loaded(next) }
            } catch {
                guard !Task.isCancelled else { return }
                lines = .failed(asFailure(error), previous: lines.value)
            }
            linesRead = nil
            if isStale, isVisible() {
                isStale = false
                readLines()
            }
        }
    }

    func readCalls() {
        callsRead?.cancel()
        calls = .loading(previous: calls.value)
        callsRead = Task {
            do {
                let next = try await MeetingsRead.service(MeetingsAPI.ModelsCalls.self, .init(meeting: meeting),
                                                          orRun: ["models", "calls", meeting, "--json"]).run(service: service)
                guard !Task.isCancelled else { return }
                calls = .loaded(next)
                refreshOpenCall(next.calls)
            } catch {
                guard !Task.isCancelled else { return }
                calls = .failed(asFailure(error), previous: calls.value)
            }
        }
    }

    /// Opens a call with its whole texts, or folds it again.
    func toggle(_ call: String) {
        openCall = openCall == call ? nil : call
        if openCall == call { readTexts(call) }
    }

    /// The texts of a call that ended never change. Those of a started call lack the answer, so they are read again.
    func readTexts(_ call: String) {
        if case .loaded(let whole) = texts[call], !whole.isStarted { return }
        textReads[call]?.cancel()
        texts[call] = .loading(previous: texts[call]?.value)
        textReads[call] = Task {
            do {
                let whole = try await MeetingsRead.service(MeetingsAPI.ModelsCall.self, .init(meeting: meeting, id: call),
                                                           orRun: ["models", "call", meeting, call, "--json"]).run(service: service)
                guard !Task.isCancelled else { return }
                texts[call] = .loaded(whole)
            } catch {
                guard !Task.isCancelled else { return }
                texts[call] = .failed(asFailure(error), previous: texts[call]?.value)
            }
        }
    }

    /// The open call ended since its texts were read, so its answer is there now.
    private func refreshOpenCall(_ calls: [EngineModelCall]) {
        guard let openCall, texts[openCall]?.value?.isStarted == true,
              calls.first(where: { $0.id == openCall })?.isStarted == false else { return }
        readTexts(openCall)
    }

    /// A picture or a test shows this without a service.
    func show(lines: [EngineJobLine], calls: MeetingsAPI.ModelsCalls.Result, open: EngineModelCall? = nil) {
        self.lines = .loaded(lines)
        self.calls = .loaded(calls)
        if let open {
            openCall = open.id
            texts[open.id] = .loaded(open)
        }
    }
}
