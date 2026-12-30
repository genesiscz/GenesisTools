import Foundation
import Observation

/// The words of a whole recording, and the reading that finds the stories in them. It starts only after a person's click.
@MainActor
@Observable
final class ReadingModel {
    /// What the page says about it.
    enum State: Equatable {
        /// Nobody wrote his words down, or this service cannot read.
        case nothing
        case asking
        /// A person may start it, and it uses this account.
        case offer(account: String)
        /// Nobody may read yet, and why.
        case needs(String)
        /// nil until the service has named its job.
        case reads(ClipsJob?)
        case isDone
        case failed(ClipsFailure)
        /// Nobody wrote his words down, and this Mac can, in about `workSec` seconds of work.
        case unwritten(workSec: Double)
        /// This Mac writes them down; nil until the service has named its job.
        case writes(ClipsJob?)
        case writeFailed(ClipsFailure)
        /// What writing the words down would take could not be asked.
        case planFailed(ClipsFailure)
    }

    private let vod: String
    private let backend: ClipsBackend
    private(set) var answer: ClipsReading?
    private(set) var state = State.nothing
    @ObservationIgnored private var isAsked = false

    init(vod: String, backend: ClipsBackend) {
        self.vod = vod
        self.backend = backend
    }

    /// Asked once for a page, because the service reads the words of a whole evening for it. A missing account is asked for
    /// again, because a person chooses it in the settings and comes back.
    func ask() async {
        guard backend.methods.contains(ClipsAPI.ReadRecording.name) else { return }
        if isAsked { guard case .needs = state else { return } }
        isAsked = true
        let span = HubPerf.begin("clips.reading.ask", vod, awaits: true)
        defer { span.end() }
        if answer == nil { state = .asking }
        do {
            let read = try await backend.call(ClipsAPI.ReadRecording.self, .init(vodId: vod))
            // His click was quicker than this answer, or news of the job that writes the words.
            if case .reads = state { return }
            if case .writes = state { return }
            take(read)
            if read.words.from == nil, read.job?.isOpen != true { await askToWrite() }
        } catch {
            // Without an answer the page is as it was before there was a reader.
            if answer == nil { state = .nothing }
        }
    }

    /// The key of a question that failed.
    func askPlanAgain() {
        guard case .planFailed = state else { return }
        HubMainBusy.measure("clips.reading.plan")
        Task { await askToWrite() }
    }

    /// What writing the words down would take. A service that refuses (a video of YouTube) leaves the page as it was;
    /// any other failure is said, with a key that asks again.
    private func askToWrite() async {
        guard backend.methods.contains(ClipsAPI.TranscribeRecording.name) else { return }
        let plan: ClipsAPI.TranscribeRecording.Result
        do {
            plan = try await backend.call(ClipsAPI.TranscribeRecording.self, .init(vodId: vod))
        } catch {
            if case .writes = state { return }
            let failure = ClipsService.failure(error, of: ClipsAPI.TranscribeRecording.name)
            // -32002: the service says that it does not write this recording down.
            state = failure.code == -32002 ? .nothing : .planFailed(failure)
            return
        }
        guard plan.status == .confirm, let workSec = plan.workSec else {
            if case .planFailed = state { state = .nothing }
            return
        }
        // A job that runs already (the page was closed and opened again) shows as it runs, not as a key.
        let jobs = (try? await backend.call(ClipsAPI.Jobs.self, .init()).jobs) ?? []
        if case .writes = state { return }
        if let running = jobs.first(where: { $0.isOpen && $0.kind == ClipsAPI.TranscribeRecording.name && $0.target.vodId == vod }) {
            state = .writes(running)
        } else {
            state = .unwritten(workSec: workSec)
        }
    }

    /// Only the key that stands beside the minutes calls this: the press is the yes.
    func write() {
        if case .writes = state { return }
        HubMainBusy.measure("clips.reading.write")
        state = .writes(nil)
        Task {
            do {
                let span = HubPerf.begin("clips.reading.write", vod, awaits: true)
                defer { span.end() }
                let answer = try await backend.call(ClipsAPI.TranscribeRecording.self, .init(vodId: vod, confirmed: true))
                // News of the job may have moved the page on already.
                guard case .writes = state else { return }
                if let job = answer.job, job.isOpen {
                    state = .writes(job)
                } else {
                    isAsked = false
                    state = .asking
                    await ask()
                }
            } catch { state = .writeFailed(ClipsService.failure(error, of: ClipsAPI.TranscribeRecording.name)) }
        }
    }

    /// Only the key that names the account and the price calls this.
    func start() {
        if case .reads = state { return }
        HubMainBusy.measure("clips.reading.start")
        state = .reads(nil)
        Task {
            do {
                let span = HubPerf.begin("clips.reading.start", vod, awaits: true)
                defer { span.end() }
                take(try await backend.call(ClipsAPI.ReadRecording.self, .init(vodId: vod, confirmed: true)))
            } catch { state = .failed(ClipsService.failure(error, of: ClipsAPI.ReadRecording.name)) }
        }
    }

    /// The reading as the service tells it. True when it is over and the moments have to be read again.
    func hear(_ job: ClipsJob) -> Bool {
        if job.kind == ClipsAPI.TranscribeRecording.name, job.target.vodId == vod { return hearWriting(job) }
        guard job.kind == ClipsAPI.ReadRecording.name, job.target.vodId == vod else { return false }
        if job.isOpen {
            state = .reads(job)
            return false
        }
        isAsked = false
        if job.state == .failed {
            let told = PlainWords.failed(job)
            state = .failed(ClipsFailure(sentence: told.sentence, detail: told.detail ?? ""))
            isAsked = true
            return false
        }
        state = .asking
        return true
    }

    /// True when the words are there now, or the job was stopped: the page asks again what it can offer.
    private func hearWriting(_ job: ClipsJob) -> Bool {
        if job.isOpen {
            state = .writes(job)
            return false
        }
        if job.state == .failed {
            let told = PlainWords.failed(job)
            state = .writeFailed(ClipsFailure(sentence: told.sentence, detail: told.detail ?? ""))
            isAsked = true
            return false
        }
        isAsked = false
        state = .asking
        return true
    }

    private func take(_ read: ClipsReading) {
        answer = read
        if let job = read.job, job.isOpen { return state = .reads(job) }
        guard read.words.from != nil, let plan = read.plan else { return state = .nothing }
        state = plan.isDone ? .isDone : plan.account.map { .offer(account: $0) } ?? .needs(plan.needs ?? "Nobody is chosen for it.")
    }
}

/// How long a look at his voice, his face or the game would take, and the yes of a person.
@MainActor
@Observable
final class MeasureModel {
    enum Group: String, CaseIterable, Identifiable {
        case voice, faces, game
        var id: String { rawValue }
    }

    private let vod: String
    private let backend: ClipsBackend
    /// The sheet with the question.
    var isOpen = false { didSet { if isOpen, !oldValue { ask() } } }
    private(set) var groups: Set<Group> = [.voice]
    /// "about 7 min and 300 MB to load"
    private(set) var plan: String?
    private(set) var failure: ClipsFailure?
    @ObservationIgnored private var turn = 0

    init(vod: String, backend: ClipsBackend) {
        self.vod = vod
        self.backend = backend
    }

    /// In the order of the page, so that the same choice is the same call.
    var names: [String] { Group.allCases.filter(groups.contains).map(\.rawValue) }

    func toggle(_ group: Group) {
        if groups.contains(group) { groups.remove(group) } else { groups.insert(group) }
        ask()
    }

    private func ask() {
        turn += 1
        (plan, failure) = (nil, nil)
        guard !groups.isEmpty else { return }
        let own = turn
        Task {
            do {
                let span = HubPerf.begin("clips.recording.measurePlan", vod, awaits: true)
                defer { span.end() }
                let say = try await backend.call(ClipsAPI.Measure.self, .init(vodId: vod, groups: names, planOnly: true)).plan.say
                if own == turn { plan = say }
            } catch {
                if own == turn { failure = ClipsService.failure(error, of: ClipsAPI.Measure.name) }
            }
        }
    }
}
