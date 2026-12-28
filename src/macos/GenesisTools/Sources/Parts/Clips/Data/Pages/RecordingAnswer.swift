import Foundation

/// How often each word came in a recording, one count for each step.
struct ClipsRecordingWords: Decodable, Equatable {
    struct Word: Decodable, Equatable {
        let word: String
        /// "chat" or "he".
        let who: String
        let picture: String?
        let counts: [Double]
    }

    let messages: Int?
    let stepSec: Double
    let words: [Word]
}

/// The sound and the chat around one moment, finer than the curve of the whole recording.
struct ClipsNear: Decodable, Equatable { let sound: [Double]?; let chat: [Double]? }

extension ClipsAPI {
    enum RecordingWords: ClipsMethod {
        static let name = "recording.words"
        typealias Params = VodRef
        typealias Result = ClipsRecordingWords
    }

    enum RecordingNear: ClipsMethod {
        static let name = "recording.near"
        struct Params: Encodable { let vodId: String; let fromSec: Double; let toSec: Double }
        typealias Result = ClipsNear
    }

    /// Reads the voice, the game or the face over the whole recording. With `planOnly` it says how long that takes and starts
    /// nothing; it starts after the word of a person.
    enum Measure: ClipsMethod {
        static let name = "recording.measure"
        struct Params: Encodable { let vodId: String; let groups: [String]; var planOnly: Bool?; var confirmed: Bool? }
        struct Result: Decodable {
            struct Plan: Decodable { let seconds: Double; let say: String }
            let plan: Plan
            let job: ClipsJob?
        }
    }
}
