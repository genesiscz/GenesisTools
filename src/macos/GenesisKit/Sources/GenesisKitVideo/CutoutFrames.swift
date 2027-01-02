import CoreImage
import CoreVideo
import Foundation
import Vision

/// What one frame says about its main face, for the choice of the still.
struct CutoutReading {
    var atSec: Double
    /// 0...1 of the picture, from the top left.
    var face: CGRect
    /// Vision's face capture quality: blur, light, pose and expression in one number, 0...1.
    var quality: Double
    /// Variance of the Laplacian of the face at 96x96, so it compares between faces of different sizes.
    var sharpness: Double
    /// Mean change of the face against the frame before, 0...255. nil without a frame before.
    var motion: Double?
    /// Height over width of the more closed eye: about 0.1 closed, above 0.25 open.
    var eyesOpen: Double?
    var mouthOpen: Double?
    var yaw: Double?

    var fields: [String: Any] {
        ["atSec": round3(atSec), "box": face.boxFields, "quality": round3(quality), "sharpness": round3(sharpness),
         "motion": motion.map { round3($0) as Any } ?? NSNull(), "eyesOpen": eyesOpen.map { round3($0) as Any } ?? NSNull(),
         "mouthOpen": mouthOpen.map { round3($0) as Any } ?? NSNull(), "yaw": yaw.map { round3($0) as Any } ?? NSNull()]
    }

    /// A rough rank for which frames get a mask. The choice among them is made by src/clips/lib/cutout.ts.
    var rank: Double {
        let still = 1 / (1 + (motion ?? 8) / 12)
        let open = eyesOpen.map { min(1, max(0, ($0 - 0.1) / 0.15)) } ?? 0.5
        return (0.3 + quality) * min(1, sharpness / 300) * (0.4 + 0.6 * still) * (0.5 + 0.5 * open) * Double(face.width).squareRoot()
    }
}

/// Reads the faces of the sampled frames. Only faces whose centre is inside `window` count.
final class FaceReader {
    private var before: (face: CGRect, pixels: [UInt8])?
    private static let side = 96

    /// The largest face of the frame inside the webcam window, or nil.
    func read(_ frame: SampledFrame, window: CGRect) throws -> CutoutReading? {
        let landmarks = VNDetectFaceLandmarksRequest()
        let turns = VNDetectFaceRectanglesRequest()
        turns.revision = VNDetectFaceRectanglesRequestRevision3
        let handler = VNImageRequestHandler(cvPixelBuffer: frame.pixels)
        try handler.perform([landmarks, turns])
        let found = (landmarks.results ?? []).filter {
            $0.confidence > 0.3 && window.contains(CGPoint(x: $0.boundingBox.midX, y: 1 - $0.boundingBox.midY))
        }.max { $0.boundingBox.width < $1.boundingBox.width }
        guard let found else {
            before = nil
            return nil
        }
        let capture = VNDetectFaceCaptureQualityRequest()
        capture.inputFaceObservations = [found]
        try handler.perform([capture])
        let face = found.boundingBox.fromTop
        let plane = try Plane(frame.pixels, box: face.intersection(CGRect(x: 0, y: 0, width: 1, height: 1)),
                              width: Self.side, height: Self.side)
        var motion: Double?
        if let before, before.face.overlap(face) > 0.4 {
            var sum = 0
            for index in 0..<plane.pixels.count { sum += abs(Int(plane.pixels[index]) - Int(before.pixels[index])) }
            motion = Double(sum) / Double(plane.pixels.count)
        }
        before = (face, plane.pixels)
        let size = CGSize(width: CVPixelBufferGetWidth(frame.pixels), height: CVPixelBufferGetHeight(frame.pixels))
        let turn = (turns.results ?? []).max { $0.boundingBox.overlap(found.boundingBox) < $1.boundingBox.overlap(found.boundingBox) }
        return CutoutReading(atSec: frame.atSec, face: face,
                           quality: Double(capture.results?.first?.faceCaptureQuality ?? 0),
                           sharpness: Self.sharpness(plane), motion: motion, eyesOpen: Self.eyesOpen(found, size: size),
                           mouthOpen: Self.mouth(found, size: size),
                           yaw: turn?.yaw.map { $0.doubleValue * 180 / .pi })
    }

    static func sharpness(_ plane: Plane) -> Double {
        var sum = 0.0, squares = 0.0, count = 0.0
        let w = plane.width
        for y in 1..<(plane.height - 1) {
            for x in 1..<(w - 1) {
                let at = y * w + x
                let value = Double(4 * Int(plane.pixels[at]) - Int(plane.pixels[at - 1]) - Int(plane.pixels[at + 1])
                    - Int(plane.pixels[at - w]) - Int(plane.pixels[at + w]))
                sum += value
                squares += value * value
                count += 1
            }
        }
        let mean = sum / max(1, count)
        return squares / max(1, count) - mean * mean
    }

    private static func eyesOpen(_ face: VNFaceObservation, size: CGSize) -> Double? {
        let eyes = [face.landmarks?.leftEye, face.landmarks?.rightEye].compactMap { eye -> Double? in
            guard let eye, eye.pointCount >= 4 else { return nil }
            return openness(eye.pointsInImage(imageSize: size))
        }
        return eyes.min()
    }

    private static func mouth(_ face: VNFaceObservation, size: CGSize) -> Double? {
        guard let lips = face.landmarks?.innerLips, lips.pointCount >= 4 else { return nil }
        return openness(lips.pointsInImage(imageSize: size))
    }

    private static func openness(_ points: [CGPoint]) -> Double? {
        let xs = points.map(\.x), ys = points.map(\.y)
        guard let left = xs.min(), let right = xs.max(), let low = ys.min(), let high = ys.max(), right > left else { return nil }
        return Double((high - low) / (right - left))
    }
}
