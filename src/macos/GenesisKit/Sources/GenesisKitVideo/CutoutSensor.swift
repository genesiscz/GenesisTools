import AVFoundation
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// The still cut-out of the card. Without `at` it reads the faces of the whole clip, one "reading" line each; with `at`
/// it cuts the person out of that frame with each model, writes a transparent PNG per model and prints its measures
/// (src/clips/lib/cutout.ts chooses the frame and the model, and decides whether a person may see it).
struct CutoutSensor {
    static let fps = 4.0
    /// The models that are worth a mask: the person instance mask was a haze on most clips, and the accurate person mask
    /// looked like the balanced one.
    static let methods: [CutoutMethod] = [.balanced, .subject]

    let folder: URL
    /// The webcam window, 0...1 from the top left; nil when a person fills the picture.
    let window: CGRect?
    let at: Double?
    let lines: ScanLines
    let pace: Pace

    func run(asset: AVURLAsset) async throws {
        if let at {
            try await cut(asset, at: at)
        } else {
            try await read(asset)
        }
    }

    private var box: CGRect { window ?? CGRect(x: 0, y: 0, width: 1, height: 1) }

    private func read(_ asset: AVURLAsset) async throws {
        let sampler = try await FrameSampler(asset: asset, fps: Self.fps, longestSide: 1920)
        let reader = FaceReader()
        var tenth = 0
        while let frame = try pace.work("decode", { try sampler.next() }) {
            try autoreleasepool {
                if let found = try pace.work("faces", { try reader.read(frame, window: box) }) {
                    lines.write(["type": "reading", "reading": found.fields])
                }
            }
            let now = Int(frame.atSec / max(0.1, sampler.durationSec) * 10)
            if now > tenth {
                tenth = now
                lines.write(["type": "progress", "percent": min(100, now * 10)])
            }
        }
    }

    private func cut(_ asset: AVURLAsset, at: Double) async throws {
        let step = 1 / Self.fps
        let sampler = try await FrameSampler(asset: asset, fps: Self.fps, fromSec: max(0, at - step - 0.05), longestSide: 1920)
        var frames: [SampledFrame] = []
        while let frame = try sampler.next(), frame.atSec <= at + step + 0.05 { frames.append(frame) }
        guard let index = frames.indices.min(by: { abs(frames[$0].atSec - at) < abs(frames[$1].atSec - at) }) else {
            throw ScanError("there is no frame at \(at) s")
        }
        let main = frames[index]
        guard let reading = try FaceReader().read(main, window: box) else {
            lines.write(["type": "cutout-face", "facePx": 0, "quality": 0, "agreement": NSNull()])
            return
        }
        let face = reading.face
        let cut = bustCut(face: face, box: box, aspect: sampler.display.width / sampler.display.height)
        let inCut = relative(cut), inFace = relative(face)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var masks: [CutoutMethod: Plane] = [:]
        for method in Self.methods {
            guard let mask = try pace.work("cutout", { try method.mask(of: main.pixels, box: box, face: face) }) else { continue }
            masks[method] = mask
            let fields = MaskMeasures(mask, cut: inCut, face: inFace).fields
            var near: [Double] = []
            for other in [index - 1, index + 1] where frames.indices.contains(other) {
                if let second = try method.mask(of: frames[other].pixels, box: box, face: face) {
                    near.append(maskAgreement(mask, second, cut: inCut))
                }
            }
            let target = folder.appendingPathComponent("\(method.rawValue).png")
            // The plain person mask leaves a grey haze around the head; the subject mask is used as it is.
            try writeCutout(main.pixels, mask: method == .balanced ? mask.withoutDoubt() : mask, cut: cut, inCut: inCut, to: target)
            var line: [String: Any] = ["type": "cutout", "method": method.rawValue, "path": target.path,
                                       "neighbour": near.min().map { round3($0) as Any } ?? NSNull()]
            line.merge(fields) { own, _ in own }
            lines.write(line)
        }
        let agreement = masks[.balanced].flatMap { a in masks[.subject].map { maskAgreement(a, $0, cut: inCut) } }
        lines.write(["type": "cutout-face", "atSec": round3(main.atSec),
                     "facePx": Int((face.width * sampler.display.width).rounded()), "quality": round3(reading.quality),
                     "agreement": agreement.map { round3($0) as Any } ?? NSNull()])
    }

    /// A part of the picture as a share of the webcam window.
    private func relative(_ part: CGRect) -> CGRect {
        CGRect(x: (part.minX - box.minX) / box.width, y: (part.minY - box.minY) / box.height, width: part.width / box.width,
               height: part.height / box.height)
    }

    /// The bust of the frame with the mask as its alpha.
    private func writeCutout(_ pixels: CVPixelBuffer, mask: Plane, cut: CGRect, inCut: CGRect, to target: URL) throws {
        let image = CIImage(cvPixelBuffer: pixels), whole = image.extent
        let part = CGRect(x: cut.minX * whole.width, y: (1 - cut.maxY) * whole.height, width: cut.width * whole.width,
                          height: cut.height * whole.height).integral.intersection(whole)
        let grey = CIImage(bitmapData: Data(mask.pixels), bytesPerRow: mask.width, size: CGSize(width: mask.width, height: mask.height),
                           format: .L8, colorSpace: nil)
        // CoreImage counts from the bottom; the mask's rows and the cut count from the top.
        let inMask = CGRect(x: inCut.minX * Double(mask.width), y: (1 - inCut.maxY) * Double(mask.height),
                            width: inCut.width * Double(mask.width), height: inCut.height * Double(mask.height))
        let alpha = grey.cropped(to: inMask.integral)
            .transformed(by: CGAffineTransform(translationX: -inMask.integral.minX, y: -inMask.integral.minY))
            .transformed(by: CGAffineTransform(scaleX: part.width / inMask.integral.width, y: part.height / inMask.integral.height))
        let colour = image.cropped(to: part).transformed(by: CGAffineTransform(translationX: -part.minX, y: -part.minY))
        let blend = CIFilter(name: "CIBlendWithMask", parameters: [
            kCIInputImageKey: colour, kCIInputMaskImageKey: alpha, kCIInputBackgroundImageKey: CIImage.empty(),
        ])
        let context = CIContext()
        guard let output = blend?.outputImage,
              let made = context.createCGImage(output, from: CGRect(origin: .zero, size: part.size)),
              let destination = CGImageDestinationCreateWithURL(target as CFURL, UTType.png.identifier as CFString, 1, nil) else {
            throw ScanError("the cut-out could not be drawn")
        }
        CGImageDestinationAddImage(destination, made, nil)
        guard CGImageDestinationFinalize(destination) else { throw ScanError("the cut-out could not be written to \(target.path)") }
    }
}
