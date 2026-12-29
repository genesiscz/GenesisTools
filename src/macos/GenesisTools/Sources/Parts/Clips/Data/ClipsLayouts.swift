import Foundation

// The scenes and the layouts of a clip as data: the Swift mirror of src/clips/lib/service/layout-protocol.ts.

/// A part of the streamer's picture that a layout can show.
enum ClipsPart {
    static let titles = ["camera": "Camera", "game": "Game", "camera-2": "Second camera", "camera-person": "One person", "camera-person-2": "The other person", "game-2": "Second game", "detail": "Detail", "picture": "Whole picture"]
    static func title(_ id: String) -> String { titles[id] ?? id }
}

/// One way to build the finished picture, worked out for one scene of this clip.
struct ClipsLayout: Decodable, Equatable, Identifiable {
    /// A part of the source at its place in the finished picture, both 0...1.
    struct Part: Decodable, Equatable {
        enum Shape: String, Decodable { case rect, rounded, circle }
        let id: String
        let title: String
        var source: ClipsBox
        var canvas: ClipsBox
        let shape: Shape
        /// A blurred copy that only fills the canvas.
        let soft: Bool
        /// It lies on another part.
        let over: Bool
        /// The finished picture takes the shape of its box, and not the other way round.
        let anyShape: Bool
    }

    let id: String
    let title: String
    let about: String
    /// The boxes that it cannot be without.
    let needs: [String]
    /// Why this scene cannot have it, in one sentence.
    let blocked: String?
    /// From the bottom to the top.
    var parts: [Part]
    let params: [ClipsParam]
    var values: [String: ClipsValue?]
    /// What a careful editor would say about it here.
    let warnings: [String]

    func value(_ id: String) -> ClipsValue? { values[id] ?? nil }
}

/// A stretch of the clip in which the streamer's picture is arranged in one way.
struct ClipsScene: Decodable, Equatable, Identifiable {
    enum Origin: String, Decodable { case found, remembered, hand }
    struct Known: Decodable, Equatable { let id: String; let title: String }

    let id: String
    let fromSec: Double
    let toSec: Double
    /// A second that shows it well.
    let atSec: Double
    var layout: String
    /// A person chose the layout. Else the choice for the whole clip decides.
    let chosen: Bool
    /// Where each part stands in the source; nil inside: it is not in the picture.
    var boxes: [String: ClipsBox?]
    /// What a person set in the layout.
    var values: [String: ClipsValue]?
    let found: [String: ClipsBox?]
    let byHand: [String]
    let sure: Double
    /// One sentence for the mark on the timeline.
    let say: String
    let by: Origin
    let known: Known?

    func box(_ part: String) -> ClipsBox? { boxes[part] ?? nil }
    func found(_ part: String) -> ClipsBox? { found[part] ?? nil }
    func holds(_ second: Double) -> Bool { fromSec <= second && second < toSec }
    /// The finder was not sure, and nobody has looked at it yet.
    var isUnsure: Bool { sure < 0.6 && by == .found }
}

// MARK: A layout under a hand

extension ClipsLayout {
    /// The layout with what a hand moves now, drawn before the service has worked it out.
    func following(boxes: [String: ClipsBox], values new: [String: ClipsValue], in all: [String: ClipsBox?], source shape: Double, canvas ratio: Double = SourceParts.canvas) -> ClipsLayout {
        guard !boxes.isEmpty || !new.isEmpty else { return self }
        var next = self
        for (id, value) in new { next.values[id] = value }
        if let height = new["height"]?.number { next.setRow(of: "camera", height: height) }
        if let card = next.parts.firstIndex(where: \.over) {
            let ratio = next.parts[card].canvas.height / max(0.001, next.parts[card].canvas.width), middle = next.parts[card].canvas.middle
            if let width = new["width"]?.number { next.parts[card].canvas = ClipsBox(x: 0, y: 0, width: width, height: width * ratio).around(middle).inside }
            if let place = new["place"]?.place { next.parts[card].canvas = next.parts[card].canvas.around(place).inside }
        }
        for part in parts where part.anyShape && !part.soft {
            guard let box = boxes[part.id] else { continue }
            next.setRow(of: part.id, height: part.canvas.width * box.height / max(0.001, box.width * shape) * ratio)
        }
        for (index, before) in parts.enumerated() where !before.soft {
            let box = boxes[before.id], canvas = next.parts[index].canvas
            guard box != nil || canvas != before.canvas else { continue }
            let bounds = box ?? (all[before.id] ?? nil).flatMap { $0.holds(before.source) ? $0 : nil } ?? SourceParts.whole
            let aspect = canvas.width / max(0.001, canvas.height) * ratio / shape
            // A box that is drawn is shown whole; one that only gets another place keeps how close it is.
            next.parts[index].source = SourceParts.fitted(shape: aspect, in: bounds, zoom: box == nil ? SourceParts.zoom(before.source, in: bounds) : 1,
                                                          around: box == nil ? before.source.middle : bounds.middle)
        }
        return next
    }

    /// The parts that stand side by side with this one get another height, and the other rows share what is left.
    private mutating func setRow(of id: String, height: Double) {
        let flat = parts.indices.filter { !parts[$0].over && !parts[$0].soft }
        guard let own = flat.first(where: { parts[$0].id == id }).map({ parts[$0].canvas }) else { return }
        let rows = Dictionary(grouping: flat) { parts[$0].canvas.y }.sorted { $0.key < $1.key }.map(\.value)
        let heights = rows.map { parts[$0[0]].canvas.height }
        let whole = heights.reduce(0, +), next = min(whole, max(0.05, height)), rest = max(0.001, whole - own.height)
        var top = parts[rows[0][0]].canvas.y
        for (row, old) in zip(rows, heights) {
            let now = parts[row[0]].canvas.y == own.y ? next : old * (whole - next) / rest
            for index in row { (parts[index].canvas.y, parts[index].canvas.height) = (top, now) }
            top += now
        }
    }
}

extension ClipsBox {
    /// Moved back into the picture, at its size.
    var inside: ClipsBox { ClipsBox(x: min(max(0, x), max(0, 1 - width)), y: min(max(0, y), max(0, 1 - height)), width: width, height: height) }
}

// MARK: Methods

extension ClipsAPI {
    enum Scenes: ClipsMethod {
        static let name = "layout.spans"
        struct Params: Encodable { let clipId: String }
        struct Result: Decodable { let spans: [ClipsScene] }
    }

    enum Layouts: ClipsMethod {
        static let name = "layout.list"
        struct Params: Encodable { let clipId: String; let span: String }
        struct Result: Decodable { let span: String; let layouts: [ClipsLayout] }
    }

    /// The boxes, the layout, its controls or the borders of one scene, or of all, as one change.
    enum SetLayout: ClipsMethod {
        static let name = "layout.set"
        static let all = "all"
        struct Params: Encodable {
            let clipId: String
            let span: String
            var layout: String?
            var boxes: [String: ClipsBox?]?
            var values: [String: ClipsValue]?
            var fromSec: Double?
            var toSec: Double?
            /// Only ever true or left out.
            var remember: Bool?
            var replace: Bool?
        }
        typealias Result = EditAnswer
    }

    /// Adds a change of the scene that was missed, or takes the one next to a second away.
    enum SetBorder: ClipsMethod {
        static let name = "layout.border"
        struct Params: Encodable { let clipId: String; let atSec: Double; let there: Bool }
        typealias Result = EditAnswer
    }

    enum ResetLayout: ClipsMethod {
        static let name = "layout.reset"
        struct Params: Encodable { let clipId: String; let span: String }
        typealias Result = EditAnswer
    }

    /// Each side of a box at the nearest clear edge of the picture. Nothing changes.
    enum SnapBox: ClipsMethod {
        static let name = "layout.snap"
        struct Params: Encodable { let clipId: String; let span: String; let box: ClipsBox }
        struct Result: Decodable { let box: ClipsBox; let found: Bool }
    }

    enum KnownScenes: ClipsMethod {
        static let name = "layout.scenes"
        struct Params: Encodable { let streamer: String; let forget: String? }
        struct Result: Decodable {}
    }
}
