import Foundation

/// A story that a reader found in his words (src/clips/lib/reader/reader-check.ts): the sentence that carries it, and the
/// parts that are enough to tell it.
struct ClipsTold: Decodable, Equatable {
    struct Part: Decodable, Equatable { let fromSec: Double; let toSec: Double; let role: String }

    /// Word for word, and the second in which it begins.
    let quote: String
    let quoteSec: Double
    let hook: String?
    /// What a stranger must know; empty when nothing.
    let context: String
    let parts: [Part]
}

/// What is known of his words in a whole recording, and who would read them.
struct ClipsReading: Decodable, Equatable {
    /// `from` is nil when nobody wrote his words down. `share` is how much of the recording they cover.
    struct Words: Decodable, Equatable { let from: String?; let say: String; let share: Double? }
    /// `account`: whose Claude plan it uses; nil when nobody may read yet, and `needs` says why.
    struct Plan: Decodable, Equatable { let isDone: Bool; let account: String?; let needs: String? }

    let words: Words
    let plan: Plan?
    let job: ClipsJob?
}

extension ClipsAPI {
    /// Without `confirmed` it answers what a reading would use, and reads nothing.
    enum ReadRecording: ClipsMethod {
        static let name = "recording.read"
        struct Params: Encodable { let vodId: String; var confirmed: Bool? }
        typealias Result = ClipsReading
    }
}
