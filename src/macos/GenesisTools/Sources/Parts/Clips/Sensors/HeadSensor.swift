import CoreVideo
import Foundation
import Vision

/// The faces of one frame. A face that looks down is often missed for a moment, so a missed frame asks the object
/// tracker where the last face went; that is a reading of this frame, never the old place repeated.
final class HeadSensor {
    struct Face {
        /// 0...1 from the top left.
        var box: CGRect
        /// Height of the open mouth over its width: about 0 closed, above 0.5 wide open. Nil when the lips were not seen.
        var mouthOpen: Double?
        /// Where the face looks, in degrees: 0 into the camera, above 0 to the right side of the picture. Nil when the
        /// tracker found the face and not the face finder.
        var yaw: Double?
    }

    struct Sample {
        var atSec: Double
        var faces: [Face]
        var tracked = false
    }

    private static let trackForSec = 2.0
    private static let trackConfidence: Float = 0.4

    private var last: (frame: SampledFrame, face: VNDetectedObjectObservation)?
    private var tracker: (handler: VNSequenceRequestHandler, observation: VNDetectedObjectObservation)?

    func sample(_ frame: SampledFrame) throws -> Sample {
        let request = VNDetectFaceLandmarksRequest()
        // The landmarks know the turn of a head only in steps of 45 degrees; the plain face finder measures it.
        let turns = VNDetectFaceRectanglesRequest()
        turns.revision = VNDetectFaceRectanglesRequestRevision3
        try VNImageRequestHandler(cvPixelBuffer: frame.pixels).perform([request, turns])
        let found = (request.results ?? []).filter { $0.confidence > 0.3 }.sorted { $0.boundingBox.width > $1.boundingBox.width }
        guard let main = found.first else { return try track(frame) }
        last = (frame, main)
        tracker = nil
        return Sample(atSec: frame.atSec, faces: found.map { Face(box: $0.boundingBox.fromTop, mouthOpen: Self.mouthOpen($0, in: frame.pixels),
                                                                          yaw: Self.yaw($0, in: turns.results ?? [])) })
    }

    private func track(_ frame: SampledFrame) throws -> Sample {
        guard let last, frame.atSec - last.frame.atSec <= Self.trackForSec else { return Sample(atSec: frame.atSec, faces: []) }
        if tracker == nil {
            let handler = VNSequenceRequestHandler()
            try handler.perform([VNTrackObjectRequest(detectedObjectObservation: last.face)], on: last.frame.pixels)
            tracker = (handler, last.face)
        }
        guard let current = tracker else { return Sample(atSec: frame.atSec, faces: []) }
        let request = VNTrackObjectRequest(detectedObjectObservation: current.observation)
        request.trackingLevel = .accurate
        try current.handler.perform([request], on: frame.pixels)
        guard let moved = request.results?.first as? VNDetectedObjectObservation, moved.confidence >= Self.trackConfidence else {
            self.last = nil
            tracker = nil
            return Sample(atSec: frame.atSec, faces: [])
        }
        tracker?.observation = moved
        return Sample(atSec: frame.atSec, faces: [Face(box: moved.boundingBox.fromTop, mouthOpen: nil)], tracked: true)
    }

    private static func yaw(_ face: VNFaceObservation, in faces: [VNFaceObservation]) -> Double? {
        let same = faces.max { $0.boundingBox.overlap(face.boundingBox) < $1.boundingBox.overlap(face.boundingBox) }
        guard let same, same.boundingBox.overlap(face.boundingBox) > 0.3, let yaw = same.yaw else { return nil }
        return yaw.doubleValue * 180 / .pi
    }

    private static func mouthOpen(_ face: VNFaceObservation, in pixels: CVPixelBuffer) -> Double? {
        guard let lips = face.landmarks?.innerLips, lips.pointCount >= 4 else { return nil }
        let points = lips.pointsInImage(imageSize: CGSize(width: CVPixelBufferGetWidth(pixels), height: CVPixelBufferGetHeight(pixels)))
        let xs = points.map(\.x), ys = points.map(\.y)
        guard let left = xs.min(), let right = xs.max(), let low = ys.min(), let high = ys.max(), right - left > 1 else { return nil }
        return Double((high - low) / (right - left))
    }
}
