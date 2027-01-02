import Accelerate
import AVFoundation
import Foundation

/// Every picture of a part of a movie at its full size, with the time at which the movie shows it, and the faces in it.
struct FacePass {
    let range: CMTimeRange
    let lines: ScanLines
    let pace: Pace

    /// Answers how many pictures it read.
    func run(asset: AVURLAsset) async throws -> Int {
        let sampler = try await FrameSampler(asset: asset, fps: .infinity, fromSec: range.start.seconds, longestSide: .infinity)
        var changes = PictureChanges(), faces: [FaceReading] = [], count = 0, tenth = 0
        while let frame = try pace.work("decode", { try sampler.next() }), frame.atSec < range.end.seconds {
            try autoreleasepool {
                let change = try pace.work("change") { changes.add(try GreyPlane(frame)) }
                // The same picture has the same faces.
                if change != .same { faces = try pace.work("face") { try FaceReading.read(frame.pixels) } }
                write(frame, change, faces)
            }
            count += 1
            let now = Int((frame.atSec - range.start.seconds) / range.duration.seconds * 10)
            if now > tenth {
                tenth = now
                lines.write(["type": "progress", "percent": min(100, now * 10)])
            }
        }
        return count
    }

    /// Only so many pictures, spread over the part. Each one is sought, so a long movie costs no more than a short one.
    func sample(asset: AVURLAsset, count: Int) async throws -> Int {
        for index in 0..<count {
            let atSec = range.start.seconds + range.duration.seconds * (Double(index) + 0.5) / Double(count)
            let sampler = try await FrameSampler(asset: asset, fps: .infinity, fromSec: atSec, longestSide: .infinity)
            if let frame = try pace.work("decode", { try sampler.next() }) {
                write(frame, .new, try pace.work("face") { try FaceReading.read(frame.pixels) })
            }
        }
        return count
    }

    private func write(_ frame: SampledFrame, _ change: PictureChanges.Change, _ faces: [FaceReading]) {
        let width = Double(CVPixelBufferGetWidth(frame.pixels))
        let number = { (value: Double?) -> Any in value.map(short) ?? NSNull() }
        lines.write([
            "type": "frame", "atSec": micro(frame.atSec), "repeat": change == .same, "cut": change == .cut,
            "faces": faces.map { face -> [String: Any] in
                ["box": [face.box.minX, face.box.minY, face.box.width, face.box.height].map { short(Double($0)) },
                 "widthPx": short(Double(face.box.width) * width), "sure": short(face.sure), "yaw": number(face.yaw), "pitch": number(face.pitch),
                 "tilt": number(face.eyeLine), "mouth": number(face.mouthOpen), "lidLeft": number(face.lids.left), "lidRight": number(face.lids.right),
                 "eyes": face.eyes.map { [$0.left.x, $0.left.y, $0.right.x, $0.right.y].map { short(Double($0)) } } ?? NSNull()]
            },
        ])
    }
}

/// How a picture differs from the one before it. A file of 60 frames often holds a film of 24, and an editor joins shots.
struct PictureChanges {
    enum Change { case same, new, cut }

    /// Grey levels, 0...255. Compression alone moves a cell by less than the first one.
    private static let sameUnder = 0.4, cutFrom = 10.0
    /// A cut changes the picture this much more than the movement before it did, and nearly everywhere.
    private static let cutTimes = 4.0, cutShare = 0.6
    private static let rememberedCount = 12
    /// With fewer changes to compare with, a hand that shakes or a grainy film looks like a cut. So there the two pictures
    /// must also look different: their correlation is under this.
    private static let leastRemembered = 3, strangeUnder = 0.5

    private var last: GreyPlane?
    private var usual: [Double] = []

    mutating func add(_ plane: GreyPlane) -> Change {
        defer { last = plane }
        guard let last, last.width == plane.width, last.height == plane.height else { return .new }
        let cells = MotionSensor.change(last, plane)
        guard let most = cells.max(), most >= Self.sameUnder else { return .same }
        let mean = cells.reduce(0, +) / Double(cells.count)
        let moved = cells.filter { $0 >= Self.cutFrom / 2 }.count
        let before = usual.sorted()[safe: usual.count / 2] ?? 0
        let isLarge = mean >= Self.cutFrom && mean >= Self.cutTimes * before && Double(moved) >= Self.cutShare * Double(cells.count)
        let isCut = isLarge && (usual.count >= Self.leastRemembered || Self.likeness(last, plane) < Self.strangeUnder)
        usual = isCut ? [] : usual.suffix(Self.rememberedCount - 1) + [mean]
        return isCut ? .cut : .new
    }

    /// The correlation of two pictures, -1...1. One that is all one grey is like no other.
    private static func likeness(_ one: GreyPlane, _ other: GreyPlane) -> Double {
        let (a, b) = (vDSP.integerToFloatingPoint(one.pixels, floatingPointType: Float.self), vDSP.integerToFloatingPoint(other.pixels, floatingPointType: Float.self))
        let (x, y) = (vDSP.add(-vDSP.mean(a), a), vDSP.add(-vDSP.mean(b), b))
        let size = (vDSP.sumOfSquares(x) * vDSP.sumOfSquares(y)).squareRoot()
        return size > 0 ? Double(vDSP.dot(x, y) / size) : 0
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

/// A time to a millionth of a second: the frames of 23.976 a second are not where three decimals put them.
func micro(_ sec: Double) -> NSDecimalNumber {
    NSDecimalNumber(string: String(format: "%.6f", sec), locale: Locale(identifier: "en_US_POSIX"))
}
