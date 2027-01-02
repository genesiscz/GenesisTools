import Foundation

/// Everything the app does, in the order in which it runs: the Swift mirror of areas/job/protocol.ts.
struct ClipsWorkList: Decodable, Equatable {
    struct Wait: Decodable, Equatable { let code: String; let say: String; let until: String? }
    struct Step: Decodable, Equatable { let at: Int; let of: Int; let text: String }
    struct Actor: Decodable, Equatable {
        let kind: String
        let name: String?

        /// Who did it, when that was not he himself.
        var says: String? {
            switch kind {
            case "app": "By itself."
            case "agent": name.map { "By an agent, \($0.split(separator: "-").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " "))." } ?? "By an agent."
            default: nil
            }
        }
    }

    struct Row: Decodable, Equatable, Identifiable {
        let job: ClipsJob
        let by: Actor
        let first: Bool
        let idle: Bool
        let step: Step?
        let waits: Wait?
        let leftSec: Double?
        let stuck: String?
        let detail: String?
        var id: String { job.id }

        /// "Cuts out his head, clip 6 of 8", else why it waits, else what the site said.
        var says: String {
            if let stuck { return stuck }
            if let waits, job.state == .queued { return waits.say }
            if let step { return step.of > 0 ? "\(step.text), \(step.at) of \(step.of)" : step.text }
            return job.message ?? ""
        }

        /// The real share that is done: what the job counts, else its steps.
        var share: Double? { job.progress ?? step.map { Double(max(0, $0.at - 1)) / Double(max(1, $0.of)) } }
    }

    let paused: Bool
    /// After "Stop all", until the last program has ended.
    var stopping: Bool?
    /// Another program works with the whole Mac now.
    let program: String?
    let rows: [Row]
    let asks: [ClipsAsk]

    /// What "Stop all" has reached. The service says it, and never the press.
    enum Halt: Equatable { case going, stopping, stopped }
    var runs: [Row] { rows.filter { $0.job.state == .running } }
    var halt: Halt { !paused ? .going : stopping == true ? .stopping : .stopped }

    /// One sentence for the head of the panel; nil while the work goes on.
    var stopSays: String? {
        switch halt {
        case .going: return nil
        case .stopped: return "All work is stopped. What waits stays here until you go on."
        case .stopping:
            let posts = runs.filter(\.isOnItsWay), others = runs.filter { !$0.isOnItsWay }
            let ends = others.isEmpty ? nil : "Still ends: " + others.map(\.job.label).joined(separator: ", ") + "."
            let goes = posts.isEmpty ? nil : posts.map(\.job.label).joined(separator: ", ") + (posts.count == 1 ? " is on its way to the site and cannot be stopped any more." : " are on their way to the sites and cannot be stopped any more.")
            return (["Stopping…", ends, goes] as [String?]).compactMap { $0 }.joined(separator: " ")
        }
    }
}

extension ClipsWorkList.Row {
    /// A post that is being sent: the site has a part of it already, and nobody can take that back.
    var isOnItsWay: Bool { job.state == .running && ["post.start", "post.due"].contains(job.kind) }
}

extension ClipsAPI {
    enum WorkList: ClipsMethod {
        static let name = "work.list"
        typealias Params = None
        typealias Result = ClipsWorkList
    }

    struct JobRef: Encodable { let jobId: String }

    enum JobFirst: ClipsMethod {
        static let name = "job.first"
        typealias Params = JobRef
        typealias Result = JobAnswer
    }

    enum JobAgain: ClipsMethod {
        static let name = "job.again"
        typealias Params = JobRef
        typealias Result = JobAnswer
    }

    /// Stop all, and Go on.
    enum PauseQueue: ClipsMethod {
        static let name = "queue.pause"
        struct Params: Encodable { let paused: Bool }
        typealias Result = ClipsWork
    }
}
