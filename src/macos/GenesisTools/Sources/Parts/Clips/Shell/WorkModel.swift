import Foundation
import Observation

/// The panel "At work": it reads the list only while it is open.
@MainActor
@Observable
final class WorkModel {
    private let backend: ClipsBackend
    private let jobs: () -> [ClipsJob]
    private(set) var list: ClipsLoad<ClipsWorkList> = .idle
    @ObservationIgnored private var turn = 0
    /// Says a failed key where a person looks.
    @ObservationIgnored var tell: (ClipsFailure) -> Void = { _ in }

    init(backend: ClipsBackend, jobs: @escaping () -> [ClipsJob]) {
        self.backend = backend
        self.jobs = jobs
    }

    func can(_ method: String) -> Bool { backend.methods.contains(method) }

    func read() async {
        let span = HubPerf.begin("clips.work.read", awaits: true)
        defer { span.end() }
        turn += 1
        let own = turn
        if list.value == nil { list = .loading }
        do {
            let read = can(ClipsAPI.WorkList.name) ? try await backend.call(ClipsAPI.WorkList.self, .init()) : Self.list(of: jobs())
            if own == turn { list = .loaded(read) }
        } catch {
            if own == turn, list.value == nil { list = .failed(ClipsService.failure(error, of: ClipsAPI.WorkList.name)) }
        }
    }

    /// A service without the list still says its open jobs.
    static func list(of jobs: [ClipsJob]) -> ClipsWorkList {
        ClipsWorkList(paused: false, program: nil, rows: jobs.map {
            .init(job: $0, by: .init(kind: "person", name: nil), first: false, idle: false, step: nil, waits: nil, leftSec: nil, stuck: nil, detail: nil)
        }, asks: [])
    }

    func stop(_ job: ClipsJob) { act("job.cancel") { [backend] in _ = try await backend.call(ClipsAPI.CancelJob.self, .init(jobId: job.id)) } }
    func first(_ job: ClipsJob) { act("job.first") { [backend] in _ = try await backend.call(ClipsAPI.JobFirst.self, .init(jobId: job.id)) } }
    func again(_ job: ClipsJob) { act("job.again") { [backend] in _ = try await backend.call(ClipsAPI.JobAgain.self, .init(jobId: job.id)) } }
    /// The press was heard and the service has not answered yet. What it reached stands in the list, not here.
    private(set) var isAsking = false

    func pause(_ paused: Bool) {
        isAsking = true
        act("queue.pause") { [backend] in _ = try await backend.call(ClipsAPI.PauseQueue.self, .init(paused: paused)) }
    }

    private func act(_ method: String, _ call: @escaping () async throws -> Void) {
        HubMainBusy.measure("clips.work.act")
        Task {
            do {
                let span = HubPerf.begin("clips.work.act", method, awaits: true)
                defer { span.end() }
                try await call()
            } catch { tell(ClipsService.failure(error, of: method)) }
            await read()
            isAsking = false
        }
    }
}

extension ShellModel {
    /// What waits while all work is stopped, as a sentence; nil while nothing is held.
    var heldWords: String? {
        guard activity.paused, activity.waiting > 0 else { return nil }
        let queued = work.jobs.filter { $0.state == .queued }, clips = Set(queued.compactMap(\.target.clipId))
        let areClips = !queued.isEmpty && queued.allSatisfy { $0.target.clipId != nil }, count = areClips ? clips.count : max(activity.waiting, queued.count)
        return "\(Plural.count(count, areClips ? "clip" : "thing")) \(count == 1 ? "waits" : "wait"), because you stopped all work."
    }

    /// The line at the foot of the list, which leads to the work. Who wants no Snip still sees it while something runs or waits.
    var showsWorkLine: Bool { choices.snip != .never || activity.running + activity.waiting + activity.needsYou > 0 }
}
