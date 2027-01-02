import Foundation

/// The answer `view` of the service (src/video/measure/view.ts). Each text and number is ready to show; this side computes none.
struct ReadoutData: Decodable, Equatable {
    struct Movie: Decodable, Equatable {
        enum State: String, Decodable { case there, changed, gone }
        let path: String
        let name: String
        let seconds: Double
        /// The part that is measured.
        let fromSec: Double
        let toSec: Double
        let state: State
    }

    struct Lane: Decodable, Equatable, Identifiable {
        struct Usual: Decodable, Equatable {
            let value: Double
            let says: String
        }
        let id: String
        let title: String
        let of: String
        let unit: String
        let digits: Int
        let usual: Usual?
        let low: Double
        let high: Double
        /// Even steps over the part; nil where nobody could read a value.
        let values: [Double?]
    }

    /// The curves of a part of the movie.
    struct Part: Decodable, Equatable {
        let fromSec: Double
        let toSec: Double
        let lanes: [Lane]
    }

    struct Row: Decodable, Equatable, Identifiable {
        let id: String
        let clue: String
        let of: String
        /// Whose it is, in words.
        let who: String
        let fromSec: Double
        let toSec: Double
        let at: String
        let title: String
        let value: String
        let error: String
        let against: String?
        let rule: String
        let basis: String
        let assumes: [String]
        let chance: String?
        let standsOut: Bool
        let quote: String?
    }

    struct Mark: Decodable, Equatable, Identifiable {
        struct Quote: Decodable, Equatable {
            let at: String
            let quote: String
        }
        let id: String
        let clue: String
        let asks: String
        let quotes: [Quote]
        let by: String
        let agreed: Bool?
        let source: String?
    }

    struct Meter: Decodable, Equatable {
        struct Share: Decodable, Equatable, Identifiable {
            enum Lean: String, Decodable { case towards, away, nothing }
            let clue: String
            let title: String
            let counts: Bool
            let leans: Lean
            let says: String
            let part: Double
            let because: String
            var id: String { clue }
        }
        let title: String
        let value: Double?
        let low: Double?
        let high: Double?
        let lines: [String]
        let shares: [Share]
        let means: String
        let tested: String
    }

    struct Question: Decodable, Equatable, Identifiable {
        enum Answer: String, Decodable { case yes, no }
        let id: String
        let asks: String
        let because: String
        /// What a model answered and nobody agreed with yet.
        let offered: String?
        /// nil: still open.
        let answer: Answer?
    }

    /// What a model or a person wrote into the fields of the judge file.
    struct Blank: Decodable, Equatable {
        struct Proof: Decodable, Equatable {
            let id: String?
            let why: String
        }
        let description: String?
        let proofs: [Proof]
        let against: [Proof]
        let confidence: Double?
        let settles: String?
        var isEmpty: Bool { description == nil && proofs.isEmpty && against.isEmpty }
    }

    struct Moment: Decodable, Equatable, Identifiable {
        let id: String
        let at: String
        let fromSec: Double
        let toSec: Double
        let speaker: String
        let question: String?
        let said: String?
        let meter: Meter
        /// Every question for a person, the answered ones too, in an order that stays.
        let questions: [Question]
        let rows: [String]
        let marks: [Mark]
        let judge: Blank
        func holds(_ second: Double) -> Bool { fromSec <= second && second < toSec }
        /// "B" of "speaker:B/85.0", as the commands name a voice.
        var voice: String { String(id.prefix { $0 != "/" }.drop { $0 != ":" }.dropFirst()) }
    }

    struct Clue: Decodable, Equatable, Identifiable {
        enum State: String, Decodable, CaseIterable { case read, nothing, missing, reader, card }
        struct Belief: Decodable, Equatable {
            let says: String
            let truth: String
        }
        struct Rule: Decodable, Equatable {
            let detector: String
            let title: String
            let say: String
            /// How often it was right on material whose answer is known.
            let proof: [String]
        }
        struct Source: Decodable, Equatable {
            struct Quote: Decodable, Equatable {
                let `where`: String
                let quote: String
            }
            let authors: String
            let year: Int
            let title: String
            let url: String
            let read: String
            let quotes: [Quote]
        }
        let id: String
        let title: String
        let state: State
        let because: String?
        let shows: String
        let showsNot: String
        let strength: String
        let evidence: String
        let belief: Belief?
        let usualCauses: [String]
        let rules: [Rule]
        let rows: [String]
        let standOut: Int
        let sources: [Source]
        let judge: Blank
    }

    struct Refused: Decodable, Equatable {
        let place: String
        let because: [String]
    }

    struct Run: Decodable, Equatable {
        enum Kind: String, Codable { case run, conclude }
        enum State: String, Decodable { case running, done, stopped, failed }
        let analysis: String
        let kind: Kind
        let state: State
        let message: String
        let share: Double
    }

    let id: String
    let movie: Movie
    let speakers: Int?
    /// The names that a person gave, by the letter of the voice.
    let people: [String: String]
    let isMeasured: Bool
    let lanes: [Lane]
    let moments: [Moment]
    let rows: [Row]
    let marks: [Mark]
    let clues: [Clue]
    let judgedBy: String?
    let judge: Blank
    let refused: [Refused]
    let run: Run?
}

/// A row of the list at the left.
struct ReadoutAnalysis: Decodable, Equatable, Identifiable {
    let id: String
    let movie: String
    /// nil: nobody measured it yet.
    let readings: Int?
    var name: String { (movie as NSString).lastPathComponent }
}

/// What can be measured in a movie, before anything ran.
struct ReadoutPreflight: Decodable, Equatable {
    struct Can: Decodable, Equatable, Identifiable {
        enum Answer: String, Decodable { case yes, weak, no }
        let detector: String
        let title: String
        let answer: Answer
        let because: String
        var id: String { detector }
    }
    let can: [Can]
    /// What only a person can say. The number of people has its own picker, so the window does not ask for it again.
    struct Ask: Decodable, Equatable, Identifiable {
        let id: String
        let says: String
        let command: String
    }
    let askFirst: [Ask]
}
