import Foundation

// MARK: - The sources of a meeting: the Swift mirror of `meeting.sources` (src/meetings/lib/source-report-schema.ts).

/// What each source of a meeting gave. Every text comes from the service, so a new source needs no change here.
struct MeetingSourcesReport: Decodable, Equatable {
    struct Fact: Decodable, Equatable, Identifiable {
        /// How much of the meeting a source covers. A value of a newer service reads as `part`, so its text is not dimmed.
        enum State: String, Decodable {
            case whole, part, none

            init(from decoder: Decoder) throws {
                self = State(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .part
            }
        }

        let fact: String
        let label: String
        let state: State
        let text: String
        var id: String { fact }
    }

    struct Source: Decodable, Equatable, Identifiable {
        let id: String
        let label: String
        /// Its words are the lines of the transcript.
        let ownsWords: Bool
        let facts: [Fact]
    }

    let meeting: String
    let sources: [Source]
    /// The facts that all sources together do not cover.
    let incomplete: [String]
    let summary: String

    /// One source that lacks nothing: there is nothing to look at.
    var isPlain: Bool { sources.count <= 1 && incomplete.isEmpty }
}

extension MeetingsAPI {
    /// `meeting.sources`: it reads what was saved and measures nothing.
    enum Sources: MeetingsServiceMethod {
        static let name = "meeting.sources"
        struct Params: Codable, Equatable { var meeting: String }
        typealias Result = MeetingSourcesReport
    }
}
