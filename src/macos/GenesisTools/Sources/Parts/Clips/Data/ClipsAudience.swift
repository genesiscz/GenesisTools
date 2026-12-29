import Foundation

// Who may watch a clip, and every rude word of it by itself: the Swift mirror of src/clips/lib/service/areas/audience.

/// One word that is hidden or that could be, or a scream that is softer or that could be.
struct ClipsRudeWord: Decodable, Equatable, Identifiable {
    enum Maker: String, Decodable { case level, hand }
    let id: String
    /// "word" or "scream"; nil from an older service, which knows only words.
    var kind: String?
    let fromSec: Double
    let toSec: Double
    /// Empty: YouTube left it out, or nobody speaks there.
    let text: String
    /// What stands in its place now, or the word itself.
    var reads: String
    /// Nil: no rude word; a person chose it.
    let level: String?
    let censored: Bool
    /// Of a scream: it is softer.
    var hidden: Bool
    /// When it is hidden, with the room around it.
    var cover: ClipsTimes?
    /// What the level says about it.
    let wanted: Bool
    var by: Maker
    /// The effect that hides it.
    var proposal: String?
    /// How it is hidden; nil while it is heard.
    var mix: ClipsMix?
    /// A person chose this mix for this one word.
    var ownMix: Bool?

    var isScream: Bool { kind == "scream" }

    /// The word in a sentence.
    var name: String { isScream ? "A scream" : text.isEmpty ? censored ? "A word that YouTube left out" : "This place" : "“\(text)”" }

    /// What stands on its bar.
    var shown: String { isScream ? Self.scream(isSoft: hidden) : reads }

    static func scream(isSoft: Bool) -> String { isSoft ? "aaah" : "AAAH" }

    mutating func turn(_ isHidden: Bool) {
        hidden = isHidden
        by = isHidden == wanted ? .level : .hand
        if !isHidden { (reads, mix) = (text, nil) }
    }
}

/// How a word is hidden: its sound, its letters, its picture, and every value that belongs to one of them.
struct ClipsMix: Decodable, Equatable {
    var values: [String: ClipsValue?]

    init(_ values: [String: ClipsValue?] = [:]) { self.values = values }
    init(from decoder: Decoder) throws { values = try decoder.singleValueContainer().decode([String: ClipsValue?].self) }

    subscript(_ id: String) -> ClipsValue? { values[id] ?? nil }
    func with(_ more: [String: ClipsValue?]) -> ClipsMix { ClipsMix(values.merging(more) { _, new in new }) }
}

/// A ready mix, or one that he saved.
struct ClipsMixSet: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let about: String
    let own: Bool
    let values: [String: ClipsValue?]
}

/// Everything that a mix can be made of.
struct ClipsHideWays: Decodable, Equatable {
    struct Way: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        /// The controls that say something only with it.
        let uses: [String]
        /// Why this clip cannot have it.
        var blocked: String?
    }

    static let parts = ["sound", "letters", "picture"]

    let params: [ClipsParam]
    let sounds: [Way]
    let letters: [Way]
    let pictures: [Way]

    /// The three parts, each with the controls that belong to what is chosen in it.
    func params(for mix: ClipsMix) -> [ClipsParam] {
        zip(Self.parts, [sounds, letters, pictures]).flatMap { part, ways in
            let uses = ways.first { $0.id == mix[part]?.text }?.uses ?? []
            return params.filter { $0.id == part } + params.filter { uses.contains($0.id) }
        }
    }
}

struct ClipsAudience: Decodable, Equatable {
    /// One step of the dial, with what it would do to this clip.
    struct Level: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        let about: String
        let hides: [String]
        let shows: [String]
        let say: String
    }

    /// A word that he turned over in clip after clip. It is asked once.
    struct Offer: Decodable, Equatable { let text: String; let rude: Bool; let say: String }

    var level: String
    var levels: [Level]
    var words: [ClipsRudeWord]
    /// What holds now, in one sentence.
    var say: String
    /// So many words are as he said, and not as the level wants them.
    var byHand: Int
    /// The words that are not as the level wants them, and nobody said so: the clip was made before the level.
    var open: [String]
    /// Why that is so, and what a click would do.
    var openSay: String?
    /// How a word is hidden when nobody chose something for it alone, and the ready mix that this is.
    var mix: ClipsMix?
    var set: String?
    var offer: Offer?

    func step(_ id: String) -> Level? { levels.first { $0.id == id } }

    /// A scream is no rude word, so it shows only where somebody or a level does something to it.
    func shows(_ word: ClipsRudeWord, trying step: Level?) -> Bool {
        !word.isScream || word.hidden || word.by == .hand || step?.hides.contains(word.id) == true
    }
}

extension ClipsAPI {
    /// Hides words or lets them be heard: words of the list by their ids, any other one by a second inside it. Without words and
    /// with `hidden` nil the level decides about everything again.
    enum TurnWords: ClipsMethod {
        static let name = "audience.turn"
        struct Params: Encodable {
            let clipId: String
            var ids: [String]?
            var at: [Double]?
            let hidden: Bool?

            private enum Keys: String, CodingKey { case clipId, ids, at, hidden }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(clipId, forKey: .clipId)
                try fields.encodeIfPresent(ids, forKey: .ids)
                try fields.encodeIfPresent(at, forKey: .at)
                // "Nobody said" is a value of its own here, and a missing key would be refused.
                if let hidden { try fields.encode(hidden, forKey: .hidden) } else { try fields.encodeNil(forKey: .hidden) }
            }
        }

        typealias Result = EditAnswer
    }

    /// How words are hidden: one of them, or all without `ids`. A nil value goes back to the usual one.
    enum HideHow: ClipsMethod {
        static let name = "audience.how"
        struct Params: Encodable { let clipId: String; var ids: [String]?; var set: String?; var values: [String: ClipsValue?]? }
        typealias Result = EditAnswer
    }

    enum HideMixes: ClipsMethod {
        static let name = "audience.sets"
        struct Params: Encodable { let clipId: String? }
        struct Result: Decodable, Equatable { var sets: [ClipsMixSet]; let ways: ClipsHideWays }
    }

    /// Two seconds of this clip with a word hidden by a mix. A job makes them when they do not lie ready.
    enum PreviewMix: ClipsMethod {
        static let name = "audience.preview"
        struct Params: Encodable { let clipId: String; let set: String }
        struct Result: Decodable {
            let movie: String?
            let poster: String?
            /// 0...1 of its height: the middle of what a tile has to show, the hidden letters and the mouth.
            var middle: Double?
            let job: ClipsJob?
        }
    }

    enum SaveMix: ClipsMethod {
        static let name = "audience.save"
        struct Params: Encodable { let title: String; let values: [String: ClipsValue?] }
        struct Result: Decodable { let set: ClipsMixSet }
    }

    enum ForgetMix: ClipsMethod {
        static let name = "audience.forget"
        struct Params: Encodable { let set: String }
        struct Result: Decodable { let removed: Bool }
    }

    /// Who watches an account; nil: every clip goes there as it is.
    enum WatchedBy: ClipsMethod {
        static let name = "audience.account"
        struct Params: Encodable {
            let channelId: String
            let platform: String
            let level: String?

            private enum Keys: String, CodingKey { case channelId, platform, level }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(channelId, forKey: .channelId)
                try fields.encode(platform, forKey: .platform)
                if let level { try fields.encode(level, forKey: .level) } else { try fields.encodeNil(forKey: .level) }
            }
        }

        struct Result: Decodable { let channel: ClipsChannel }
    }

    /// What a word is from now on, for this streamer or for all. Nil: he said no, so nobody asks again.
    enum LearnWord: ClipsMethod {
        static let name = "audience.learn"
        enum Scope: String, Encodable { case streamer, all }
        struct Params: Encodable {
            let clipId: String
            let text: String
            let rude: Bool?
            let scope: Scope

            private enum Keys: String, CodingKey { case clipId, text, rude, scope }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(clipId, forKey: .clipId)
                try fields.encode(text, forKey: .text)
                if let rude { try fields.encode(rude, forKey: .rude) } else { try fields.encodeNil(forKey: .rude) }
                try fields.encode(scope, forKey: .scope)
            }
        }

        typealias Result = EditAnswer
    }
}
