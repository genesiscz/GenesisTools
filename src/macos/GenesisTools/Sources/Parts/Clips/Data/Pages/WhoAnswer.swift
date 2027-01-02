import Foundation

/// Who does each kind of work: the Swift mirror of areas/settings/protocol.ts.
struct ClipsWho: Decodable, Equatable {
    struct Choice: Decodable, Equatable, Identifiable {
        enum Costs: String, Decodable { case free, plan, money }
        /// Goes back to the service as it is.
        let id: String
        let title: String
        /// The account in GenesisTools; nil for this Mac.
        let account: String?
        let costs: Costs
        /// "free", "in your plan", "$0.10 for a second"
        let price: String
        /// What comes with it: a voice that must not be published.
        let note: String?

        /// "Claude Sonnet 5.6, work"
        var name: String { [title, account].compactMap { $0 }.joined(separator: ", ") }
    }

    struct Row: Decodable, Equatable, Identifiable {
        let job: String
        /// nil: nobody does it.
        let now: Choice?
        let why: String?
        let choices: [Choice]
        let mayBeNobody: Bool
        var id: String { job }
        /// One choice or none: there is nothing to choose, so there is no menu.
        var isOpen: Bool { choices.count + (mayBeNobody ? 1 : 0) > 1 }
    }

    struct Spend: Decodable, Equatable {
        let limitUsd: Double
        let usedUsd: Double
        /// When a person set the limit; nil when nobody ever did.
        let since: String?
    }

    let rows: [Row]
    let spend: Spend
}

/// What the clips take on this Mac.
struct ClipsDisk: Decodable, Equatable {
    struct Part: Decodable, Equatable { let count: Int; let bytes: Double; let folders: [String] }

    struct Row: Decodable, Equatable, Identifiable {
        /// nil: clips and recordings of nobody.
        let streamer: String?
        let name: String?
        let bytes: Double
        let clips: Part
        let recordings: Part
        let proofs: Part
        var id: String { streamer ?? "" }
    }

    /// The largest first.
    let streamers: [Row]
    let other: Part
    let bytes: Double
    let freeBytes: Double
    let folder: String
    /// Nil from a service before it could remove old movies.
    var oldMovies: OldMovies? = nil

    struct OldMovies: Decodable, Equatable {
        let on: Bool
        let count: Int
        let bytes: Double
        let dropDays: Int
        let outDays: Int

        /// What the switch does, and what it would free now.
        var says: String {
            let movies = count == 1 ? "1 movie" : "\(count) movies"
            let go = on ? "\(count == 1 ? "goes" : "go") in the next run and \(count == 1 ? "frees" : "free")" : "would go now and free"
            let now = count == 0 ? "No movie is old enough now." : "\(movies) \(go) \(ClipsDisk.size(bytes))."
            return "Dropped clips lose their movie after \(dropDays) days, clips that are out after \(outDays). The edit, the words and the finished video stay, and only a movie goes that its site keeps, so it can be loaded again. \(now)"
        }
    }

    /// "4.5 GB", "380 MB", as the Finder counts. Nobody clears a disk by the second digit after the point.
    static func size(_ bytes: Double) -> String {
        if bytes >= 1e9 { return String(format: bytes >= 1e11 ? "%.0f GB" : "%.1f GB", locale: Locale(identifier: "en_US"), bytes / 1e9) }
        return bytes >= 1e6 ? "\(Int((bytes / 1e6).rounded())) MB" : "under 1 MB"
    }
}

extension ClipsAPI {
    enum WhoGet: ClipsMethod {
        static let name = "who.get"
        struct Params: Encodable {}
        typealias Result = ClipsWho
    }

    /// "choice" is written as null when nobody shall do it.
    enum WhoSet: ClipsMethod {
        static let name = "who.set"
        struct Params: Encodable {
            let job: String
            let choice: String?
            /// A person saw the price.
            var confirmed: Bool?

            private enum Keys: String, CodingKey { case job, choice, confirmed }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(job, forKey: .job)
                try fields.encode(choice, forKey: .choice)
                try fields.encodeIfPresent(confirmed, forKey: .confirmed)
            }
        }
        typealias Result = ClipsWho
    }

    enum WhoLimit: ClipsMethod {
        static let name = "who.limit"
        struct Params: Encodable { let usd: Double; let confirmed: Bool }
        typealias Result = ClipsWho
    }

    enum DiskGet: ClipsMethod {
        static let name = "disk.get"
        struct Params: Encodable {}
        typealias Result = ClipsDisk
    }
    enum DiskClean: ClipsMethod {
        static let name = "disk.clean"
        struct Params: Encodable { let on: Bool }
        typealias Result = ClipsDisk.OldMovies
    }
}
