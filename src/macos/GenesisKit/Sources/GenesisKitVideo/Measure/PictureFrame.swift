import CoreImage
import CoreVideo
import Foundation
import Vision

/// One frame with what the picture measures share: the faces in it, and the part where the streamer sits, made larger when
/// it is small. Each is read once.
final class PictureFrame {
    let atSec: Double
    let whole: CVPixelBuffer
    let plane: GreyPlane
    /// Every face of the picture, the largest first, in boxes of the whole picture.
    let everybody: [FaceReading]
    /// Where the streamer sits now, 0...1 of the picture from the top left; nil when he is in none of the known places.
    let window: CGRect?
    /// The pixels of the window, made larger when it is small, and the faces in it in boxes of the window.
    let cut: CVPixelBuffer?
    let cutPlane: GreyPlane?
    let faces: [FaceReading]

    /// How much of a frame is read. Movement needs many frames a second and little work; a face needs few and much.
    enum Depth {
        /// Everybody in the picture, to see where he sits now.
        case everybody
        /// Only the window where he sat a moment ago.
        case window
        /// No face at all.
        case movement
    }

    let depth: Depth

    /// `windows` are the known places; without one the whole picture is his. `last` is where he was a moment ago: a face
    /// that is hidden for a while has not left.
    init(_ frame: SampledFrame, windows: [CGRect], last: CGRect?, depth: Depth, cutter: WindowCutter) throws {
        self.depth = depth
        atSec = frame.atSec
        whole = frame.pixels
        plane = try GreyPlane(frame)
        let seen = depth == .everybody || windows.isEmpty && depth != .movement ? try FaceReading.read(frame.pixels) : []
        everybody = seen
        if windows.isEmpty {
            (window, cut, cutPlane, faces) = (CGRect(x: 0, y: 0, width: 1, height: 1), whole, plane, seen)
            return
        }
        let found = windows.first { window in seen.contains { Self.sits($0.box, in: window) } } ?? last
        let part = try found.map { try cutter.cut(frame.pixels, $0) }
        window = found
        cut = part
        cutPlane = try part.map { try GreyPlane(SampledFrame(time: frame.time, pixels: $0)) }
        faces = depth == .movement ? [] : try part.map { try FaceReading.read($0) } ?? []
    }

    private static func sits(_ face: CGRect, in window: CGRect) -> Bool {
        let share = face.width / window.width
        return window.contains(CGPoint(x: face.midX, y: face.midY)) && share > 0.1 && share < 0.8
    }

    /// A box of the window as a box of the whole picture.
    func inPicture(_ box: CGRect) -> CGRect {
        guard let window else { return box }
        return CGRect(x: window.minX + box.minX * window.width, y: window.minY + box.minY * window.height,
                      width: box.width * window.width, height: box.height * window.height)
    }
}

/// Cuts the streamer's window out of a frame. A face of 40 pixels loses its lips and lids to the landmark model; the same
/// face drawn twice as large keeps them.
final class WindowCutter {
    /// The least height of what is cut out, in points, and how much it may grow for that.
    let shortest: Double
    let largestZoom: Double

    init(shortest: Double = 432, largestZoom: Double = 3) { (self.shortest, self.largestZoom) = (shortest, largestZoom) }

    private let context = CIContext(options: [.cacheIntermediates: false])
    private var pool: (size: CGSize, pool: CVPixelBufferPool)?

    func cut(_ pixels: CVPixelBuffer, _ window: CGRect) throws -> CVPixelBuffer {
        if window == CGRect(x: 0, y: 0, width: 1, height: 1) { return pixels }
        let image = CIImage(cvPixelBuffer: pixels)
        let size = image.extent.size
        let part = CGRect(x: window.minX * size.width, y: (1 - window.maxY) * size.height,
                          width: window.width * size.width, height: window.height * size.height).integral
        guard part.width >= 2, part.height >= 2 else { throw ScanError("the part \(window) of the picture is empty") }
        let zoom = min(largestZoom, max(1, shortest / part.height))
        let target = CGSize(width: (part.width * zoom / 2).rounded() * 2, height: (part.height * zoom / 2).rounded() * 2)
        let drawn = image.cropped(to: part).transformed(by: CGAffineTransform(translationX: -part.minX, y: -part.minY))
            .transformed(by: CGAffineTransform(scaleX: target.width / part.width, y: target.height / part.height))
        guard let buffer = buffer(target) else { throw ScanError("no memory for a frame of \(target)") }
        context.render(drawn, to: buffer)
        return buffer
    }

    private func buffer(_ size: CGSize) -> CVPixelBuffer? {
        if pool?.size != size {
            var made: CVPixelBufferPool?
            CVPixelBufferPoolCreate(nil, nil, [
                kCVPixelBufferPixelFormatTypeKey: kCVPixelFormatType_420YpCbCr8BiPlanarFullRange, kCVPixelBufferWidthKey: Int(size.width),
                kCVPixelBufferHeightKey: Int(size.height), kCVPixelBufferIOSurfacePropertiesKey: [:] as [String: Any],
            ] as CFDictionary, &made)
            pool = made.map { (size, $0) }
        }
        var buffer: CVPixelBuffer?
        if let pool = pool?.pool { CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer) }
        return buffer
    }
}

/// What the landmarks of one face say, as shares of the face's own size, so that a face near the camera and one far from it
/// give the same numbers. A number is nil when its points were not found.
struct FaceReading {
    /// 0...1 of the window from the top left.
    var box: CGRect
    var sure: Double
    /// Degrees: turned to a side, nodded, tilted.
    var yaw: Double?, pitch: Double?, roll: Double?
    /// The open mouth: height over width, and height over the distance of the eyes.
    var mouthOpen: Double?, mouthGap: Double?
    /// The width of the mouth over the distance of the eyes, and how far its corners stand above its middle.
    var mouthWide: Double?, corners: Double?
    /// The height of the open eyes over their width, and of the brows over the eyes.
    var eyesOpen: Double?, brows: Double?
    /// The line between the eyes in degrees, clockwise as it is seen, and each eye alone: the left and the right one of the
    /// picture.
    var eyeLine: Double?, lids: (left: Double?, right: Double?) = (nil, nil)
    /// The middle of each eye, 0...1 of the window from the top left, in the same order.
    var eyes: (left: CGPoint, right: CGPoint)?

    static let leastSure: Float = 0.3

    static func read(_ pixels: CVPixelBuffer) throws -> [FaceReading] {
        let marks = VNDetectFaceLandmarksRequest(), turns = VNDetectFaceRectanglesRequest()
        turns.revision = VNDetectFaceRectanglesRequestRevision3
        try VNImageRequestHandler(cvPixelBuffer: pixels).perform([marks, turns])
        let size = CGSize(width: CVPixelBufferGetWidth(pixels), height: CVPixelBufferGetHeight(pixels))
        return (marks.results ?? []).filter { $0.confidence >= leastSure }.sorted { $0.boundingBox.width > $1.boundingBox.width }.prefix(6)
            .map { face in FaceReading(face, turn: turns.results?.max { $0.boundingBox.overlap(face.boundingBox) < $1.boundingBox.overlap(face.boundingBox) },
                                       size: size) }
    }

    init(_ face: VNFaceObservation, turn: VNFaceObservation?, size: CGSize) {
        box = face.boundingBox.fromTop
        sure = Double(face.landmarks?.confidence ?? face.confidence)
        if let turn, turn.boundingBox.overlap(face.boundingBox) > 0.3 {
            let degrees = { (angle: NSNumber?) in angle.map { $0.doubleValue * 180 / .pi } }
            (yaw, pitch, roll) = (degrees(turn.yaw), degrees(turn.pitch), degrees(turn.roll))
        }
        guard let marks = face.landmarks, let left = marks.leftEye, let right = marks.rightEye else { return }
        let points = { (region: VNFaceLandmarkRegion2D) in region.pointsInImage(imageSize: size) }
        let one = points(left).centre, two = points(right).centre
        let (first, second) = one.x < two.x ? (one, two) : (two, one)
        // A turned head brings the eyes together in the picture, not in the face.
        let unturned = max(0.6, cos((yaw ?? 0) * .pi / 180))
        let apart = hypot(second.x - first.x, second.y - first.y) / unturned
        guard apart > 4 else { return }
        let tilt = atan2(second.y - first.y, second.x - first.x)
        let level = { (region: VNFaceLandmarkRegion2D) -> [CGPoint] in
            points(region).map { point in
                let (x, y) = (point.x - first.x, point.y - first.y)
                return CGPoint(x: x * cos(tilt) + y * sin(tilt), y: y * cos(tilt) - x * sin(tilt))
            }
        }
        if let inner = marks.innerLips, let sides = level(inner).sides, sides.width > 1 {
            mouthOpen = sides.height / sides.width
            mouthGap = sides.height / apart
        }
        if let outer = marks.outerLips.map(level), let sides = outer.sides,
           let leftmost = outer.min(by: { $0.x < $1.x }), let rightmost = outer.max(by: { $0.x < $1.x }) {
            mouthWide = sides.width / unturned / apart
            corners = ((leftmost.y + rightmost.y) / 2 - sides.midY) / apart
        }
        eyeLine = -tilt * 180 / .pi
        let fromTop = { (point: CGPoint) in CGPoint(x: point.x / size.width, y: 1 - point.y / size.height) }
        eyes = (fromTop(first), fromTop(second))
        let open = { (region: VNFaceLandmarkRegion2D) in level(region).sides.flatMap { $0.width > 1 ? Double($0.height / $0.width) : nil } }
        lids = one.x < two.x ? (open(left), open(right)) : (open(right), open(left))
        let eyes = [left, right].compactMap { level($0).sides }.filter { $0.width > 1 }
        if !eyes.isEmpty { eyesOpen = eyes.reduce(0) { $0 + $1.height / $1.width } / Double(eyes.count) }
        let lines = [marks.leftEyebrow, marks.rightEyebrow].compactMap { $0.map { level($0).centre.y } }
        if !lines.isEmpty { brows = lines.reduce(0, +) / Double(lines.count) / apart }
    }

    var fields: [String: Any] {
        let numbers = ["yaw": yaw, "pitch": pitch, "roll": roll, "mouthOpen": mouthOpen, "mouthGap": mouthGap, "mouthWide": mouthWide,
                       "corners": corners, "eyesOpen": eyesOpen, "brows": brows]
        return numbers.compactMapValues { $0.map(short) }.merging(["sure": short(sure)]) { own, _ in own }
    }
}

/// Three decimals, written as such: a Double prints seventeen digits, and a recording has a million of these.
func short(_ value: Double) -> NSDecimalNumber { NSDecimalNumber(string: String(format: "%.3f", value), locale: Locale(identifier: "en_US_POSIX")) }

extension CGRect {
    var shortFields: [String: NSDecimalNumber] {
        let inside = intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        guard !inside.isNull else { return ["x": 0, "y": 0, "width": 0, "height": 0] }
        let four = { (side: CGFloat) in NSDecimalNumber(string: String(format: "%.4f", side), locale: Locale(identifier: "en_US_POSIX")) }
        return ["x": four(inside.minX), "y": four(inside.minY), "width": four(inside.width), "height": four(inside.height)]
    }
}

private extension [CGPoint] {
    var centre: CGPoint { CGPoint(x: map(\.x).reduce(0, +) / Double(Swift.max(1, count)), y: map(\.y).reduce(0, +) / Double(Swift.max(1, count))) }

    var sides: CGRect? {
        guard let left = map(\.x).min(), let right = map(\.x).max(), let low = map(\.y).min(), let high = map(\.y).max() else { return nil }
        return CGRect(x: left, y: low, width: right - left, height: high - low)
    }
}
