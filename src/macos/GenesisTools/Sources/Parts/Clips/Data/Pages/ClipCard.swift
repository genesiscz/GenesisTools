import Foundation

/// One reason of a moment with its numbers, as src/clips/lib/reasons.ts saves it. `say` is the sentence for a person.
struct ClipsWhy: Decodable, Equatable {
    let signal: String
    let reason: ClipsReason
    let score: Double
    let weight: Double
    let count: Int?
    /// "clips": the site does not name who made them, so the number counts clips and no viewers.
    var counts: String?
    let fromSec: Double
    let toSec: Double
    let say: String

    /// "24 clipped it", or "24 clips of it" when nobody knows how many viewers they are of.
    var theirs: String? {
        count.map { counts == "clips" ? "\(Plural.count($0, "clip")) of it" : "\($0) clipped it" }
    }
}

struct ClipsWarning: Decodable, Equatable {
    let kind: String
    /// "8 s of music", for the head of the stage.
    let short: String
    let say: String
    /// Its second in the finished clip.
    var atSec: Double?
}

extension Collection where Element == ClipCard.Cover {
    /// The clearest one that the card may show.
    var best: ClipCard.Cover? { filter { $0.poster != true }.max { $0.quality < $1.quality } }
}

/// A clip as every page shows it: the wall, the night, a streamer, the shelf of the week.
struct ClipCard: Decodable, Equatable, Identifiable {
    enum Stage: String, Codable { case new, kept, dropped, planned, out }

    /// His head without a background, and the game under it.
    struct Cover: Decodable, Equatable {
        /// Where his face is in the picture: its left edge, its top and its width, each 0...1. The hat and the headphones
        /// stand outside of it.
        struct Head: Decodable, Equatable { let x: Double; let y: Double; let width: Double }
        let person: String
        let head: Head
        let quality: Double
        let movie: String?
        let game: String?
        let gameMovie: String?
        /// He said "not this face", so the card is a poster for good.
        let poster: Bool?
    }

    /// A thing that happens in the clip, for the hill under it.
    struct Mark: Decodable, Equatable { let reason: ClipsReason; let fromSec: Double; let toSec: Double; let say: String }

    let clipId: String
    /// What it is called everywhere. The service decides it (src/clips/lib/clip-name.ts).
    let title: String
    let streamer: String?
    /// How much of its recording it holds.
    let durationSec: Double
    /// How long the finished clip is, after its cuts.
    var playsSec: Double?
    var stage: Stage
    let ready: Bool
    /// What is done to it now, while it is made.
    let step: String?
    /// It is being made at this moment: step 3 of 5, his face. nil while nothing works on it, also when it waits.
    var making: Making?
    /// Its second in the recording.
    let atSec: Double?
    let recordingId: String?
    /// "viewers", "app", "person", "studio", or "compilation" for a full video of many clips.
    let origin: String
    /// The viewer who made the clip on the site.
    var clippedBy: String?
    /// Who kept or dropped it: "you", or the name of an agent.
    let decidedBy: String?
    let why: [ClipsWhy]
    let main: ClipsReason?
    let marks: [Mark]?
    let warnings: [ClipsWarning]
    /// A word that can get the channel punished; nil when nothing was found.
    var danger: ClipsDanger?
    /// Why it cannot be played: its movie was deleted or moved.
    let gone: String?
    /// Where the movie was, and what can be done.
    var missing: Missing?
    /// Parts that the movie lost when it was loaded. Its sentence is the first of the warnings.
    var lost: Lost?
    let poster: String?
    /// The clip as it would be posted.
    let preview: String?
    /// False: it was changed since, or nobody drew it yet. nil: an older service does not say it.
    var previewIsNow: Bool?
    /// The movie of the clip itself, wide as the stream was. It stands in for a poster and a preview that nobody has drawn.
    var movie: String?
    let sound: [Double]?
    let cover: Cover?
    /// Where it is out, and its views.
    let out: [Out]?
    /// The chat's picture at its peak, and how often it came: the tag "67".
    let emote: Emote?

    struct Making: Decodable, Equatable { let at: Int; let of: Int; let what: String }

    struct Missing: Decodable, Equatable {
        /// "movie-gone"
        let state: String
        let path: String
        /// The site still has it, as far as the app knows.
        let canLoad: Bool
        let whyNot: String?
    }

    struct Lost: Decodable, Equatable {
        /// "This file has 4 holes, 8.2 s are missing. Load it again."
        let say: String
        /// Without what to do, because a button says it.
        let what: String
        /// "Load it again" can bring them back, as far as the app knows.
        let canLoad: Bool
    }

    struct Out: Decodable, Equatable { let platform: String; let views: Int?; var url: String? }
    struct Emote: Decodable, Equatable { let name: String; let picture: String?; let count: Int }

    var id: String { clipId }

    /// How long it is on the stage. Its sound and its marks have the seconds of that.
    var stageSec: Double { playsSec ?? durationSec }

    /// What stands still on the card and on the stage, and what plays there. A frame of the finished clip shows more of it than
    /// one of the wide movie that it was cut from.
    var still: String? { poster ?? (gone == nil ? preview ?? movie : nil) }
    var plays: String? { gone == nil ? preview ?? movie : nil }

    /// The agent that kept or dropped it; nil when the person did, or nobody.
    var agent: String? {
        guard let decidedBy, decidedBy != "you", stage == .kept || stage == .dropped else { return nil }
        return decidedBy.prefix(1).uppercased() + decidedBy.dropFirst()
    }

    /// nil when nothing was measured: somebody cut it by hand, or an old clip has no numbers.
    var reason: ClipsReason? { main }
    var isByHand: Bool { why.isEmpty && origin == "person" }
    /// How many viewers clipped it, or how many clips of it they made, for the rosette.
    var viewers: Int? { why.first { $0.reason == .viewers }?.count }
    var viewersSay: String? {
        why.first { $0.reason == .viewers }.flatMap { row in
            row.count.map { row.counts == "clips" ? "Viewers made \(Plural.count($0, "clip")) of it" : Plural.count($0, "viewer") + " clipped it" }
        }
    }
    /// What happens in it, for the sign at the lower left. Viewers have their own place at the upper right.
    var happens: ClipsReason? { main == .viewers ? nil : main }

    /// "he laughs, 24 clipped it"
    var words: String {
        if why.isEmpty { return heard ?? clippedBy.map { "Clipped by \($0)" } ?? (isByHand ? "Cut by hand" : origin == "compilation" ? "A video of many clips" : "") }
        let own = why.filter { $0.reason != .viewers }.max { $0.score * $0.weight < $1.score * $1.weight }?.say
        // The service says it in a whole sentence; the number is enough beside a face.
        let theirs = why.first { $0.reason == .viewers }.map { $0.theirs ?? $0.say }
        return (main == .viewers ? [theirs] : [own, theirs]).compactMap { $0 }.joined(separator: ", ")
    }

    /// "he laughs 4 times", for a clip that somebody cut by its seconds.
    private var heard: String? {
        guard let main, main == .laugh || main == .shout, let count = marks?.count(where: { $0.reason == main }), count > 0 else { return nil }
        let does = main == .laugh ? "he laughs" : "he shouts"
        return count == 1 ? does : count == 2 ? "\(does) twice" : "\(does) \(count) times"
    }

    /// "laughs, 24 clipped"
    var shortWords: String {
        words.components(separatedBy: ", ").map { part in
            let own = part.hasPrefix("he ") ? String(part.dropFirst(3)) : part
            return own.hasSuffix(" clipped it") ? String(own.dropLast(3)) : own
        }.joined(separator: ", ")
    }

    /// The marks of the hill: what the scan heard, else what the clip was chosen for.
    var hillMarks: [Mark] {
        marks ?? why.filter { $0.reason != .viewers && $0.toSec > $0.fromSec && $0.toSec <= stageSec + 1 }
            .map { Mark(reason: $0.reason, fromSec: $0.fromSec, toSec: $0.toSec, say: $0.say) }
    }
}
