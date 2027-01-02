import AVFoundation
import Foundation
import Vision

/// Follows the thing under one click: from the clicked moment on, until the tracker loses it, the scene changes or the
/// asked time is over.
struct ObjectSensor {
    struct Seed: Equatable {
        /// 0...1 from the top left.
        var x: Double
        var y: Double
        var atSec: Double
        /// The height of the box around the click, a share of the picture's height.
        var size = 0.12
        var forSec = 4.0
    }

    struct Key: Equatable {
        var atSec: Double
        /// 0...1 from the top left.
        var box: CGRect
        var confidence: Double
    }

    private static let fps = 15.0
    static let minConfidence = 0.35
    /// It may be unsure for this many samples in a row (0.6 s) before the thing counts as lost.
    private static let patience = 9
    /// Mean change of the whole picture between two samples that only another scene gives, in 255 grey levels.
    private static let sceneChange = 45.0

    let seed: Seed

    func run(asset: AVURLAsset, pace: Pace) async throws -> [Key] {
        let sampler = try await FrameSampler(asset: asset, fps: Self.fps, fromSec: seed.atSec)
        guard seed.atSec < sampler.durationSec, let first = try sampler.next() else {
            throw ScanError("the clip has no picture at \(seed.atSec) s")
        }
        let start = try box(display: sampler.display)
        let handler = VNSequenceRequestHandler()
        var last = VNDetectedObjectObservation(boundingBox: start.fromTop)
        var keys = [Key(atSec: first.atSec, box: start, confidence: 1)]
        // The first revision keeps the shape of the box. The second one lost a character of a game after a second, with
        // a box of half its size, where the first followed it for five.
        let request = { (thing: VNDetectedObjectObservation) -> VNTrackObjectRequest in
            let request = VNTrackObjectRequest(detectedObjectObservation: thing)
            request.revision = VNTrackObjectRequestRevision1
            request.trackingLevel = .accurate
            return request
        }
        try handler.perform([request(last)], on: first.pixels)
        var plane = try GreyPlane(first), unsure = 0
        while let frame = try sampler.next(), frame.atSec <= seed.atSec + seed.forSec {
            let grey = try GreyPlane(frame)
            let change = MotionSensor.change(plane, grey)
            guard change.reduce(0, +) / Double(change.count) < Self.sceneChange else { break }
            plane = grey
            let next = request(last)
            try pace.work("track") { try handler.perform([next], on: frame.pixels) }
            guard let moved = next.results?.first as? VNDetectedObjectObservation else { break }
            unsure = Double(moved.confidence) >= Self.minConfidence ? 0 : unsure + 1
            guard unsure <= Self.patience else { break }
            last = moved
            keys.append(Key(atSec: frame.atSec, box: moved.boundingBox.fromTop, confidence: Double(moved.confidence)))
        }
        return Self.sure(keys)
    }

    /// A square around the click. Vision's own guess at the object is not used: on a game it took the name above a
    /// character into the box, or two characters as one.
    private func box(display: CGSize) throws -> CGRect {
        let height = seed.size, width = height * display.height / display.width
        let square = CGRect(x: seed.x - width / 2, y: seed.y - height / 2, width: width, height: height)
            .intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        guard square.width > 0.004, square.height > 0.004 else { throw ScanError("the click lies outside the picture") }
        return square
    }

    /// The samples until the tracker was sure for the last time: somebody may pass in front of the thing for a moment.
    static func sure(_ keys: [Key]) -> [Key] {
        guard let last = keys.lastIndex(where: { $0.confidence >= minConfidence }) else { return [] }
        return Array(keys[...last])
    }
}
