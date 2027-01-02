import Accelerate
import AVFoundation
import Foundation

/// A small patch of the picture that a person named, and where it was then, in pixels from the top left.
struct NamedPoint: Equatable {
    let name: String
    let at: CGPoint
    let atSec: Double

    /// "ball:412.5,300,3.21"
    init?(_ text: String) {
        guard let colon = text.lastIndex(of: ":") else { return nil }
        let numbers = text[text.index(after: colon)...].split(separator: ",").map { Double($0) }
        guard colon > text.startIndex, numbers.count == 3, let x = numbers[0], let y = numbers[1], let atSec = numbers[2], atSec >= 0 else { return nil }
        name = String(text[..<colon])
        at = CGPoint(x: x, y: y)
        self.atSec = atSec
    }
}

/// Follows the named patches from the moment each was named, and corners of the background, which tell how the camera
/// moved. Every patch is compared with what it looked like first, so that an error does not add up over the frames.
struct PointsPass {
    private static let mostCorners = 24

    let named: [NamedPoint]
    /// Where the corners are looked for, in pixels; nil: in the whole picture. A caption stands still when the camera does not.
    let area: CGRect?
    let range: CMTimeRange
    let lines: ScanLines
    let pace: Pace

    func run(asset: AVURLAsset) async throws {
        let start = max(range.start.seconds, named.map(\.atSec).min() ?? 0)
        let sampler = try await FrameSampler(asset: asset, fps: .infinity, fromSec: start, longestSide: .infinity)
        var changes = PictureChanges(), patches: [FollowedPatch?] = [], isOver = false
        while let frame = try pace.work("decode", { try sampler.next() }), frame.atSec < range.end.seconds {
            try autoreleasepool {
                let change = try pace.work("change") { changes.add(try GreyPlane(frame)) }
                let grey = try pace.work("grey") { try GreyPixels(frame.pixels) }
                if patches.isEmpty {
                    let radius = FollowedPatch.radius(in: grey)
                    let corners = pace.work("corners") {
                        grey.corners(most: Self.mostCorners, radius: radius, in: area, awayFrom: named.map(\.at))
                    }
                    lines.write(["type": "followed", "names": named.map(\.name) + corners.indices.map { "still-\($0 + 1)" }])
                    patches = named.map { _ in nil } + corners.map { FollowedPatch(grey, at: $0, radius: radius) }
                }
                // Another shot shows another place, so nothing is followed over a cut.
                isOver = isOver || change == .cut
                if !isOver {
                    for (index, point) in named.enumerated() where patches[index] == nil && frame.atSec >= point.atSec - 0.002 {
                        patches[index] = FollowedPatch(grey, at: point.at, radius: FollowedPatch.radius(in: grey))
                    }
                    if change != .same {
                        pace.work("follow") { for index in patches.indices { patches[index]?.follow(grey) } }
                    }
                }
                lines.write([
                    "type": "points", "atSec": micro(frame.atSec), "repeat": change == .same, "cut": change == .cut,
                    "at": patches.map { patch -> Any in
                        guard !isOver, let patch else { return NSNull() }
                        return [patch.at.x, patch.at.y, patch.match].map { NSDecimalNumber(string: String(format: "%.3f", $0)) }
                    },
                ])
            }
        }
    }
}

/// The grey picture at its full size.
struct GreyPixels {
    let width: Int
    let height: Int
    let values: [Float]

    init(width: Int, height: Int, values: [Float]) {
        (self.width, self.height, self.values) = (width, height, values)
    }

    init(_ pixels: CVPixelBuffer) throws {
        CVPixelBufferLockBaseAddress(pixels, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddressOfPlane(pixels, 0) else { throw ScanError("a frame has no grey plane") }
        let width = CVPixelBufferGetWidthOfPlane(pixels, 0), height = CVPixelBufferGetHeightOfPlane(pixels, 0)
        let rowBytes = CVPixelBufferGetBytesPerRowOfPlane(pixels, 0)
        let values = [Float](unsafeUninitializedCapacity: width * height) { target, count in
            for y in 0..<height {
                let row = base.advanced(by: y * rowBytes).assumingMemoryBound(to: UInt8.self)
                vDSP_vfltu8(row, 1, target.baseAddress! + y * width, 1, vDSP_Length(width))
            }
            count = width * height
        }
        self.init(width: width, height: height, values: values)
    }

    /// A square patch with its mean taken out and a length of one, so that a product of two is their correlation. Nil when it
    /// goes over the edge or is all one grey.
    func patch(_ x: Int, _ y: Int, radius: Int) -> [Float]? {
        guard x >= radius, y >= radius, x < width - radius, y < height - radius else { return nil }
        let side = 2 * radius + 1
        var patch = [Float](unsafeUninitializedCapacity: side * side) { target, count in
            values.withUnsafeBufferPointer { source in
                for row in 0..<side {
                    (target.baseAddress! + row * side).initialize(from: source.baseAddress! + (y - radius + row) * width + x - radius, count: side)
                }
            }
            count = side * side
        }
        let mean = vDSP.mean(patch)
        vDSP.add(-mean, patch, result: &patch)
        let length = vDSP.sumOfSquares(patch).squareRoot()
        // Under one grey level of change it is a flat wall, which looks the same everywhere.
        guard length > Float(side) else { return nil }
        vDSP.divide(patch, length, result: &patch)
        return patch
    }

    /// Places that look like no place beside them, the best one of each part of the picture.
    func corners(most: Int, radius: Int, in area: CGRect?, awayFrom named: [CGPoint]) -> [CGPoint] {
        let whole = CGRect(x: 0, y: 0, width: width, height: height)
        // A patch that touches the edge is gone with the first movement.
        let inner = (area ?? whole).intersection(whole.insetBy(dx: CGFloat(3 * radius), dy: CGFloat(3 * radius)))
        guard !inner.isNull, inner.width >= 1, inner.height >= 1 else { return [] }
        let columns = 8, rows = 6, reach = radius / 2
        var best: [Int: (score: Float, at: CGPoint)] = [:]
        values.withUnsafeBufferPointer { grey in
            for y in stride(from: Int(inner.minY), to: Int(inner.maxY), by: 2) {
                for x in stride(from: Int(inner.minX), to: Int(inner.maxX), by: 2) {
                    var xx: Float = 0, yy: Float = 0, xy: Float = 0
                    for v in stride(from: y - reach, through: y + reach, by: 2) {
                        for u in stride(from: x - reach, through: x + reach, by: 2) {
                            let at = v * width + u
                            let dx = grey[at + 1] - grey[at - 1], dy = grey[at + width] - grey[at - width]
                            xx += dx * dx
                            yy += dy * dy
                            xy += dx * dy
                        }
                    }
                    // The change in the direction in which there is the least of it: an edge has none along itself.
                    let score = (xx + yy) / 2 - ((xx - yy) * (xx - yy) / 4 + xy * xy).squareRoot()
                    let cell = Int((CGFloat(y) - inner.minY) / inner.height * CGFloat(rows)) * columns + Int((CGFloat(x) - inner.minX) / inner.width * CGFloat(columns))
                    guard score > best[cell]?.score ?? 0 else { continue }
                    let place = CGPoint(x: x, y: y)
                    if named.allSatisfy({ hypot($0.x - place.x, $0.y - place.y) > CGFloat(5 * radius) }) { best[cell] = (score, place) }
                }
            }
        }
        let strongest = best.values.map(\.score).max() ?? 0
        return best.values.filter { $0.score > strongest * 0.01 }.sorted { $0.score > $1.score }.prefix(most).map(\.at)
    }
}

/// One patch on its way through the frames.
struct FollowedPatch {
    private static let leastMatch: Float = 0.5

    private let first: [Float]
    private let radius: Int
    private let reach: Int
    /// From the whole pixel that the patch was cut at to the place that was named.
    private let rest: CGPoint
    private var speed = CGPoint.zero
    private(set) var at: CGPoint
    /// -1...1, how much it looks as it did first.
    private(set) var match: Double = 1

    static func radius(in grey: GreyPixels) -> Int { min(16, max(7, grey.height / 50)) }

    init?(_ grey: GreyPixels, at: CGPoint, radius: Int) {
        let x = Int(at.x.rounded()), y = Int(at.y.rounded())
        guard let patch = grey.patch(x, y, radius: radius) else { return nil }
        first = patch
        self.radius = radius
        self.at = at
        reach = max(12, grey.height / 25)
        rest = CGPoint(x: at.x - CGFloat(x), y: at.y - CGFloat(y))
    }

    mutating func follow(_ grey: GreyPixels) {
        let x = Int((at.x - rest.x + speed.x).rounded()), y = Int((at.y - rest.y + speed.y).rounded())
        var best = (match: -Float.infinity, x: x, y: y)
        func look(_ u: Int, _ v: Int) {
            let match = self.match(grey, u, v)
            if match > best.match { best = (match, u, v) }
        }
        for v in stride(from: y - reach, through: y + reach, by: 2) { for u in stride(from: x - reach, through: x + reach, by: 2) { look(u, v) } }
        let near = best
        for v in near.y - 1...near.y + 1 { for u in near.x - 1...near.x + 1 { look(u, v) } }
        match = best.match.isFinite ? Double(best.match) : 0
        guard best.match >= Self.leastMatch else {
            // Lost for now. It is looked for where it was last, because a guess of its way goes wrong quickly.
            speed = .zero
            return
        }
        let found = CGPoint(
            x: CGFloat(best.x) + Self.top(self.match(grey, best.x - 1, best.y), best.match, self.match(grey, best.x + 1, best.y)) + rest.x,
            y: CGFloat(best.y) + Self.top(self.match(grey, best.x, best.y - 1), best.match, self.match(grey, best.x, best.y + 1)) + rest.y)
        speed = CGPoint(x: found.x - at.x, y: found.y - at.y)
        at = found
    }

    private func match(_ grey: GreyPixels, _ x: Int, _ y: Int) -> Float {
        grey.patch(x, y, radius: radius).map { vDSP.dot($0, first) } ?? -.infinity
    }

    /// Where between the pixels a parabola through three matches has its top, -0.5...0.5.
    static func top(_ before: Float, _ middle: Float, _ after: Float) -> CGFloat {
        let bend = before - 2 * middle + after
        guard before.isFinite, after.isFinite, bend < 0 else { return 0 }
        return CGFloat(min(0.5, max(-0.5, (before - after) / (2 * bend))))
    }
}
