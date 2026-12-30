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

    /// A service that can learn a voice from a recording that is sent to it. Off until a person turns it on.
    struct VoiceService: Decodable, Equatable, Identifiable {
        let provider: String
        let title: String
        /// Where the recording goes.
        let site: String
        let on: Bool
        /// Why it cannot be used now, such as an account that is missing.
        let why: String?
        /// The file with his choice cannot be read, so nobody knows it. It counts as off.
        var unread: Bool? = nil
        var id: String { provider }
    }

    let rows: [Row]
    let spend: Spend
    var voiceServices: [VoiceService]?

    /// Those that a person can turn on or off here: with an account on this Mac, or on already. One whose choice cannot be read
    /// stays and says so.
    var offeredVoiceServices: [VoiceService] { (voiceServices ?? []).filter { $0.on || $0.why == nil || $0.unread == true } }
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

    /// "4.5 GB", "380 MB", as the Finder counts. Nobody clears a disk by the second digit after the point.
    static func size(_ bytes: Double) -> String {
        if bytes >= 1e9 { return String(format: "%.1f GB", locale: Locale(identifier: "en_US"), bytes / 1e9) }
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

    enum WhoVoiceService: ClipsMethod {
        static let name = "who.voiceService"
        struct Params: Encodable { let provider: String; let on: Bool }
        typealias Result = ClipsWho
    }

    enum DiskGet: ClipsMethod {
        static let name = "disk.get"
        struct Params: Encodable {}
        typealias Result = ClipsDisk
    }
}
