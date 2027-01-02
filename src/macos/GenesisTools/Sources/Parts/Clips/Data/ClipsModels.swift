import Foundation

// The Swift mirror of the results in src/clips/lib/service/protocol.ts. A field the window does not show is left out.

enum ClipsDecision: String, Codable, CaseIterable, Sendable { case new, kept, dropped }

struct ClipsOverview: Decodable, Equatable {
    struct Streamer: Decodable, Equatable, Identifiable {
        let slug: String
        let name: String
        /// The profile's clipping policy ("official-program", "tolerated", …); nil without a profile.
        let verdict: String?
        let program: String?
        let recordings: Int
        let candidates: Int
        let clips: Int
        var id: String { slug }
    }

    struct Recording: Decodable, Equatable, Identifiable {
        struct Decided: Decodable, Equatable { let new: Int; let kept: Int; let dropped: Int }
        let id: String
        let url: String
        let title: String
        let streamer: String?
        let site: String
        let durationSec: Double
        let spikes: Int
        let candidates: Decided
        let foundAt: String
    }

    struct ClipRow: Decodable, Equatable, Identifiable {
        struct Proposals: Decodable, Equatable { let proposed: Int; let accepted: Int; let dropped: Int }
        let id: String
        let title: String
        let streamer: String?
        let durationSec: Double
        let movie: String
        let createdAt: String
        /// Where it starts in its recording.
        var fromSec: Double?
        let proposals: Proposals
    }

    var streamers: [Streamer]
    var channels: [ClipsChannel]
    var publications: [ClipsPublication]
    var recordings: [Recording]
    var clips: [ClipRow]
    /// Clips that were prepared by themselves, the best first; nil from a service that prepares none.
    var drafts: [ClipsDraft]?

    var isEmpty: Bool { recordings.isEmpty && clips.isEmpty }
}

struct ClipsChannel: Decodable, Equatable, Identifiable {
    struct Scope: Decodable, Equatable { let kind: String; let slug: String?; let agreement: String? }
    /// `audience`: who watches there, when somebody said it. A more open clip goes there in a stricter version.
    struct Account: Decodable, Equatable { let platform: String; let url: String; var audience: String? }
    let id: String
    let name: String
    let scope: Scope
    let accounts: [Account]
}

/// Where a programme wants the link of a post: the address of a form, or an address to write to.
struct ClipsSubmit: Decodable, Equatable {
    let how: String
    let to: String
    /// Only a web address is a form to open; everything else is copied.
    var form: URL? {
        guard let url = URL(string: to), url.scheme?.lowercased() == "https", url.host != nil else { return nil }
        return url
    }
}

struct ClipsPublication: Decodable, Equatable {
    struct Views: Decodable, Equatable { let at: String; let count: Int }
    let clipId: String
    let channelId: String
    let platform: String
    let url: String?
    let submittedAt: String?
    let views: [Views]
}

struct ClipsActivity: Decodable, Equatable {
    struct Vod: Decodable, Equatable {
        let id: String
        let url: String
        let site: String
        let title: String
        let streamer: String?
        let durationSec: Double
    }

    struct Lane: Decodable, Equatable, Identifiable {
        let id: String
        let label: String
        let unit: String
        /// One value per step, nil where nothing was measured; nil as a whole when the site gives no such signal.
        let values: [Double?]?
        let missing: String?
        let note: String?
        let usual: Double?
        let threshold: Double?
    }

    struct ViewerClip: Decodable, Equatable {
        let atSec: Double
        let durationSec: Double
        let title: String
        let views: Int
        let url: String
        /// Who made it, only where the streamer allows the names.
        var by: String?
    }

    struct Spike: Decodable, Equatable, Identifiable {
        let number: Int
        let id: String
        let fromSec: Double
        let toSec: Double
        let score: Double
        var state: ClipsDecision
        let summary: String
        let chatPercent: Double?
        let laughed: Int?
        let clips: Int?
        let subs: Int?
        let reasons: [String]
        /// The recording at the start of this moment, at its site.
        var link: String?
        /// How good it is, from the list of moments. The curve of the recording does not carry it.
        var level: ClipsLevel?
        var danger: ClipsDanger?
    }

    let vod: Vod
    let stepSec: Double
    let lanes: [Lane]
    /// What the streamer himself did. Only a measured recording has it.
    var signals: [Lane]?
    let clips: [ViewerClip]
    var spikes: [Spike]

    func viewerClips(of spike: Spike) -> [ViewerClip] {
        clips.filter { $0.atSec >= spike.fromSec && $0.atSec < spike.toSec }.sorted { $0.views > $1.views }
    }
}

struct ClipsCandidate: Decodable, Equatable, Identifiable {
    let id: String
    let fromSec: Double
    let toSec: Double
    var state: ClipsDecision
    var number: Int?
    var score: Double?
    var reasons: [String]?
    /// The story that a reader found there.
    var told: ClipsTold?
    var level: ClipsLevel?
    var danger: ClipsDanger?
}

/// Words of the captions that came through broken, and whether this Mac can hear them again.
struct ClipsBrokenWords: Decodable, Equatable {
    struct Again: Decodable, Equatable { let sec: Double }
    let broken: Int
    let of: Int
    let say: String
    let hearAgain: Again?

    /// "40 seconds", "2 minutes"
    static func time(_ seconds: Double) -> String { seconds < 60 ? Plural.count(max(1, Int(seconds.rounded())), "second") : ClipsTime.spoken(seconds) }
}

struct ClipsProposal: Decodable, Equatable, Identifiable {
    enum State: String, Codable { case proposed, accepted, dropped }
    struct Variant: Decodable, Equatable, Identifiable { let id: String; let title: String; let reason: String }
    let id: String
    let effect: String
    let atSec: Double
    let toSec: Double
    let size: String
    let reason: String
    let score: Double
    var state: State
    /// Only a suggestion: it is never on by itself. A service without this says nothing, which means false.
    var suggestion: Bool?
    /// Versions to choose from, and the one the proposal holds now.
    let variants: [Variant]?
    let variant: String?
    /// What a person can change about it, and the values it has now; a missing value is the effect's own choice.
    var params: [ClipsParam]?
    var values: [String: ClipsValue?]?
    /// A person changed it, here or in the editor.
    let changed: Bool?
    /// Only what a person changed.
    var tuned: [String: ClipsValue?]?
    /// The choices that only this clip can name, by the control.
    let options: [String: [ClipsParam.Option]]?
    let may: ClipsMay?
    /// What a hand can take on the picture, and when it is there.
    let handles: [ClipsHandle]?
    /// The second at which it is seen best: a text fades in, and a zoom needs its way.
    let seenAtSec: Double?
    /// Why it has no controls, in one sentence.
    let nothingToChange: String?
    /// It was changed in the recorder's own editor, so its controls do not say what the clip shows.
    let changedInEditor: Bool?
    /// A person took it apart: its elements are his, and it has nothing left to change.
    var apart: Bool?
}

/// What Claude wrote for a clip, checked against its words by the service.
struct ClipsTitles: Decodable, Equatable {
    struct Line: Decodable, Equatable {
        let text: String
        let fromSec: Double
        let toSec: Double
        /// Names in it that no line of the clip holds.
        let unheardNames: [String]
    }

    let hooks: [Line]
    let title: Line?
}

/// What Claude wrote down about a clip, and the claims that a person checked.
struct ClipsNotes: Decodable, Equatable {
    struct Card: Decodable, Equatable { let word: String; let gloss: String }
    struct Thought: Decodable, Equatable { let atSec: Double; let text: String }
    struct Claim: Decodable, Equatable { let atSec: Double; let claim: String }
    struct Check: Decodable, Equatable { let claim: String; let verdict: String; let source: String }

    let cards: [Card]
    let voice: [Thought]
    let claims: [Claim]
    let checks: [Check]
}

/// A stretch of a preview: where it starts there, and the seconds of the clip that play in it.
struct ClipsSpan: Decodable, Equatable {
    let atSec: Double
    let fromSec: Double
    let toSec: Double
    let speed: Double
}

/// A part of the source picture, 0...1 from its top left corner.
struct ClipsBox: Codable, Equatable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double
}

struct ClipsDetail: Decodable, Equatable {
    struct Clip: Decodable, Equatable {
        struct Source: Decodable, Equatable { let site: String; let url: String?; let fromSec: Double; let toSec: Double }
        let id: String
        let title: String
        let streamer: String?
        let movie: String
        let durationSec: Double
        let source: Source
        let candidateId: String?
        /// What he speaks: "cs".
        var language: String?
        /// What the site says he plays.
        var game: String?

        /// The words that a new note of this clip begins with: who plays and what, else the title. Never a word to
        /// replace, because it goes into the video when nobody changes it, and an empty line draws nothing.
        static func noteStart(player: String?, game: String?, title: String) -> String {
            [player ?? title, game].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: "\n")
        }
    }

    struct Facts: Decodable, Equatable {
        let scanned: Bool
        let webcam: ClipsBox?
        /// A second at which his face is seen well.
        var faceSec: Double?
    }

    let clip: Clip
    let facts: Facts
    var danger: ClipsDanger?
    /// Nil when no caption word is broken.
    var brokenWords: ClipsBrokenWords?
    var proposals: [ClipsProposal]
    let transcript: Bool
    let exports: [String]
    let titles: ClipsTitles?
    /// What a person chose for the post; nil from a service that is older than this window.
    var post: Post?
    /// The words that stand over the first seconds now.
    var hook: Hook?
    let webcam: FoundWebcam?
    var notes: ClipsNotes?
    var look: ClipsLook?
    var words: [ClipsSpoken]? = nil
    var trim: ClipsTrim?
    /// The story that a reader found in his words, on the clock of the clip.
    var told: ClipsTold?
    /// The scenes of the clip and how each one is laid out.
    var spans: [ClipsScene]?
    /// Who may watch it, and its rude words; nil from a service that is older than this window.
    var audience: ClipsAudience?
    /// Every effect that is switched on, also the ones that did not come.
    var effects: [ClipsChance]?
    /// What the service could take back or do again, in words.
    let undo: String?
    let redo: String?
    /// Goes up with each save of the edit, whoever made it.
    var revision: Int?
    /// The other shape in which the service answered. Nil: the clip itself.
    var shape: Shape?

    struct Shape: Decodable, Equatable {
        let format: String
        /// The edit file of this shape.
        let edit: String
        /// What somebody changed by himself, so it follows the clip no more: "the zooms".
        let byHand: [String]
        /// Effects of the clip that have no place here, with the reason.
        let left: [String]
    }

    /// `words` is the window's own reading of the caption lines and never on the wire.
    private enum CodingKeys: String, CodingKey { case brokenWords = "words", clip, facts, danger, proposals, transcript, exports, titles, hook, post, webcam, notes, look, trim, told, spans, audience, effects, undo, redo, revision, shape }

    /// The words over the first seconds, whoever wrote them.
    struct Hook: Decodable, Equatable { let text: String; let fromSec: Double; let toSec: Double }
    /// `text` and `tags` are the draft that he typed; nil while the made words stand.
    struct Post: Decodable, Equatable { let title: String?; let hook: String?; var text: String?; var tags: [String]? }
    /// A window that a scan found and nobody has judged yet.
    struct FoundWebcam: Decodable, Equatable { let streamer: String; let box: ClipsBox; let fromSec: Double; let toSec: Double }
}

struct ClipsJob: Decodable, Equatable, Identifiable {
    enum State: String, Decodable { case queued, running, done, failed, cancelled }
    struct Target: Decodable, Equatable { let vodId: String?; let clipId: String?; let url: String? }
    struct Made: Decodable, Equatable { let vodId: String?; let clipId: String?; let path: String?; var loudness: ClipsLoudness?; var lost: String? }
    let id: String
    let kind: String
    let label: String
    let progress: Double?
    let state: State
    let message: String?
    /// The words of the program about a failure, for "Show details".
    var details: String?
    let target: Target
    let result: Made?

    var isOpen: Bool { state == .queued || state == .running }
}

struct ClipsChanged: Decodable, Equatable { let what: String; let id: String? }

struct ClipsEffect: Decodable, Equatable, Identifiable {
    enum Comes: String, Codable { case never, fits = "when-it-fits", always }
    struct Learned: Decodable, Equatable { let accepted: Int; let dropped: Int; let droppedInARow: Int }
    let id: String
    let title: String
    let about: String
    let group: String?
    var on: Bool
    /// When it comes into a new clip. A service without this knows only on and off.
    var comes: Comes?
    /// A warning, a layout and a cut only come where they fit.
    var mayAlways: Bool?
    let offAtFirst: Bool
    let whyOff: String?
    /// What the drops taught about one streamer; nil when nobody is asked about.
    let learned: Learned?
    /// Not proposed for that streamer any more.
    let silent: Bool
}

struct ClipsCheck: Decodable, Equatable {
    struct Finding: Decodable, Equatable { let rule: String; let status: String; let message: String; var submit: ClipsSubmit? }
    let verdict: String
    let findings: [Finding]
    let suggestedCaption: String
    let movie: String
}

extension ClipsActivity.Spike {
    /// A moment that the curve was not drawn with: it has its sentences and no counts.
    init(_ own: ClipsCandidate) {
        self.init(number: own.number ?? 0, id: own.id, fromSec: own.fromSec, toSec: own.toSec, score: own.score ?? 0, state: own.state, summary: own.reasons?.first ?? "A moment",
                  chatPercent: nil, laughed: nil, clips: nil, subs: nil, reasons: own.reasons ?? [])
        level = own.level
        danger = own.danger
    }
}

extension ClipsActivity {
    mutating func apply(_ decided: [ClipsCandidate]) {
        let known = Dictionary(decided.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for index in spikes.indices {
            guard let own = known[spikes[index].id] else { continue }
            spikes[index].state = own.state
            spikes[index].level = own.level ?? spikes[index].level
            spikes[index].danger = own.danger ?? spikes[index].danger
        }
    }
}
