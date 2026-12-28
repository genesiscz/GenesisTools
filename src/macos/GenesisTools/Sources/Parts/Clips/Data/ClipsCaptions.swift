import Foundation

// The styles of the captions as data: the Swift mirror of src/clips/lib/service/captions-protocol.ts.

struct ClipsCaptions: Decodable, Equatable {
    struct Group: Decodable, Equatable, Identifiable { let id: String; let title: String }

    struct Style: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        let group: String
        let about: String
        /// A person saved it.
        let own: Bool
        /// Some words in this style on a clear ground; nil until it was drawn.
        let picture: String?
        let values: [String: ClipsValue?]
    }

    /// Where the captions stand, and what they go along with.
    struct Follow: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        let about: String
        /// Why this clip cannot have it.
        let blocked: String?
    }

    struct Chosen: Decodable, Equatable {
        var styleId: String
        var follow: String
        /// The controls that a person moved.
        var changes: [String: ClipsValue?]
        /// The whole look, with the style that it is a copy of; nil from a service that is older than this window.
        var look: LookValue?
    }

    let groups: [Group]
    let styles: [Style]
    let params: [ClipsParam]
    let follows: [Follow]
    /// nil for a clip without captions.
    var chosen: Chosen?
    /// What an example says in the previews, because nobody says a word in this clip; nil when he speaks himself.
    var example: String?
    /// Two or three words that he says in this clip, or of the example.
    var phrase: String?
}

extension ClipsAPI {
    enum CaptionStyles: ClipsMethod {
        static let name = "captions.styles"
        struct Params: Encodable { let clipId: String? }
        typealias Result = ClipsCaptions
    }

    /// Two seconds of this clip in a style. A job makes them when they do not lie ready.
    enum PreviewStyle: ClipsMethod {
        static let name = "captions.preview"
        static let picturesJob = "captions.pictures"
        struct Params: Encodable { let clipId: String; let styleId: String }
        struct Result: Decodable { let movie: String?; let poster: String?; let job: ClipsJob? }
    }

    enum SetCaptions: ClipsMethod {
        static let name = "captions.set"
        enum Scope: String, Encodable { case creator, all }
        struct Params: Encodable {
            let clipId: String
            var styleId: String?
            var follow: String?
            var changes: [String: ClipsValue]?
            var remember: Scope?
            /// A whole look for all lines, in place of the single controls.
            var look: LookValue?
            /// Writes over what a person changed by hand; only ever true or left out.
            var replace: Bool?
            /// Takes the captions out, and their style and values rest. Only ever true or left out.
            var off: Bool?
        }
        typealias Result = EditAnswer
    }

    enum SaveStyle: ClipsMethod {
        static let name = "captions.save"
        struct Params: Encodable { let title: String; let styleId: String; let changes: [String: ClipsValue] }
        struct Result: Decodable { let style: ClipsCaptions.Style }
    }

    enum ForgetStyle: ClipsMethod {
        static let name = "captions.forget"
        struct Params: Encodable { let styleId: String }
        struct Result: Decodable { let removed: Bool }
    }
}
