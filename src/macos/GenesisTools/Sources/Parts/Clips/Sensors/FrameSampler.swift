import AVFoundation
import Accelerate
import CoreImage
import Foundation

struct SampledFrame {
    /// The frame's own time in the movie; `atSec` is the same in seconds.
    let time: CMTime
    var atSec: Double { time.seconds }
    let pixels: CVPixelBuffer
}

/// The movie's frames at `fps`, upright and in their own shape: Vision loses half of the faces of a vertical clip that
/// was squeezed into 1280x720.
final class FrameSampler {

    let durationSec: Double
    /// The picture as it plays.
    let display: CGSize
    private(set) var count = 0
    private let reader: AVAssetReader
    private let output: AVAssetReaderOutput
    private let step: Double
    private var nextSec = 0.0

    init(asset: AVURLAsset, fps: Double, fromSec: Double = 0, longestSide: CGFloat = 1280) async throws {
        guard let track = try await asset.loadTracks(withMediaType: .video).first else {
            throw ScanError("\(asset.url.lastPathComponent) has no picture")
        }
        let (natural, transform) = try await track.load(.naturalSize, .preferredTransform)
        let turned = CGRect(origin: .zero, size: natural).applying(transform)
        display = CGSize(width: abs(turned.width), height: abs(turned.height))
        guard display.width >= 2, display.height >= 2 else { throw ScanError("the picture is \(display.width) x \(display.height)") }
        durationSec = try await asset.load(.duration).seconds
        step = 1 / fps
        reader = try AVAssetReader(asset: asset)
        let format = kCVPixelFormatType_420YpCbCr8BiPlanarFullRange
        if transform.isIdentity {
            let scale = min(1, longestSide / max(display.width, display.height))
            let even = { (side: CGFloat) in max(2, Int((side * scale / 2).rounded()) * 2) }
            output = AVAssetReaderTrackOutput(track: track, outputSettings: [
                kCVPixelBufferPixelFormatTypeKey as String: format,
                kCVPixelBufferWidthKey as String: even(display.width),
                kCVPixelBufferHeightKey as String: even(display.height),
            ])
        } else {
            let composed = AVAssetReaderVideoCompositionOutput(videoTracks: [track], videoSettings: [
                kCVPixelBufferPixelFormatTypeKey as String: format,
            ])
            composed.videoComposition = try await AVMutableVideoComposition.videoComposition(withPropertiesOf: asset)
            output = composed
        }
        reader.add(output)
        if fromSec > 0 {
            reader.timeRange = CMTimeRange(start: CMTime(seconds: fromSec, preferredTimescale: 600), duration: .positiveInfinity)
            nextSec = fromSec - 0.001
        }
        guard reader.startReading() else {
            throw ScanError("cannot read \(asset.url.lastPathComponent): \(reader.error?.localizedDescription ?? "unknown format")")
        }
    }

    /// When the next frame may be taken. It keeps the grid; after a gap in the movie it starts again one step after the frame.
    static func after(_ nextSec: Double, taken at: Double, step: Double) -> Double {
        at >= nextSec + step - 0.002 ? at + step : nextSec + step
    }

    func next() throws -> SampledFrame? {
        while let sample = output.copyNextSampleBuffer() {
            let time = CMSampleBufferGetPresentationTimeStamp(sample), at = time.seconds
            guard at.isFinite, at >= nextSec - 0.002, let pixels = CMSampleBufferGetImageBuffer(sample) else { continue }
            nextSec = Self.after(nextSec, taken: at, step: step)
            count += 1
            return SampledFrame(time: time, pixels: pixels)
        }
        if reader.status == .failed {
            throw ScanError("the movie stopped decoding: \(reader.error?.localizedDescription ?? "unknown error")")
        }
        return nil
    }
}

/// A small grey copy of a frame, for the straight edges of a webcam box.
struct GreyPlane {
    static let longestSide = 480.0

    let atSec: Double
    let width: Int
    let height: Int
    let pixels: [UInt8]

    init(atSec: Double, width: Int, height: Int, pixels: [UInt8]) {
        self.atSec = atSec
        self.width = width
        self.height = height
        self.pixels = pixels
    }

    init(_ frame: SampledFrame) throws {
        CVPixelBufferLockBaseAddress(frame.pixels, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(frame.pixels, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddressOfPlane(frame.pixels, 0) else { throw ScanError("a frame has no grey plane") }
        let fullWidth = CVPixelBufferGetWidthOfPlane(frame.pixels, 0), fullHeight = CVPixelBufferGetHeightOfPlane(frame.pixels, 0)
        let scale = min(1, Self.longestSide / Double(max(fullWidth, fullHeight)))
        let width = max(16, Int(Double(fullWidth) * scale)), height = max(16, Int(Double(fullHeight) * scale))
        var pixels = [UInt8](repeating: 0, count: width * height)
        var source = vImage_Buffer(data: base, height: vImagePixelCount(fullHeight), width: vImagePixelCount(fullWidth),
                                   rowBytes: CVPixelBufferGetBytesPerRowOfPlane(frame.pixels, 0))
        let error = pixels.withUnsafeMutableBytes { raw -> vImage_Error in
            var target = vImage_Buffer(data: raw.baseAddress, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width)
            return vImageScale_Planar8(&source, &target, nil, vImage_Flags(kvImageNoFlags))
        }
        guard error == kvImageNoError else { throw ScanError("a frame could not be made smaller (vImage \(error))") }
        self.init(atSec: frame.atSec, width: width, height: height, pixels: pixels)
    }
}
