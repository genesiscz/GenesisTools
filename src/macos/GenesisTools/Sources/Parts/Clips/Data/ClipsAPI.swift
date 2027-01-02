import Foundation

/// One method of the Clips service (src/clips/lib/service/protocol.ts) with its params and result as Swift types.
protocol ClipsMethod {
    associatedtype Params: Encodable
    associatedtype Result: Decodable
    static var name: String { get }
    /// After so many seconds without an answer the call gives up.
    static var patience: Double { get }
}

extension ClipsMethod {
    static var patience: Double { 90 }
}

enum ClipsAPI {
    static let protocolVersion = 1

    struct None: Codable {}
    struct JobAnswer: Decodable { let job: ClipsJob }
    struct VodRef: Encodable { let vodId: String }
    struct ClipRef: Encodable { let clipId: String }

    enum Hello: ClipsMethod {
        static let name = "hello"
        struct Params: Encodable { let `protocol`: Int }
        struct Result: Decodable { let `protocol`: Int; let methods: [String]; let version: String }
    }

    /// Answered by the transport: the connection hears these events from now on.
    enum Subscribe: ClipsMethod {
        static let name = "subscribe"
        struct Params: Encodable { let events: [String] }
        typealias Result = None
    }

    enum Overview: ClipsMethod {
        static let name = "overview"
        typealias Params = None
        typealias Result = ClipsOverview
    }

    enum OpenRecording: ClipsMethod {
        static let name = "recording.open"
        struct Params: Encodable { let url: String }
        typealias Result = JobAnswer
    }

    enum Activity: ClipsMethod {
        static let name = "recording.activity"
        typealias Params = VodRef
        typealias Result = ClipsActivity
    }

    /// Where the player reads the recording from. A site without such an address is refused, and the window offers the
    /// recording's own page instead.
    enum Stream: ClipsMethod {
        static let name = "recording.stream"
        typealias Params = VodRef
        struct Result: Decodable { let url: String; let previewUrl: String }
    }

    enum Candidates: ClipsMethod {
        static let name = "recording.candidates"
        typealias Params = VodRef
        struct Result: Decodable {
            let candidates: [ClipsCandidate]
            /// The sentence for the person when the recording can have no moment at all.
            let nothingBecause: String?
        }
    }

    enum SetCandidate: ClipsMethod {
        static let name = "candidate.set"
        struct Params: Encodable { let vodId: String; let id: String; let state: ClipsDecision }
        struct Result: Decodable { let candidate: ClipsCandidate }
    }

    enum MomentLevel: ClipsMethod {
        static let name = "clips.momentLevel"

        struct Params: Encodable {
            let moment: String
            /// Nil takes it back, so it goes as null and is never left out.
            let level: ClipsLevelName?

            private enum Keys: String, CodingKey { case moment, level }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(moment, forKey: .moment)
                try fields.encode(level, forKey: .level)
            }
        }

        struct Result: Decodable { let candidate: ClipsCandidate }
    }

    enum Cut: ClipsMethod {
        static let name = "clip.cut"
        /// A candidate, or a range; the strict schema takes one of the two.
        struct Params: Encodable {
            let vodId: String
            var candidateId: String?
            var fromSec: Double?
            var toSec: Double?
            var quality: String?
        }
        typealias Result = JobAnswer
    }

    enum GetClip: ClipsMethod {
        static let name = "clip.get"
        typealias Params = ClipRef
        typealias Result = ClipsDetail
    }

    enum Scan: ClipsMethod {
        static let name = "clip.scan"
        typealias Params = ClipRef
        typealias Result = JobAnswer
    }

    /// Puts other clips beside this one: the same moment from other streamers, or an earlier try.
    enum Pair: ClipsMethod {
        static let name = "clip.pair"
        enum Kind: String, Encodable { case moment = "same-moment", earlier = "earlier-try" }
        struct Params: Encodable { let clipId: String; let others: [String]; let `as`: Kind }
        typealias Result = JobAnswer
    }

    /// Follows the thing under a click; the director can then put a circle or an arrow on it.
    enum Point: ClipsMethod {
        static let name = "clip.point"
        struct Params: Encodable { let clipId: String; let x: Double; let y: Double; let atSec: Double }
        typealias Result = JobAnswer
    }

    enum Propose: ClipsMethod {
        static let name = "clip.propose"
        typealias Params = ClipRef
        typealias Result = JobAnswer
    }

    enum SetProposals: ClipsMethod {
        static let name = "proposal.set"
        struct Params: Encodable { let clipId: String; let ids: [String]; let state: ClipsProposal.State }
        typealias Result = EditAnswer
    }

    enum Undo: ClipsMethod {
        static let name = "clip.undo"
        typealias Params = ClipRef
        typealias Result = EditAnswer
    }

    enum Transcribe: ClipsMethod {
        static let name = "clip.transcribe"
        /// `confirmed` is a person's yes, so it is only ever true or left out.
        struct Params: Encodable { let clipId: String; var confirmed: Bool? }
        struct Result: Decodable {
            let status: String
            let durationSec: Double?
            let reason: String?
            let job: ClipsJob?
        }
    }

    enum Check: ClipsMethod {
        static let name = "clip.check"
        struct Params: Encodable { let clipId: String; let channelId: String; var platform: String?; var caption: String? }
        typealias Result = ClipsCheck
    }

    enum Export: ClipsMethod {
        static let name = "clip.export"
        /// `audience`: the level of a stricter account. Its version stands beside the clip's own movie, and the clip does not change.
        struct Params: Encodable { let clipId: String; var audience: String? }
        typealias Result = JobAnswer
    }

    /// The edit as a small upright movie, or the part around one proposal with that proposal in it: ready, or a job.
    enum Preview: ClipsMethod {
        static let name = "clip.preview"
        struct Params: Encodable { let clipId: String; var proposalId: String? }
        struct Result: Decodable { let path: String?; let spans: [ClipsSpan]?; let job: ClipsJob? }
    }

    /// Three hooks and a title from Claude; `clip.get` reads them when the job is done.
    enum Titles: ClipsMethod {
        static let name = "clip.titles"
        struct Params: Encodable { let clipId: String; var again: Bool? }
        typealias Result = JobAnswer
    }
    /// Rare words, a joke in a pause, or sentences to check, from Claude. `clip.get` reads them when the job is done.
    enum Notes: ClipsMethod {
        static let name = "clip.notes"
        enum Kind: String, Encodable, CaseIterable { case cards, voice, claims }
        struct Params: Encodable { let clipId: String; let kind: Kind }
        typealias Result = JobAnswer
    }

    /// What a person found about a claim. It needs the page that shows it.
    enum CheckClaim: ClipsMethod {
        static let name = "clip.notes.check"
        struct Params: Encodable { let clipId: String; let atSec: Double; let claim: String; let verdict: String; let source: String }
        struct Result: Decodable { let notes: ClipsNotes }
    }

    enum AddPublication: ClipsMethod {
        static let name = "publication.add"
        struct Params: Encodable { let clipId: String; let channelId: String; let platform: String; var url: String?; var submitted: Bool? }
        struct Result: Decodable { let publication: ClipsPublication }
    }

    /// Reads the views of one post from its link now. `counted` is false when the site shows no number.
    enum CountViews: ClipsMethod {
        static let name = "publication.count"
        static let patience = 75.0
        struct Params: Encodable { let clipId: String; let platform: String }
        struct Result: Decodable { let publication: ClipsPublication; let counted: Bool }
    }

    /// The number a person read on the page of the post.
    enum WriteViews: ClipsMethod {
        static let name = "publication.views"
        struct Params: Encodable { let clipId: String; let platform: String; let count: Int }
        struct Result: Decodable { let publication: ClipsPublication }
    }

    enum Effects: ClipsMethod {
        static let name = "effects.list"
        struct Params: Encodable { var streamer: String? }
        struct Result: Decodable { let effects: [ClipsEffect] }
    }

    enum SetEffects: ClipsMethod {
        static let name = "effects.set"
        /// `reset` is only ever true or left out, and it needs the streamer.
        struct Params: Encodable { let effect: String; var on: Bool?; var comes: ClipsEffect.Comes?; var streamer: String?; var reset: Bool? }
        typealias Result = Effects.Result
    }

    enum GetWebcam: ClipsMethod {
        static let name = "streamer.webcam.get"
        struct Params: Encodable { let streamer: String }
        /// His newest clip that shows a camera: a second of its movie, and the window that the app took for it.
        struct Seen: Decodable, Equatable { let clipId: String; let movie: String; let atSec: Double; let box: ClipsBox? }
        struct Result: Decodable { let box: ClipsBox?; var seen: Seen? }
    }

    enum SetWebcam: ClipsMethod {
        static let name = "streamer.webcam.set"
        struct Params: Encodable {
            let streamer: String
            let box: ClipsBox?
            var clipId: String?

            private enum Keys: String, CodingKey { case streamer, box, clipId }

            /// No box is an answer of its own, so it is written as null and never left out.
            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(streamer, forKey: .streamer)
                try fields.encode(box, forKey: .box)
                try fields.encodeIfPresent(clipId, forKey: .clipId)
            }
        }
        struct Result: Decodable { let box: ClipsBox?; let rescan: Bool }
    }

    /// A field that is left out stays; an empty title gives the written one back.
    enum SetPost: ClipsMethod {
        static let name = "clip.post.set"
        struct Params: Encodable {
            /// The words under the clip as he left them. nil gives the made ones back, so it is written as null.
            struct Words: Equatable { let text: String?; let tags: [String]? }
            let clipId: String
            var title: String?
            var hook: String?
            var words: Words?

            private enum Keys: String, CodingKey { case clipId, title, hook, text, tags }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(clipId, forKey: .clipId)
                try fields.encodeIfPresent(title, forKey: .title)
                try fields.encodeIfPresent(hook, forKey: .hook)
                if let words {
                    try fields.encode(words.text, forKey: .text)
                    try fields.encode(words.tags, forKey: .tags)
                }
            }
        }
        struct Result: Decodable { let post: ClipsDetail.Post }
    }

    enum Jobs: ClipsMethod {
        static let name = "job.list"
        typealias Params = None
        struct Result: Decodable { let jobs: [ClipsJob] }
    }

    enum CancelJob: ClipsMethod {
        static let name = "job.cancel"
        struct Params: Encodable { let jobId: String }
        typealias Result = JobAnswer
    }
}

/// What the window hears without asking.
enum ClipsSignal: Equatable {
    case job(ClipsJob)
    case changed(ClipsChanged)
    case prepare(ClipsPrepareRun)
    /// A connection stands (again): what happened between two connections was not heard, so the window reads again.
    case connected
    case lost
}

/// A call that gave no result: one sentence for the pane, and the text for Details.
struct ClipsFailure: Error, Equatable {
    let sentence: String
    var detail: String = ""
    var code: Int? = nil

    var isUnknownMethod: Bool { code == -32601 }

    /// A page whose data this service cannot give. It says so, and never shows an empty or an invented page in its place.
    static func newerService(_ what: String) -> ClipsFailure {
        ClipsFailure(sentence: "\(what) needs the next update of GenesisTools.", detail: "The app behind this window does not have it yet.", code: -32601)
    }
}

/// Who answers the window: the service, or a file of invented data for pictures and tests.
@MainActor
protocol ClipsBackend: AnyObject {
    var onSignal: ((ClipsSignal) -> Void)? { get set }
    func start()
    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result
    /// The methods that the service says it has. A button whose method is missing is off and says why.
    var methods: Set<String> { get }
    /// A method that the service named itself, with the answer of a question. Nothing of its result is read.
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws
}
