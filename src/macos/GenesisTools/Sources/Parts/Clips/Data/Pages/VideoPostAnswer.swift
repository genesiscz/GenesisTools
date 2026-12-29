import Foundation

/// The title, the text and the picture of a video: the Swift mirror of
/// src/clips/lib/service/areas/video-post/protocol.ts.
struct VideoPost: Decodable, Equatable {
    struct Choice: Codable, Equatable {
        var entry: String
        /// A second of the clip's own movie.
        var atSec: Double
        var text: String
        var look: String
        /// Absent: the colour of the look.
        var color: String?
        /// Clips whose heads stand on it.
        var heads: [String]?

        var fields: ClipsJSON {
            var fields: [String: ClipsJSON] = ["entry": .text(entry), "atSec": .number(atSec), "text": .text(text), "look": .text(look)]
            if let color { fields["color"] = .text(color) }
            if let heads { fields["heads"] = .list(heads.map(ClipsJSON.text)) }
            return .fields(fields)
        }
    }

    struct Drawn: Decodable, Equatable {
        let path: String
        let choice: Choice
    }

    struct Words: Codable, Equatable { let title: String; let text: String }
    struct Look: Decodable, Equatable, Identifiable { let id: String; let title: String; let color: String }

    struct Source: Decodable, Equatable, Identifiable {
        let entry: String
        let clipId: String
        let title: String
        let durationSec: Double
        let hasHead: Bool

        var id: String { entry }
    }

    struct Picture: Decodable, Equatable {
        let chosen: Drawn?
        let proposals: [Drawn]
        let looks: [Look]
        let colors: [String]
        let entries: [Source]
        let why: String?
    }

    let id: String
    let title: String
    let titles: [String]
    let text: String
    let made: Words
    let saved: Bool
    let chapters: String
    /// Where the words come from, for the page.
    let source: String
    let thumbnail: Picture
}

extension ClipsAPI {
    enum CompilationPost: ClipsMethod {
        static let name = "compilation.post"
        static let patience = 120.0
        struct Params: Encodable { let id: String }
        typealias Result = VideoPost
    }

    enum CompilationThumbnail: ClipsMethod {
        static let name = "compilation.thumbnail"
        static let patience = 60.0
        struct Params: Encodable { let id: String; let choice: VideoPost.Choice }
        typealias Result = VideoPost.Drawn
    }
}
