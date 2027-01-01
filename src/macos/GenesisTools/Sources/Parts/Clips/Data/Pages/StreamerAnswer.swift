import Foundation

/// A streamer as his own page shows him.
struct ClipsStreamerPage: Decodable, Equatable {
    struct Last: Decodable, Equatable { let at: String; let durationSec: Double }
    /// May I clip him? The answer, his own words and where they stand.
    struct May: Decodable, Equatable {
        let say: String
        let quote: String?
        let url: String?
        /// The day on which he said it, and his words in English.
        var date: String?
        var translation: String?
        /// How: "speech", "comment" or "page", and the second of the video.
        var `where`: String?
        var atSec: Double?
    }

    let row: ClipsStreamerRow
    let sites: [String]
    let last: Last?
    let recordings: Int
    let may: May
    let face: ClipCard.Cover?
    let neverCutOut: Bool?
    /// Other names of his that a person put to him.
    var names: [String]?
    var namesClippers: Bool?
}

struct ClipsRecordingRow: Decodable, Equatable, Identifiable {
    let recordingId: String
    let title: String
    let startedAt: String?
    let durationSec: Double
    let chat: [Double]?
    let moments: Int
    let clips: Int
    let note: String?
    var id: String { recordingId }
}

/// What counts as a moment for one streamer, tried on his last stream.
struct ClipsMomentRules: Decodable, Equatable {
    struct Rule: Decodable, Equatable, Identifiable {
        let reason: ClipsReason
        let title: String
        /// 0 is never, 3 is always.
        var dots: Int
        var beforeSec: Double
        var afterSec: Double
        /// Where the value comes from: "app", "all" or "streamer".
        let layer: String
        var id: ClipsReason { reason }
    }

    struct Word: Decodable, Equatable, Identifiable {
        let word: String
        /// "chat" or "he".
        let who: String
        let picture: String?
        /// How many peaks it made in that stream.
        let peaks: Int
        let on: Bool
        /// He added it himself.
        let own: Bool
        let curve: [Double]?
        var id: String { who + ":" + word }
    }

    /// The sound around the last peak, which is second 0.
    struct Near: Decodable, Equatable { let sound: [Double]; let fromSec: Double; let toSec: Double }
    struct Source: Decodable, Equatable { let recordingId: String; let title: String }

    let from: Source?
    let chat: [Double]?
    var reasons: [Rule]
    let words: [Word]
    let near: Near?
}

extension ClipsAPI {
    struct StreamerRef: Encodable { let streamer: String }

    enum Streamer: ClipsMethod {
        static let name = "streamer.get"
        typealias Params = StreamerRef
        typealias Result = ClipsStreamerPage
    }

    enum StreamerRecordings: ClipsMethod {
        static let name = "streamer.recordings"
        typealias Params = StreamerRef
        struct Result: Decodable { let recordings: [ClipsRecordingRow] }
    }

    enum Watch: ClipsMethod {
        static let name = "streamer.watch"
        struct Params: Encodable { let streamer: String; var after: ClipsStreamerRow.After?; var count: Int?; var watched: Bool? }
        struct Result: Decodable { let streamers: [ClipsStreamerRow] }
    }

    enum Moments: ClipsMethod {
        static let name = "moments.get"
        typealias Params = StreamerRef
        typealias Result = ClipsMomentRules
    }

    /// Without a streamer it holds for all of them, and then the field is written as null.
    enum SetMoments: ClipsMethod {
        static let name = "moments.set"
        struct Params: Encodable {
            let streamer: String?
            let reason: ClipsReason
            var dots: Int?
            var beforeSec: Double?
            var afterSec: Double?

            private enum Keys: String, CodingKey { case streamer, reason, dots, beforeSec, afterSec }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(streamer, forKey: .streamer)
                try fields.encode(reason, forKey: .reason)
                try fields.encodeIfPresent(dots, forKey: .dots)
                try fields.encodeIfPresent(beforeSec, forKey: .beforeSec)
                try fields.encodeIfPresent(afterSec, forKey: .afterSec)
            }
        }
        typealias Result = ClipsMomentRules
    }

    enum SetWord: ClipsMethod {
        static let name = "moments.word"
        struct Params: Encodable {
            let streamer: String?
            let word: String
            let who: String
            /// nil takes an own word away.
            let on: Bool?

            private enum Keys: String, CodingKey { case streamer, word, who, on }

            func encode(to encoder: Encoder) throws {
                var fields = encoder.container(keyedBy: Keys.self)
                try fields.encode(streamer, forKey: .streamer)
                try fields.encode(word, forKey: .word)
                try fields.encode(who, forKey: .who)
                try fields.encode(on, forKey: .on)
            }
        }
        typealias Result = ClipsMomentRules
    }
}
