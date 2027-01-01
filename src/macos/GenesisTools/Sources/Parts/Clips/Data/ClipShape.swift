import Foundation

/// The open clip in another shape, such as the 16:9 of a full video. Its words and its cuts are the clip's; what stands on the
/// picture is worked out, and changed, for this shape alone.
struct ClipShape: Equatable {
    /// As the service names it: "16x9".
    let format: String
    /// "16:9"
    let title: String
    /// Width over height.
    let ratio: Double
    /// The video that the clip was opened from, and its place in it.
    let video: String
    let name: String
    let entry: String
}

extension ClipShape {
    /// "16:9", as people say it.
    var numbers: String { format.replacingOccurrences(of: "x", with: ":") }

    init(_ entry: String, in video: ClipsCompilation, _ format: ClipsCompilations.Format) {
        self.init(format: format.id, title: format.title, ratio: format.ratio, video: video.id, name: video.compilation.title, entry: entry)
    }
}

/// Every tool of the editor asks for the clip that is open. While that clip stands in another shape, each question and each change
/// names the shape, so no page has to know of it, and none can change the upright clip by mistake.
@MainActor
final class ShapedBackend: ClipsBackend {
    private let inner: ClipsBackend
    private(set) var place: (clip: String, format: String)?

    init(_ inner: ClipsBackend) { self.inner = inner }

    func put(_ clip: String?, in shape: ClipShape?) { place = clip.flatMap { clip in shape.map { (clip, $0.format) } } }

    /// The methods that take a shape (src/clips/lib/service/shape-doors.ts).
    static func takesShape(_ method: String) -> Bool {
        let one: Set<String> = ["clip.get", "clip.look", "clip.explain", "clip.hook.set", "clip.trim", "clip.words.set", "clip.words.replace", "clip.undo", "clip.redo", "clip.settle",
                                "proposal.set", "proposal.tune", "proposal.reset", "proposal.still", "proposal.apart", "effect.add", "effect.when", "effect.when.try",
                                "captions.styles", "captions.set", "layout.spans", "layout.list", "layout.set", "layout.border", "layout.reset"]
        return one.contains(method) || ["audience.turn", "audience.how", "audience.learn"].contains(method) || method.hasPrefix("item.") || method.hasPrefix("piece.")
    }

    var onSignal: ((ClipsSignal) -> Void)? {
        get { inner.onSignal }
        set { inner.onSignal = newValue }
    }
    var methods: Set<String> { inner.methods }
    func start() { inner.start() }
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws { try await inner.run(method, params) }

    /// A person said that a change may go over what he did by hand. It holds for the calls of that change alone.
    @TaskLocal static var writesOver = false
    /// The methods that take that yes. Each of them refuses with CLIPS_ERRORS.changedInEditor without it.
    static let takeYes: Set<String> = ["clip.look", "captions.set", "proposal.set", "proposal.tune", "layout.set", "layout.border"]

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        let isHere = place.map { Self.takesShape(M.name) && Mirror(reflecting: params).descendant("clipId") as? String == $0.clip } ?? false
        let replaces = Self.writesOver && Self.takeYes.contains(M.name)
        guard isHere || replaces else { return try await inner.call(method, params) }
        return try await inner.call(With<M>.self, .init(params: params, format: isHere ? place?.format : nil, replace: replaces ? true : nil))
    }

    /// The same method with the shape and the yes beside its other fields.
    private enum With<M: ClipsMethod>: ClipsMethod {
        static var name: String { M.name }
        static var patience: Double { M.patience }
        typealias Result = M.Result

        struct Params: Encodable {
            let params: M.Params
            let format: String?
            let replace: Bool?
            private enum Key: String, CodingKey { case format, replace }

            func encode(to encoder: Encoder) throws {
                try params.encode(to: encoder)
                var fields = encoder.container(keyedBy: Key.self)
                try fields.encodeIfPresent(format, forKey: .format)
                try fields.encodeIfPresent(replace, forKey: .replace)
            }
        }
    }
}

extension ClipsAPI {
    /// After a shared tool changed the edit: the change gets its name among the steps, and a cut that was made in another shape
    /// goes into the clip.
    enum Settle: ClipsMethod {
        static let name = "clip.settle"
        struct Params: Encodable { let clipId: String; var name: String? }
        typealias Result = EditAnswer
    }
}

extension ClipsWindowModel {
    /// The width of the picture over its height.
    var stageShape: CGFloat { shape.map { CGFloat($0.ratio) } ?? 9.0 / 16 }
    var isWide: Bool { stageShape > 1 }
    /// The finished picture as numbers that keep its shape.
    var canvasSize: CGSize { CGSize(width: stageShape * 1000, height: 1000) }

    /// A clip in the shape of a video goes out with that video, so nothing of it is exported or posted from here. True when it is one,
    /// and then a sentence says so.
    func isPartOfVideo() -> Bool {
        guard let shape else { return false }
        notice = Notice(text: "Here this clip is a part of “\(shape.name)”. The page of that video makes the file and the post.")
        return true
    }

    /// The same clip as it is by itself. The way back still leads to the video.
    func openUpright() {
        guard let clipID, shape != nil else { return }
        open(clip: clipID)
    }
}
