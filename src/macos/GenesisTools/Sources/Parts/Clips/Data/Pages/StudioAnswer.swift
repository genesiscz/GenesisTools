import Foundation

/// The videos of the Studio and the kinds of them: the answer of studio.list.
struct ClipsStudioList: Decodable, Equatable {
    struct Row: Decodable, Equatable, Identifiable {
        let id: String
        let question: String
        let revision: Int
        let series: String
        let language: String
        let sentences: Int
        /// The clip of its last build.
        let clipId: String?
    }

    struct Series: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        let language: String
        let voice: ClipsStudio.Voice
        struct Look: Decodable, Equatable { let words: String }
        var look: Look? = nil
        var rules: ClipsStudio.Series.Rules? = nil
    }

    let videos: [Row]
    let series: [Series]

    /// The videos of each series, in the order in which the series first come.
    var groups: [(title: String, videos: [Row])] {
        let names = videos.map(\.series).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
        return names.map { name in (series.first { $0.id == name }?.title ?? name, videos.filter { $0.series == name }) }
    }
}

/// One video that is made from sentences: the Swift mirror of src/clips/lib/studio/overview.ts.
struct ClipsStudio: Decodable, Equatable {
    struct Voice: Codable, Equatable {
        var accountId: String
        var provider: String
        var model: String
        var size: String?
        var name: String

        /// Apple lets nobody publish the voices of the system, so they are for a try only.
        var isOfThisMac: Bool { provider == "macos" }
        /// "Daniel (English (UK))" is Daniel.
        var short: String { name.split(separator: " (").first.map(String.init) ?? name }
    }

    /// A voice of this Mac that a post may use, or one that was made from a recording: a row of studio.voices.
    struct VoiceChoice: Decodable, Equatable {
        struct Missing: Decodable, Equatable { let bytes: Double; let size: String; let model: String }
        let voice: Voice
        /// "Woman, Supertonic 3"
        let title: String
        /// "post": a post may use it. "own": made from a recording.
        let group: String
        let note: String?
        /// The model that is not on this Mac yet.
        let missing: Missing?

        func names(_ other: Voice) -> Bool { voice.provider == other.provider && voice.model == other.model && voice.name == other.name }
    }

    struct Series: Decodable, Equatable {
        struct Rules: Decodable, Equatable { let licences: [String]; var madePictures: String? = nil }
        struct Maker: Decodable, Equatable {
            let accountId: String
            let provider: String
            let model: String
            /// As "Who does what" names the same choice.
            var choice: String { "\(accountId)/\(provider)/\(model)" }
        }
        struct Makers: Decodable, Equatable { let picture: Maker?; let motion: Maker? }
        let id: String
        let title: String
        let language: String
        var voice: Voice
        var rules: Rules? = nil
        /// Who makes the pictures of this video. One service for all of them.
        var makers: Makers? = nil
    }
    struct Source: Decodable, Equatable, Identifiable { let id: String; let url: String; let title: String; let site: String }
    struct Fact: Decodable, Equatable, Identifiable { let id: String; let says: String; let source: String; let quote: String }

    struct Found: Decodable, Equatable, Identifiable {
        struct File: Decodable, Equatable { let path: String; let sha: String }
        let id: String
        let kind: String
        let file: File
        let title: String
        let archive: String
        let page: String
    }

    struct Built: Decodable, Equatable {
        struct Part: Decodable, Equatable { let id: String; let fromUs: Double; let toUs: Double; let say: String }
        let clipId: String
        let key: String
        let scenes: [Part]
    }

    struct Video: Decodable, Equatable {
        let id: String
        let revision: Int
        let question: String
        var series: Series
        let sources: [Source]
        let facts: [Fact]
        let found: [Found]
        var scenes: [StudioScene]
        let built: Built?
    }

    struct Check: Decodable, Equatable {
        struct Fault: Decodable, Equatable { let claim: String?; let why: String }
        /// `yes` is "judge" or "person", and only for exactly the words in `say`. `seen` is what code compared with the pages:
        /// "words" (every word and number stands in the quotes), "numbers" or "nothing". An older service does not say it.
        /// `read` is what the reading judge found beside the page: "same", "less" or "other", with his reason.
        struct Read: Decodable, Equatable { let says: String; let why: String }
        struct Row: Decodable, Equatable {
            let scene: String
            let say: String
            let faults: [Fault]
            let seen: String?
            /// What code met and could not compare, in one sentence each.
            var open: [String]? = nil
            /// The words of the voice, when they are more than another way to write the sentence.
            var heard: String? = nil
            /// The name of all that he reads here. It goes back with his yes, so that it lands on nothing else.
            var key: String? = nil
            var read: Read? = nil
            let yes: String?
        }
        let seconds: Double
        let notes: [String]
        let scenes: [Row]
    }

    struct Need: Decodable, Equatable {
        let scene: String
        /// "voice", "<shot>/picture" or "<shot>/motion".
        let part: String
        let state: String
        let why: String?
        let costs: String
        let maxUsd: Double?
        let orderId: String?
        struct Take: Decodable, Equatable, Identifiable { let orderId: String; let take: Int; let path: String; var id: String { orderId } }
        var takes: [Take]? = nil
        let path: String?
        let seconds: Double?
        /// It waits for nothing but a voice model that is not on this Mac. The line under the voice says it once for all sentences.
        let waitsForModel: Bool?

        var isFree: Bool { costs == "free" }
        var isThere: Bool { state == "have" }
        var isMotion: Bool { part.hasSuffix("/motion") }
    }

    struct Limit: Decodable, Equatable { let usd: Double; let heldUsd: Double }

    /// What is in the movie beside its sentences: a music, a made picture, what somebody changed in the edit.
    struct Extras: Decodable, Equatable { let key: String; let parts: [String]; let yes: Bool }

    struct Post: Decodable, Equatable {
        struct Fault: Decodable, Equatable { let status: String; let message: String }
        let faults: [Fault]
        let credits: [String]
    }

    var video: Video
    let clipId: String
    /// "now": the movie says what the script says. "old", "cut-off" and "none": it has to be made. Nil: an older service.
    let movie: String?
    let check: Check
    var extras: Extras? = nil
    /// The name of the learned voice of the video, also when it is gone.
    var voiceName: String? = nil
    /// Why the voice of the video cannot speak on this Mac.
    var voiceProblem: String? = nil
    let needs: [Need]
    let maxUsd: Double
    let limit: Limit
    let post: Post

    func with(_ scenes: [StudioScene]) -> ClipsStudio {
        var next = self
        next.video.scenes = scenes
        return next
    }
}

/// One sentence with its pictures. What this window does not know goes back to the service as it came.
struct StudioScene: Decodable, Equatable, Identifiable {
    struct Claim: Equatable { let part: String; let facts: [String]; let sum: String? }

    private(set) var fields: [String: ClipsJSON]
    let id: String

    mutating func set(_ name: String, _ value: ClipsJSON) { fields[name] = value }

    init(from decoder: Decoder) throws { try self.init(fields: decoder.singleValueContainer().decode([String: ClipsJSON].self)) }

    private init(fields: [String: ClipsJSON]) throws {
        guard let id = fields["id"]?.string, fields["say"]?.string != nil else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "A sentence without its id or its words"))
        }
        self.fields = fields
        self.id = id
    }

    /// A new sentence with the picture that it starts with.
    init(id: String, say: String, sayAs: String?, shot see: ClipsJSON) {
        self.id = id
        fields = ["id": .text(id), "say": .text(say), "sayAs": sayAs.map(ClipsJSON.text) ?? .null, "claims": .list([]),
                  "shots": .list([.fields(["id": .text("a"), "fromWord": .number(0), "see": see])])]
    }

    /// As the captions show it: "500 t".
    var say: String { fields["say"]?.string ?? "" }
    /// As the voice says it: "pět set tun". Nil: the same.
    var sayAs: String? { fields["sayAs"]?.string }
    /// A yes was given once, for these words or for older ones.
    var hadYes: Bool { fields["verdict"]?["holds"] == .flag(true) }
    var shots: [ClipsJSON] { (fields["shots"]?.items ?? []).compactMap { $0["see"] } }

    /// The pictures as one line that is the same for the same pictures.
    var shotsMark: String {
        let lines = JSONEncoder()
        lines.outputFormatting = .sortedKeys
        return (try? lines.encode(fields["shots"])).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    var claims: [Claim] {
        (fields["claims"]?.items ?? []).map { claim in
            Claim(part: claim["part"]?.string ?? "", facts: (claim["facts"]?.items ?? []).compactMap(\.string), sum: claim["sum"]?.string)
        }
    }

    /// What the service takes: everything but the yes, which no window may write.
    var input: [String: ClipsJSON] { fields.filter { $0.key != "verdict" } }

    /// What a person sees and hears of it. The service adds its usual values to a sentence, so the fields alone never compare.
    var content: [String] {
        let claims = claimFields.map { [$0["part"]?.string ?? "", $0["sum"]?.string ?? ""] + ($0["facts"]?.items ?? []).compactMap(\.string) }
        return [id, say, sayAs ?? "", shotsMark] + claims.map { $0.joined(separator: "|") }
    }

    func says(_ say: String, as spoken: String?) -> StudioScene {
        var next = self
        next.fields["say"] = .text(say)
        next.fields["sayAs"] = spoken.map(ClipsJSON.text) ?? .null
        // A later picture may not begin after the last word.
        let words = SpeechCue.plain(say).split(whereSeparator: \.isWhitespace).count
        next.fields["shots"] = .list((fields["shots"]?.items ?? []).filter { ($0["fromWord"]?.amount ?? 0) < Double(max(1, words)) })
        return next
    }

    func claiming(_ claims: [ClipsJSON]) -> StudioScene {
        var next = self
        next.fields["claims"] = .list(claims)
        return next
    }

    var claimFields: [ClipsJSON] { fields["claims"]?.items ?? [] }

    /// One picture for the whole sentence.
    func showing(_ see: ClipsJSON) -> StudioScene {
        var next = self
        next.fields["shots"] = .list([.fields(["id": .text("a"), "fromWord": .number(0), "see": see])])
        return next
    }
}

extension ClipsJSON {
    var string: String? { if case .text(let text) = self { text } else { nil } }
    var amount: Double? { if case .number(let number) = self { number } else { nil } }
    var items: [ClipsJSON]? { if case .list(let list) = self { list } else { nil } }

    subscript(_ name: String) -> ClipsJSON? {
        if case .fields(let fields) = self { fields[name] } else { nil }
    }

    func setting(_ name: String, _ value: ClipsJSON) -> ClipsJSON {
        guard case .fields(var fields) = self else { return self }
        fields[name] = value
        return .fields(fields)
    }
}

extension ClipsAPI {
    struct StudioRef: Encodable { let videoId: String }

    enum StudioList: ClipsMethod {
        static let name = "studio.list"
        typealias Params = None
        typealias Result = ClipsStudioList
    }

    /// Makes a kind of video from another one, or changes one.
    enum StudioSeries: ClipsMethod {
        static let name = "studio.series"
        struct Params: Encodable {
            struct Look: Encodable { let words: String }
            var id: String?
            var from: String?
            var title: String?
            var language: String?
            var voice: String?
            var look: Look?
            var licences: [String]?
            var madePictures: String?
        }
        typealias Result = ClipsStudioList.Series
    }

    enum StudioNew: ClipsMethod {
        static let name = "studio.new"
        struct Params: Encodable { let question: String; var series: String?; var language: String?; var voice: String?; var id: String? }
        typealias Result = ClipsStudio
    }

    enum StudioGet: ClipsMethod {
        static let name = "studio.get"
        typealias Params = StudioRef
        typealias Result = ClipsStudio
    }

    /// The revision is the one that was read; the service refuses an older one.
    enum StudioSet: ClipsMethod {
        static let name = "studio.set"
        struct Change: Encodable { var scenes: [[String: ClipsJSON]]?; var voice: ClipsStudio.Voice?; var makers: [String: String?]? }
        struct Params: Encodable { let videoId: String; let revision: Int; let change: Change }
        typealias Result = ClipsStudio
    }

    enum StudioSource: ClipsMethod {
        static let name = "studio.source"
        struct Params: Encodable { let videoId: String; let url: String }
        typealias Result = ClipsStudio
    }

    enum StudioFact: ClipsMethod {
        static let name = "studio.fact"
        struct Params: Encodable { let videoId: String; let source: String; let says: String; let quote: String }
        typealias Result = ClipsStudio
    }

    /// The yes or no of a person beside the quote. Only a key under a person's finger sends it.
    enum StudioVerdict: ClipsMethod {
        static let name = "studio.verdict"
        struct Params: Encodable { let videoId: String; let scene: String; let key: String; let holds: Bool; let confirmed = true }
        typealias Result = ClipsStudio
    }

    /// The yes of a person who watched what is in the movie beside its sentences.
    enum StudioAccept: ClipsMethod {
        static let name = "studio.accept"
        struct Params: Encodable { let videoId: String; let key: String; let confirmed = true }
        typealias Result = ClipsStudio
    }

    enum StudioStill: ClipsMethod {
        static let name = "studio.still"
        struct Params: Encodable { let videoId: String; let scene: String; let width: Int }
        struct Result: Decodable { let path: String }
    }

    /// Makes what costs nothing. What costs something comes back as a bill, and nothing of it was sent.
    enum StudioMake: ClipsMethod {
        static let name = "studio.make"
        struct Params: Encodable { let videoId: String; var only: [String]? }
        struct Bill: Decodable, Equatable { let parts: [ClipsStudio.Need]; let maxUsd: Double; let quotaAccounts: [String]; let fingerprint: String }
        struct Result: Decodable { let jobs: [String]; let bill: Bill? }
    }

    /// The yes of a person to the bill that he read. Only the key with the price on it sends it.
    enum StudioYes: ClipsMethod {
        static let name = "studio.yes"
        struct Params: Encodable { let videoId: String; let fingerprint: String; var only: [String]?; let confirmed = true }
        struct Result: Decodable { let jobs: [String] }
    }

    enum StudioVoiceList: ClipsMethod {
        static let name = "studio.voices"
        struct Params: Encodable { let language: String }
        struct Result: Decodable { let voices: [ClipsStudio.VoiceChoice] }
    }

    /// The yes of a person to a download. Only the key beside the size sends it.
    enum StudioLoadVoice: ClipsMethod {
        static let name = "studio.loadVoice"
        struct Params: Encodable { let provider: String; let model: String; let confirmed = true }
        struct Result: Decodable { let jobId: String }
    }

    enum StudioAgain: ClipsMethod {
        static let name = "studio.again"
        struct Params: Encodable { let videoId: String; let scene: String; let part: String }
        struct Result: Decodable { let jobId: String }
    }

    /// Pictures of the free archives, under licences that the series takes.
    enum StudioSearch: ClipsMethod {
        static let name = "studio.search"
        struct Params: Encodable { let videoId: String; let words: String }
        struct Picture: Decodable, Equatable, Identifiable {
            let title: String
            let author: String?
            let archive: String
            let page: String
            let from: String
            /// A small picture: an address, or a file in a picture of the window.
            let thumbnail: String
            let licence: String
            let licenceText: String
            var id: String { from }
        }

        struct Result: Decodable, Equatable { let pictures: [Picture]; let leftOut: Int; let failed: [String] }
    }

    /// Takes a picture into the video, with its page and its licence as they are now.
    enum StudioFind: ClipsMethod {
        static let name = "studio.find"
        struct Params: Encodable {
            let videoId: String
            let id: String
            let from: String
            let title: String
            let author: String?
            let archive: String
            let page: String
            let licence: String
            let licenceText: String

            @MainActor
            init(videoId: String, id: String, picture: PictureFinder.Taken) {
                (self.videoId, self.id, from, title, author) = (videoId, id, picture.from, picture.title, picture.author)
                (archive, page, licence, licenceText) = (picture.archive, picture.page, picture.licence, picture.licenceText)
            }
        }

        typealias Result = ClipsStudio
    }

    /// From the question to a script, with the Claude plan. The job says each step.
    enum StudioWrite: ClipsMethod {
        static let name = "studio.write"
        struct Params: Encodable { let videoId: String; var again: Bool? }
        struct Result: Decodable { let jobId: String }
    }

    /// A second look at every sentence beside its page.
    enum StudioJudge: ClipsMethod {
        static let name = "studio.judge"
        typealias Params = StudioRef
        struct Result: Decodable { let jobId: String }
    }

    enum StudioBuild: ClipsMethod {
        static let name = "studio.build"
        struct Params: Encodable { let videoId: String; var confirmed: Bool? }
        /// `status` "confirm": the edit was changed by hand and something of it would move or go, so it asks first.
        struct Result: Decodable { let status: String; let jobId: String?; let clipId: String; let question: String?; let lost: [String]? }
    }
}
