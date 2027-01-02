import Foundation

/// A place in a post's life with its keys: the Swift mirror of planRowSchema in src/clips/lib/publishers/post-place.ts.
struct ClipsPlanRow: Decodable, Equatable, Identifiable {
    enum Group: String, Decodable { case you, waits, moving, out, ended }

    let clipId: String
    let channelId: String
    let platform: String
    let at: String
    let state: String
    let group: Group
    let title: String
    let say: String?
    /// "mac": this Mac must be awake then. "site": the site has it.
    let keeper: String?
    let ai: Bool
    /// "paid", "own-brand", "none"; nil when nobody said it.
    var disclosure: String?
    /// When its link was sent to the programme that pays.
    var submittedAt: String?
    let url: String?
    /// Where he can look at it: its link, else the page of the account.
    var look: String?
    let usd: Double?
    let views: Int?
    let jobId: String?
    let stopped: Bool
    let acts: [String]

    var id: String { clipId + "/" + platform }
    var date: Date? { ClipsTime.date(at) }
}

/// A question that only a person can settle. An answer names the method of the thing that owns it.
struct ClipsAsk: Decodable, Equatable, Identifiable {
    struct Answer: Decodable, Equatable {
        let label: String
        let method: String
        let params: [String: ClipsJSON]
        /// What is true after it, for the message under the page.
        var done: String?
        /// The call that takes it back.
        var undo: Call?

        struct Call: Decodable, Equatable { let method: String; let params: [String: ClipsJSON] }

        /// Whom it is about.
        var streamer: String? { if case .text(let slug) = params["streamer"] { slug } else { nil } }
    }

    let key: String
    let text: String
    /// An address to look at before he answers.
    var look: String?
    let costs: String?
    let answers: [Answer]
    let about: About?
    var id: String { key }

    struct About: Decodable, Equatable { let streamer: String?; let vodId: String?; let clipId: String? }
}

/// What came in since the last look, and what goes out today.
struct ClipsToday: Decodable, Equatable {
    struct Stream: Decodable, Equatable, Identifiable {
        struct Peak: Decodable, Equatable {
            struct Emote: Decodable, Equatable { let name: String; let picture: String? }
            let atSec: Double
            let count: Int
            let emote: Emote?
        }

        struct Moment: Decodable, Equatable, Identifiable { let id: String; let atSec: Double; let say: String }

        let recordingId: String
        let title: String
        let streamer: String?
        let name: String
        let startedAt: String?
        let durationSec: Double
        let chat: [Double]?
        let sound: [Double]?
        let peaks: [Peak]
        let moments: [Moment]
        /// One sentence that a person must know about it: it goes away on Friday, the curve is old.
        let note: String?
        var clips: [ClipCard]
        var id: String { recordingId }

        /// Clips that a person gave as a folder: they were found by viewers and belong to no stream.
        var isFolder: Bool { recordingId.hasPrefix("folder-") }

        /// Clips that his viewers made have a row of their own; the rest stands on the night.
        var ofViewers: [ClipCard] { clips.filter { $0.origin == "viewers" } }
        var ofNight: [ClipCard] { isFolder ? [] : clips.filter { $0.isShown && $0.origin != "viewers" && $0.atSec != nil }.sorted { ($0.atSec ?? 0) < ($1.atSec ?? 0) } }
        /// Clips that are not made yet. They stand as a number in the head and never as large empty cards over the hill.
        var unmade: [ClipCard] { isFolder ? [] : clips.filter { !$0.isShown && $0.origin != "viewers" } }
        /// Without a second a clip has no place on the hill, so it stands in a row.
        var withoutHour: [ClipCard] { clips.filter { $0.isShown && $0.origin != "viewers" && ($0.atSec == nil || isFolder) } }
        /// How long the hill is. The length of the stream, or for one whose length nobody knows as far as its last clip goes.
        var span: Double { durationSec > 0 ? durationSec : clips.compactMap { card in card.atSec.map { $0 + card.durationSec } }.max() ?? 1 }
    }

    struct Views: Decodable, Equatable { let clipId: String; let platform: String; let now: Int; let more: Int; let usual: Double? }
    /// The post that is the most above the usual of its streamer. Without enough other posts nobody knows what is usual.
    var best: Views? { views.filter { row in row.usual.map { $0 > 0 && Double(row.now) >= $0 * 1.25 } ?? false }.max { Double($0.now) / ($0.usual ?? 1) < Double($1.now) / ($1.usual ?? 1) } }

    struct Unreadable: Decodable, Equatable { let path: String; let why: String }
    struct Live: Decodable, Equatable { let streamer: String; let site: String; let since: String? }

    let since: String
    var streams: [Stream]
    let posts: [ClipsPlanRow]
    var asks: [ClipsAsk]
    let views: [Views]
    let live: [Live]
    /// Files that this version cannot read. They stand on the page as a line and never empty it.
    let unreadable: [Unreadable]

    /// What takes room on the page from its top to its foot. A change of it moves everything below.
    var rows: [String] { asks.map(\.key) + streams.map { "\($0.id) \($0.ofViewers.count) \($0.withoutHour.count)" } + (posts.isEmpty ? [] : ["posts"]) }

    /// As the page shows them: what viewers clipped first, then each night.
    var clips: [ClipCard] { streams.flatMap(\.ofViewers) + streams.flatMap(\.withoutHour) + streams.flatMap(\.ofNight) }
}

/// The line at the foot of the side list.
struct ClipsWork: Decodable, Equatable {
    let running: Int
    let waiting: Int
    let needsYou: Int
    let say: String
    let share: Double?
    let paused: Bool

    /// After "Stop all", until the last program has ended. Then the sentence of the service is "Stopping…".
    var stopping: Bool?

    /// From the open jobs alone, for a service without this answer.
    init(_ jobs: [ClipsJob]) {
        let runs = jobs.first { $0.state == .running }
        self.init(running: jobs.count { $0.state == .running }, waiting: jobs.count { $0.state != .running }, needsYou: 0, say: runs?.label ?? "Nothing is running", share: runs?.progress, paused: false)
    }

    init(running: Int, waiting: Int, needsYou: Int, say: String, share: Double?, paused: Bool) {
        self.running = running
        self.waiting = waiting
        self.needsYou = needsYou
        self.say = say
        self.share = share
        self.paused = paused
    }

    static let none = ClipsWork(running: 0, waiting: 0, needsYou: 0, say: "Nothing is running", share: nil, paused: false)
}

/// A streamer as the side list shows him.
struct ClipsStreamerRow: Decodable, Equatable, Identifiable {
    let slug: String
    let name: String
    let picture: String?
    let mark: Int
    let live: Bool
    let watched: Bool
    let after: After
    let count: Int
    /// His clips that nobody decided yet.
    let waiting: Int
    /// All his clips, and his posts that wait for their time.
    var counts: ClipsCounts?
    let verdict: String?
    let program: String?
    /// Where the programme wants the link of each post.
    var submit: ClipsSubmit?
    var id: String { slug }

    /// What happens by itself when a stream of him ends.
    enum After: String, Codable, CaseIterable { case nothing, find, prepare }
}

/// The numbers of the side list.
struct ClipsCounts: Decodable, Equatable { let clips: Int; let posts: Int }

/// A JSON value that the window hands back as it came.
enum ClipsJSON: Codable, Equatable {
    case null, flag(Bool), number(Double), text(String), list([ClipsJSON]), fields([String: ClipsJSON])

    init(from decoder: Decoder) throws {
        let one = try decoder.singleValueContainer()
        if one.decodeNil() {
            self = .null
        } else if let flag = try? one.decode(Bool.self) {
            self = .flag(flag)
        } else if let number = try? one.decode(Double.self) {
            self = .number(number)
        } else if let text = try? one.decode(String.self) {
            self = .text(text)
        } else if let list = try? one.decode([ClipsJSON].self) {
            self = .list(list)
        } else {
            self = .fields(try one.decode([String: ClipsJSON].self))
        }
    }

    func encode(to encoder: Encoder) throws {
        var one = encoder.singleValueContainer()
        switch self {
        case .null: try one.encodeNil()
        case .flag(let flag): try one.encode(flag)
        // A whole number goes back whole: the strict schemas of the service refuse 3.0 for a count.
        case .number(let number): if number == number.rounded(), abs(number) < 1e15 { try one.encode(Int(number)) } else { try one.encode(number) }
        case .text(let text): try one.encode(text)
        case .list(let list): try one.encode(list)
        case .fields(let fields): try one.encode(fields)
        }
    }
}

extension ClipsAPI {
    enum Today: ClipsMethod {
        static let name = "today.get"
        typealias Params = None
        typealias Result = ClipsToday
    }

    enum Work: ClipsMethod {
        static let name = "work.get"
        typealias Params = None
        typealias Result = ClipsWork
    }

    enum Streamers: ClipsMethod {
        static let name = "streamers.list"
        typealias Params = None
        struct Result: Decodable { let streamers: [ClipsStreamerRow] }
    }

    /// Every clip with its reasons, the newest first.
    enum Clips: ClipsMethod {
        static let name = "clip.list"
        typealias Params = None
        struct Result: Decodable { let clips: [ClipCard]; let unreadable: [ClipsToday.Unreadable]? }
    }

    struct CardAnswer: Decodable { let clip: ClipCard }

    enum Decide: ClipsMethod {
        static let name = "clip.decide"
        struct Params: Encodable {
            let clipId: String
            /// "kept", "dropped", or nil to take it back.
            let `is`: String?

            private enum Keys: String, CodingKey { case clipId, `is` }

            /// Taking it back is an answer of its own, so it is written as null and never left out.
            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(clipId, forKey: .clipId)
                try fields.encode(self.is, forKey: .is)
            }
        }
        typealias Result = CardAnswer
    }

    /// "Not this face" shows the poster; false uses the cut-out, also one that the check held back.
    enum Cover: ClipsMethod {
        static let name = "clip.cover"
        struct Params: Encodable { let clipId: String; let poster: Bool }
        typealias Result = CardAnswer
    }
}
