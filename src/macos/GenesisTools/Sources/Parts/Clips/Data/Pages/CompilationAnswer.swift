import Foundation

/// The videos that are made of clips: the Swift mirror of src/clips/lib/service/areas/compilation/protocol.ts. A person reads
/// "Videos"; the code keeps the word of the service.
struct ClipsCompilations: Decodable, Equatable {
    struct Row: Decodable, Equatable, Identifiable {
        let id: String
        let title: String
        let format: String
        let entries: Int
        /// Of the finished video, with its cards.
        let durationSec: Double
        let state: ClipsCompilation.State
        /// What stands on the disk of it. An older service says nothing.
        var made: ClipsCompilation.Made?
        let poster: String?
        /// The clip that its last build made.
        let clipId: String?
        let updatedAt: String
    }

    /// The shape of a video: "16x9", "9x16", "1x1".
    struct Format: Decodable, Equatable, Identifiable {
        struct Size: Decodable, Equatable { let width: Double; let height: Double }
        let id: String
        let title: String
        let full: Size

        var ratio: Double { full.height > 0 ? full.width / full.height : 1 }
    }

    /// What a line of a note can name: "{streamer}".
    struct Field: Decodable, Equatable, Identifiable { let id: String; let title: String }

    let compilations: [Row]
    let formats: [Format]
    let fields: [Field]
}

/// One video of clips: its plan, what a build would draw, and what somebody changed in the editor.
struct ClipsCompilation: Decodable, Equatable {
    enum State: String, Decodable {
        case empty, plan, stale, ready, working, failed
        /// A word of a newer service: the plan is there, and nothing more is known.
        init(from decoder: Decoder) throws { self = State(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .plan }
    }

    enum PartState: String, Decodable {
        case have, toMake = "to-make", working, failed
        init(from decoder: Decoder) throws { self = PartState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .toMake }
    }

    struct Note: Decodable, Equatable {
        static let none = "none"
        enum End: String, Codable { case start, end }
        var style: String
        /// Templates: "{streamer}" is filled from the clip.
        var lines: [String]
        var at: End
        var delaySec: Double
        var holdSec: Double
    }

    /// What stands on the disk: nothing, a draft that only plays here, a finished file that the video has moved on from,
    /// or the finished file of the video as it is.
    struct Made: Decodable, Equatable {
        enum Kind: String, Decodable {
            case nothing = "none", draft, changed, finished
            init(from decoder: Decoder) throws { self = Kind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .draft }
        }

        var kind: Kind
        /// Clips that are not as they were in what was made last.
        var changed: Int

        var words: String {
            if kind == .finished { return "Finished" }
            if changed > 0 { return "\(Plural.count(changed, "clip")) changed since" }
            return switch kind {
            case .nothing: "Not drawn yet"
            case .changed: "Changed since it was finished"
            default: "Draft"
            }
        }
    }

    struct Join: Codable, Equatable { var look: String; var ms: Int? }
    /// A caption style of the library, or one of the two words here.
    struct Captions: Codable, Equatable {
        /// As each clip has them.
        static let own = "own"
        static let none = "none"
        var style: String
    }

    /// How a card is drawn. What is absent follows the video.
    struct CardLook: Codable, Equatable {
        var color: String?
        /// Clips whose heads stand on it. Absent: one of each streamer. Empty: nobody.
        var heads: [String]?
        /// A picture of the person's own, in the place of all of it.
        var picture: String?
        var isUsual: Bool { self == CardLook() }
    }

    struct Intro: Codable, Equatable { var title: String; var subtitle: String?; var seconds: Double; var look: CardLook? }
    struct End: Codable, Equatable { var text: String; var link: String?; var seconds: Double; var look: CardLook? }
    struct Music: Codable, Equatable { var file: String; var volume: Double }
    struct Loudness: Codable, Equatable { var lufs: Double }

    /// The plan as it is saved. Its entries stand in `ClipsCompilation.entries`, each with what it shows.
    struct Plan: Decodable, Equatable {
        struct Defaults: Decodable, Equatable { var note: Note; var transition: Join; var captions: Captions? }
        let id: String
        var title: String
        var format: String
        var defaults: Defaults
        var intro: Intro?
        var end: End?
        var music: Music?
        var loudness: Loudness
        /// Who may watch all of it: one level for every clip. Nil: each clip keeps its own.
        var audience: String?
        /// "out": only the voices play in the clips that have music. Nil comes from a service that cannot do it.
        var clipMusic: String?
    }

    struct Span: Codable, Equatable { var fromSec: Double; var toSec: Double }

    struct Entry: Decodable, Equatable, Identifiable {
        struct Clip: Decodable, Equatable {
            let title: String
            let streamer: String?
            let poster: String?
            /// As its own edit plays it, before the trim.
            let durationSec: Double
            /// Why it cannot play any more.
            let gone: String?
        }

        struct Part: Decodable, Equatable { var draft: PartState; var full: PartState }
        struct Chapter: Decodable, Equatable { let atSec: Double; let title: String }

        struct ShownNote: Decodable, Equatable {
            var style: String
            var lines: [String]
            var at: Note.End
            var delaySec: Double
            var holdSec: Double
            /// The words in the picture. Empty: nothing of them is known, so there is no note.
            var filled: [String]
            /// Changed in the editor. The plan leaves it until "Reset".
            var byHand: Bool
        }

        struct ShownJoin: Decodable, Equatable { var look: String; var ms: Int; var byHand: Bool }
        /// "in-style", "own", "by-hand" (changed in the clip), "no-style" (it is not in the library any more) or "none".
        struct ShownCaptions: Decodable, Equatable { var style: String; var state: String }
        /// What the music of the clip itself does here. `stays`: the voice cannot be taken out of it well enough.
        enum OwnMusic: String, Decodable {
            case none, plays, out, stays, unknown
            init(from decoder: Decoder) throws { self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown }
        }

        struct Shows: Decodable, Equatable {
            var note: ShownNote
            var captions: ShownCaptions?
            var music: OwnMusic?
            /// How it comes in. Nil for the first one, which follows nothing.
            var transition: ShownJoin?
        }

        let id: String
        let clipId: String
        /// Its own choice; nil: the one of the whole video.
        var note: Note?
        var transition: Join?
        var captions: Captions?
        let clip: Clip
        var playsSec: Double
        var startsSec: Double
        /// The trim on the clock of `clip.durationSec`: what a hand drags.
        var played: Span
        let face: String
        var part: Part
        var shows: Shows
        var chapter: Chapter?
    }

    struct ByHand: Decodable, Equatable, Identifiable {
        let item: String
        let entry: String?
        /// "The note of The bridge"
        let say: String
        var id: String { item }
    }

    struct ToRender: Decodable, Equatable {
        struct One: Decodable, Equatable { var parts: Int; var seconds: Double; var say: String }
        var draft: One
        var full: One
    }

    struct Chapters: Decodable, Equatable {
        var chapters: [Entry.Chapter]
        var text: String
        var why: String?
    }

    var compilation: Plan
    /// False while nobody gave the video a title. An older service says nothing.
    var named: Bool?
    var state: State
    /// Absent from an older service.
    var made: Made?
    let clipId: String?
    var durationSec: Double
    var entries: [Entry]
    var toRender: ToRender
    var byHand: [ByHand]
    var chapters: Chapters
    var undo: String?
    var redo: String?
    let jobId: String?

    var id: String { compilation.id }
}

/// A style of the library that a note or a join can take (src/utils/recording-editor/style-library). Its look belongs to the
/// renderer, so this window reads only the name.
struct ClipsStyle: Decodable, Equatable, Identifiable {
    struct Transition: Decodable, Equatable { let ms: Int }
    let id: String
    let title: String
    var about: String?
    let owner: String
    /// "text" or "transition".
    let kind: String
    var transition: Transition?
}

extension ClipsAPI {
    struct CompilationRef: Encodable { let id: String }

    enum CompilationList: ClipsMethod {
        static let name = "compilation.list"
        typealias Params = None
        typealias Result = ClipsCompilations
    }

    enum CompilationNew: ClipsMethod {
        static let name = "compilation.new"
        struct Params: Encodable { var title: String?; let format: String; let clipIds: [String] }
        typealias Result = ClipsCompilation
    }

    enum CompilationGet: ClipsMethod {
        static let name = "compilation.get"
        typealias Params = CompilationRef
        typealias Result = ClipsCompilation
    }

    /// One change is one step of Undo, and it answers the whole plan.
    enum CompilationSet: ClipsMethod {
        static let name = "compilation.set"
        struct Params: Encodable { let id: String; let change: [String: ClipsJSON] }
        typealias Result = ClipsCompilation
    }

    /// Gives elements that were changed in the editor back to the plan.
    enum CompilationReset: ClipsMethod {
        static let name = "compilation.reset"
        struct Params: Encodable { let id: String; let items: [String] }
        typealias Result = ClipsCompilation
    }

    enum CompilationUndo: ClipsMethod {
        static let name = "compilation.undo"
        typealias Params = CompilationRef
        typealias Result = ClipsCompilation
    }

    enum CompilationRedo: ClipsMethod {
        static let name = "compilation.redo"
        typealias Params = CompilationRef
        typealias Result = ClipsCompilation
    }

    enum CompilationForget: ClipsMethod {
        static let name = "compilation.forget"
        typealias Params = CompilationRef
        struct Result: Decodable { let compilations: [ClipsCompilations.Row] }
    }

    /// `status` "confirm": the new movie has no place for something that a person did in the editor, so it asks first.
    struct CompilationStarted: Decodable, Equatable {
        let status: String
        let jobId: String?
        let lost: [String]?
        let touched: [String]?
        let question: String?
    }

    /// The two lists of the question that a person answered with yes, sent back with the yes.
    struct CompilationSeen: Encodable, Equatable {
        let lost: [String]
        let touched: [String]
    }

    enum CompilationBuild: ClipsMethod {
        static let name = "compilation.build"
        /// `confirmed` is a person's yes, so it is only ever true or left out.
        struct Params: Encodable { let id: String; let quality: String; var confirmed: Bool?; var seen: CompilationSeen?; var front: String? }
        typealias Result = CompilationStarted
    }

    enum CompilationExport: ClipsMethod {
        static let name = "compilation.export"
        struct Params: Encodable { let id: String; var confirmed: Bool?; var seen: CompilationSeen?; var front: String? }
        typealias Result = CompilationStarted
    }

    /// The edit of one clip in the shape of the video, as a file that the editor opens.
    enum CompilationFace: ClipsMethod {
        static let name = "compilation.face"
        struct Params: Encodable { let id: String; let entry: String }
        struct Result: Decodable { let clipId: String; let format: String; let edit: String; let face: String }
    }

    /// The whole clip of an entry as a movie in the shape of the video, in seconds of the clip as it plays.
    enum CompilationMovie: ClipsMethod {
        static let name = "compilation.movie"
        struct Params: Encodable { let id: String; let entry: String }
        struct Result: Decodable { let path: String; let seconds: Double }
    }

    /// The intro or the end as it is drawn now, also before a build.
    enum CompilationCard: ClipsMethod {
        static let name = "compilation.card"
        struct Params: Encodable { let id: String; let card: String; let width: Int }
        struct Result: Decodable { let path: String }
    }

    enum StylesList: ClipsMethod {
        static let name = "styles.list"
        struct Params: Encodable { var kind: String?; var use: String? }
        struct Result: Decodable { let styles: [ClipsStyle] }
    }
}
