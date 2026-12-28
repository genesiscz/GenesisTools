import Foundation

// Who may watch a clip, and every rude word of it by itself: the Swift mirror of src/clips/lib/service/areas/audience.

/// One word that is hidden, or that could be.
struct ClipsRudeWord: Decodable, Equatable, Identifiable {
    enum Maker: String, Decodable { case level, hand }
    let id: String
    let fromSec: Double
    let toSec: Double
    /// Empty: YouTube left it out, or nobody speaks there.
    let text: String
    /// What stands in its place now, or the word itself.
    var reads: String
    /// Nil: no rude word; a person chose it.
    let level: String?
    let censored: Bool
    var hidden: Bool
    /// When it is hidden, with the room around it.
    var cover: ClipsTimes?
    /// What the level says about it.
    let wanted: Bool
    var by: Maker
    /// The effect that hides it.
    var proposal: String?

    /// The word in a sentence.
    var name: String { text.isEmpty ? censored ? "A word that YouTube left out" : "This place" : "“\(text)”" }

    mutating func turn(_ isHidden: Bool) {
        hidden = isHidden
        by = isHidden == wanted ? .level : .hand
        if !isHidden { reads = text }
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

    var level: String
    var levels: [Level]
    var words: [ClipsRudeWord]
    /// What holds now, in one sentence.
    var say: String
    /// So many words are as he said, and not as the level wants them.
    var byHand: Int
    /// The words that are not as the level wants them, and nobody said so: the clip was made before the level.
    var open: [String]

    func step(_ id: String) -> Level? { levels.first { $0.id == id } }
}

extension ClipsAPI {
    /// Hides words or lets them be heard. `at` is a second in each of them; without it and with `hidden` nil the level
    /// decides about everything again.
    enum TurnWords: ClipsMethod {
        static let name = "audience.turn"
        struct Params: Encodable {
            let clipId: String
            var at: [Double]?
            let hidden: Bool?

            private enum Keys: String, CodingKey { case clipId, at, hidden }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(clipId, forKey: .clipId)
                try fields.encodeIfPresent(at, forKey: .at)
                // "Nobody said" is a value of its own here, and a missing key would be refused.
                if let hidden { try fields.encode(hidden, forKey: .hidden) } else { try fields.encodeNil(forKey: .hidden) }
            }
        }

        typealias Result = EditAnswer
    }
}
