import Foundation

// MARK: - The engine's jobs: the Swift mirror of `jobs.*` and `job.changed`
// (src/meetings/lib/engine-jobs/job.ts, src/meetings/lib/service/api.ts). States, triggers and wait codes stay plain
// text here, and the sentence for a person comes with the row: a state or a reason that a newer service adds shows its
// text and never breaks the decode.

/// One job of the engine: what it waits for, how far it is, and how it ended.
struct EngineJob: Decodable, Equatable, Identifiable {
    struct Wait: Decodable, Equatable {
        let code: String
        let text: String
    }

    struct Progress: Decodable, Equatable {
        /// The finished steps of `total`; `step` is the one that runs now, or what the job did last.
        let done: Int
        let total: Int
        let step: String
    }

    struct Outcome: Decodable, Equatable {
        let guesses: Int
        let questions: Int
        var mode: String?
        /// The word witness that ran beside the voices.
        var words: String?
        /// What was missing and what that cost, in the service's sentences.
        var notes: [String]?
    }

    enum Phase: Equatable { case waiting, running, done, cancelled, failed, other }

    let id: String
    let meeting: String
    let state: String
    let progress: Progress
    let queuedAt: String
    var kind: String?
    var project: String?
    var trigger: String?
    /// Why this meeting runs, in the service's words, when the trigger alone does not say it.
    var reason: String?
    var waitsFor: Wait?
    var startedAt: String?
    var endedAt: String?
    var result: Outcome?
    var error: String?
    /// The receipts of the model calls the run made.
    var calls: [String]?

    var phase: Phase {
        switch state {
        case "waiting", "queued": .waiting
        case "running": .running
        case "done": .done
        case "cancelled": .cancelled
        case "failed": .failed
        default: .other
        }
    }

    /// Whether the job still has work to do. A state this version does not know is active until the job has an end.
    var isActive: Bool {
        switch phase {
        case .waiting, .running: true
        case .done, .cancelled, .failed: false
        case .other: endedAt == nil
        }
    }

    /// The step that runs now, 1 for the first one.
    var stepNumber: Int { min(progress.done + 1, max(progress.total, 1)) }
    var fraction: Double {
        progress.total > 0 ? min(1, max(0, Double(progress.done) / Double(progress.total))) : 0
    }

    /// When the job last changed its place: its end, its start, or when it was asked for.
    var lastMoment: String { endedAt ?? startedAt ?? queuedAt }

    /// Where the job stands, in one sentence. The reason to wait and the reason of a failure are the service's words.
    var sentence: String {
        switch phase {
        case .waiting: waitsFor?.text ?? "It starts soon."
        case .running: "Step \(stepNumber) of \(progress.total): \(progress.step)"
        case .done: outcomeText
        case .cancelled: error ?? "Cancelled."
        case .failed: error ?? "No reason was saved."
        case .other: waitsFor?.text ?? error ?? (progress.step.isEmpty ? state : progress.step)
        }
    }

    /// "9 new guesses, 2 new questions".
    var outcomeText: String {
        let guesses = result?.guesses ?? 0, questions = result?.questions ?? 0
        if guesses == 0, questions == 0 { return "No new guesses or questions" }
        return "\(Plural.count(guesses, "new guess", "new guesses")), \(Plural.count(questions, "new question"))"
    }

    /// What the engine is doing with the meeting, as a strip's or a row's first words.
    var headline: String {
        switch phase {
        case .waiting: "The engine waits"
        case .running: "The engine works on this meeting"
        case .done: "The engine is done"
        case .cancelled: "The engine run was cancelled"
        case .failed: "The engine run failed"
        case .other: "Engine: \(state)"
        }
    }

    var notes: [String] { result?.notes ?? [] }
}

/// One line of a job's log. `n` counts from 1, and `jobs.log { after }` answers the lines behind that number.
struct EngineJobLine: Decodable, Equatable, Identifiable {
    let n: Int
    let at: String
    let text: String
    var id: Int { n }
}

/// The `data` of a `job-running` refusal: the job that writes the same items now.
struct EngineJobRefusal: Decodable, Equatable {
    static let code = "job-running"
    let job: EngineJob
}

extension MeetingsAPI {
    static let jobChanged = "job.changed"

    /// `jobs.list`: the engine's jobs, newest first.
    enum JobsList: MeetingsServiceMethod {
        static let name = "jobs.list"

        struct Params: Codable, Equatable {
            var meeting: String?
            var active: Bool?
        }

        typealias Result = [EngineJob]
    }

    /// `jobs.log`: the saved lines of a job behind line `after`.
    enum JobsLog: MeetingsServiceMethod {
        static let name = "jobs.log"

        struct Params: Codable, Equatable {
            var id: String
            var after: Int
        }

        typealias Result = [EngineJobLine]
    }

    /// `jobs.start`: asks for a run on a meeting; answers its active job when it has one.
    enum JobsStart: MeetingsServiceMethod {
        static let name = "jobs.start"

        struct Params: Codable, Equatable { var meeting: String }

        typealias Result = EngineJob
    }

    /// `jobs.cancel`: ends a job; nil when the queue no longer holds it.
    enum JobsCancel: MeetingsServiceMethod {
        static let name = "jobs.cancel"

        struct Params: Codable, Equatable { var id: String }

        typealias Result = EngineJob?
    }

    /// `jobs.settings`: when the engine runs by itself, in the row shape of `models.settings`.
    enum JobsSettings: MeetingsServiceMethod {
        static let name = "jobs.settings"
        typealias Params = EngineSettingsScope
        typealias Result = EngineSettingsReport
    }

    /// `jobs.set`: saves or clears one of them.
    enum JobsSet: MeetingsServiceMethod {
        static let name = "jobs.set"
        typealias Params = EngineSettingChange
        typealias Result = EngineSettingsReport
    }
}
