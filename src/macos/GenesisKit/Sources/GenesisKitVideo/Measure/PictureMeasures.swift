import CoreVideo
import Foundation
import Vision

/// Something read from each frame. A new measure is one type here and one row in `all`.
protocol PictureMeasure {
    /// The name that `--measures` takes.
    static var id: String { get }
    /// True for a movement, which is lost between two frames that are far apart; the others read some frames a second.
    static var readsEveryFrame: Bool { get }
    init(_ setup: PictureSetup)
    /// The fields of this frame; nothing when there is nothing to say.
    mutating func read(_ frame: PictureFrame) throws -> [String: Any]
}

extension PictureMeasure {
    static var readsEveryFrame: Bool { false }
}

/// A part of the picture that a game writes into, 0...1 from the top left of the recording.
struct Zone {
    let id: String
    let box: CGRect

    /// "money:0.9,0.02,0.1,0.09"
    init?(_ text: Substring) {
        let parts = text.split(separator: ":", maxSplits: 1)
        guard parts.count == 2, let box = CGRect(sides: parts[1]) else { return nil }
        (id, self.box) = (String(parts[0]), box)
    }
}

/// What the pass knows before it reads the first frame.
struct PictureSetup {
    var zones: [Zone] = []
}

enum PictureMeasures {
    static let all: [any PictureMeasure.Type] = [
        FaceMeasure.self, HandMeasure.self, StirMeasure.self, WordMeasure.self, ZoneMeasure.self, SheetMeasure.self,
    ]

    static func named(_ ids: [String], _ setup: PictureSetup) -> [any PictureMeasure]? {
        let found = ids.compactMap { id in all.first { $0.id == id } }
        return found.count == ids.count ? found.map { $0.init(setup) } : nil
    }
}

/// The faces of the streamer's window, the largest first, and where other people are. With no known window it is every
/// face of the picture, and the recording as a whole tells which one is his.
struct FaceMeasure: PictureMeasure {
    static let id = "face"

    init(_: PictureSetup) {}

    mutating func read(_ frame: PictureFrame) -> [String: Any] {
        var fields: [String: Any] = ["faces": frame.faces.map { face in
            face.fields.merging(["box": frame.inPicture(face.box).shortFields]) { own, _ in own }
        }]
        if let window = frame.window, window.width * window.height < 0.95 {
            fields["window"] = window.shortFields
        }
        if let window = frame.window, frame.depth == .everybody {
            fields["others"] = frame.everybody.count { !window.contains(CGPoint(x: $0.box.midX, y: $0.box.midY)) }
        }
        return fields
    }
}

/// How near a hand is to the face and how high it is, in widths and heights of the face.
struct HandMeasure: PictureMeasure {
    static let id = "hand"
    private static let sure: Float = 0.35
    private static let rememberSec = 3.0
    private var last: (atSec: Double, box: CGRect)?

    init(_: PictureSetup) {}

    private let request: VNDetectHumanHandPoseRequest = {
        let request = VNDetectHumanHandPoseRequest()
        request.maximumHandCount = 2
        return request
    }()

    mutating func read(_ frame: PictureFrame) throws -> [String: Any] {
        guard let cut = frame.cut else { return [:] }
        // A hand over the face hides the face, so the place of the last one stands in for a while.
        if let face = frame.faces.first?.box { last = (frame.atSec, face) }
        guard let last, frame.atSec - last.atSec <= Self.rememberSec else { return [:] }
        let face = last.box
        try VNImageRequestHandler(cvPixelBuffer: cut).perform([request])
        let hands = try (request.results ?? []).map { hand in
            try hand.recognizedPoints(.all).values.filter { $0.confidence >= Self.sure }.map { CGPoint(x: $0.location.x, y: 1 - $0.location.y) }
        }.filter { $0.count >= 6 }
        guard !hands.isEmpty else { return ["hands": 0] }
        // Of each hand the share of its points that lie on the face or the head above it.
        let head = CGRect(x: face.minX - face.width * 0.15, y: face.minY - face.height * 0.35, width: face.width * 1.3, height: face.height * 1.4)
        let touching = hands.map { points in Double(points.filter(head.contains).count) / Double(points.count) }.max() ?? 0
        let highest = hands.map { points in points.map(\.y).reduce(0, +) / Double(points.count) }.min() ?? 1
        return ["hands": hands.count, "handOnFace": short(touching), "handHigh": short((face.midY - highest) / face.height)]
    }
}

/// How much the streamer moves, and how far his picture went up or down since the last frame: a fit of laughter shakes the
/// shoulders four to six times a second.
struct StirMeasure: PictureMeasure {
    static let id = "stir"
    static let readsEveryFrame = true
    /// Frames further apart than this are two pictures and no movement.
    private static let longestGap = 0.35
    private static let reach = 6
    private var last: GreyPlane?

    init(_: PictureSetup) {}

    mutating func read(_ frame: PictureFrame) -> [String: Any] {
        defer { last = frame.cutPlane }
        guard let now = frame.cutPlane, let last, last.width == now.width, last.height == now.height, now.atSec - last.atSec <= Self.longestGap else { return [:] }
        var sum = 0, count = 0
        for index in stride(from: 0, to: now.pixels.count, by: 3) {
            sum += abs(Int(now.pixels[index]) - Int(last.pixels[index]))
            count += 1
        }
        return ["stir": short(Double(sum) / Double(max(1, count)) / max(0.04, now.atSec - last.atSec) / 30), "bob": short(Self.rise(last, now))]
    }

    /// The vertical shift that fits best, in thousandths of the height, from the rows' mean brightness.
    static func rise(_ a: GreyPlane, _ b: GreyPlane) -> Double {
        let rows = { (plane: GreyPlane) -> [Double] in
            (0..<plane.height).map { y in
                var sum = 0
                for x in stride(from: 0, to: plane.width, by: 2) { sum += Int(plane.pixels[y * plane.width + x]) }
                return Double(sum) / Double(plane.width / 2)
            }
        }
        let (one, two) = (rows(a), rows(b))
        let errors = (-reach...reach).map { shift -> Double in
            var error = 0.0
            for y in reach..<(one.count - reach) {
                let difference = one[y + shift] - two[y]
                error += difference * difference
            }
            return error
        }
        guard let best = errors.indices.min(by: { errors[$0] < errors[$1] }), best > 0, best < errors.count - 1 else { return 0 }
        let bend = errors[best - 1] - 2 * errors[best] + errors[best + 1]
        let part = bend > 0 ? 0.5 * (errors[best - 1] - errors[best + 1]) / bend : 0
        return (Double(best - reach) + part) / Double(b.height) * 1000
    }
}

/// The large words in the picture: what a game writes when somebody dies or wins, and the alerts of a stream.
struct WordMeasure: PictureMeasure {
    static let id = "words"
    private static let everySec = 1.0
    private let reader = LineReader(least: 0.035)
    private var next = 0.0

    init(_: PictureSetup) {}

    mutating func read(_ frame: PictureFrame) throws -> [String: Any] {
        guard frame.atSec >= next else { return [:] }
        next = frame.atSec + Self.everySec - 0.05
        let words = try reader.read(frame.whole).filter { !$0.isTurned }.map { ["text": $0.text, "box": $0.box.shortFields] as [String: Any] }
        return ["words": words]
    }
}

/// Every line of a sheet, on which the caller laid parts of many pictures side by side: the reader takes as long for one of
/// them as for all. The zones are those parts.
struct SheetMeasure: PictureMeasure {
    static let id = "sheet"
    static let readsEveryFrame = true
    private let reader = LineReader(least: 0)
    private let parts: [Zone]
    private let cutter = WindowCutter(shortest: 160, largestZoom: 5)

    init(_ setup: PictureSetup) { parts = setup.zones }

    mutating func read(_ frame: PictureFrame) throws -> [String: Any] {
        var lines = try reader.read(frame.whole)
        // Some names that the edge of a part cut in two can make the reader turn the whole sheet upside down, and then
        // it reads "wasted" as "pansem". Alone each part is read the right way, or is lost alone.
        if lines.count(where: \.isTurned) * 2 > lines.count {
            lines = try parts.flatMap { part in
                try reader.read(cutter.cut(frame.whole, part.box)).map { $0.placed(in: part.box) }
            }
        }
        return ["words": lines.filter { !$0.isTurned }.map { ["text": $0.text, "box": $0.box.shortFields] as [String: Any] }]
    }
}

/// The lines that stand in each zone of a game. A zone is small, so it is made larger and read alone.
struct ZoneMeasure: PictureMeasure {
    static let id = "zones"
    private static let everySec = 1.0
    private static let height = 160.0
    private let zones: [Zone]
    private let reader = LineReader(least: 0)
    private let cutter = WindowCutter(shortest: height, largestZoom: 5)
    private var next = 0.0

    init(_ setup: PictureSetup) { zones = setup.zones }

    mutating func read(_ frame: PictureFrame) throws -> [String: Any] {
        guard !zones.isEmpty, frame.atSec >= next else { return [:] }
        next = frame.atSec + Self.everySec - 0.05
        var lines: [String: [String]] = [:]
        for zone in zones { lines[zone.id] = try reader.read(cutter.cut(frame.whole, zone.box)).filter { !$0.isTurned }.map(\.text) }
        return ["zones": lines]
    }
}

/// Reads lines of text with Apple's exact reader. The fast one makes "TrP Y4mlka" of "Top Donate: Yamikae".
struct LineReader {
    private let request: VNRecognizeTextRequest

    /// `least` is the height of the smallest text worth reading, as a share of the picture.
    init(least: Float) {
        request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-US", "cs-CZ"]
        request.usesLanguageCorrection = false
        request.minimumTextHeight = least
    }

    struct Line {
        let text: String
        /// 0...1 of the picture that was read, from the top left.
        let box: CGRect
        /// The reader took it for a text that stands on its head: a fence, a row of windows, or a sheet that it turned over.
        let isTurned: Bool

        func placed(in part: CGRect) -> Line {
            Line(text: text, box: CGRect(x: part.minX + box.minX * part.width, y: part.minY + box.minY * part.height,
                                         width: box.width * part.width, height: box.height * part.height), isTurned: isTurned)
        }
    }

    func read(_ pixels: CVPixelBuffer) throws -> [Line] {
        try VNImageRequestHandler(cvPixelBuffer: pixels).perform([request])
        return (request.results ?? []).compactMap { found in
            guard let best = found.topCandidates(1).first, best.confidence >= 0.3, best.string.count > 1 else { return nil }
            return Line(text: best.string, box: found.boundingBox.fromTop, isTurned: found.topRight.x < found.topLeft.x)
        }
    }
}
