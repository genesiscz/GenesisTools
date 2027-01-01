import Accelerate
import CoreImage
import CoreVideo
import Foundation
import Vision

/// One 8-bit picture in memory, rows without padding.
struct Plane: Equatable {
    let width: Int
    let height: Int
    var pixels: [UInt8]

    init(width: Int, height: Int, pixels: [UInt8]) {
        self.width = width
        self.height = height
        self.pixels = pixels
    }

    /// The first plane of `buffer` (the whole of a grey one, the brightness of a video one), or the part `box` of it
    /// (0...1 from the top left), at the size asked for.
    init(_ buffer: CVPixelBuffer, box: CGRect = CGRect(x: 0, y: 0, width: 1, height: 1), width: Int, height: Int) throws {
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let planar = CVPixelBufferIsPlanar(buffer)
        guard let base = planar ? CVPixelBufferGetBaseAddressOfPlane(buffer, 0) : CVPixelBufferGetBaseAddress(buffer) else {
            throw ScanError("a frame has no grey plane")
        }
        let fullWidth = CVPixelBufferGetWidth(buffer), fullHeight = CVPixelBufferGetHeight(buffer)
        let rowBytes = planar ? CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) : CVPixelBufferGetBytesPerRow(buffer)
        let left = min(fullWidth - 2, Int((box.minX * Double(fullWidth)).rounded()))
        let top = min(fullHeight - 2, Int((box.minY * Double(fullHeight)).rounded()))
        let across = min(fullWidth - left, max(2, Int((box.width * Double(fullWidth)).rounded())))
        let down = min(fullHeight - top, max(2, Int((box.height * Double(fullHeight)).rounded())))
        var source = vImage_Buffer(data: base.advanced(by: top * rowBytes + left), height: vImagePixelCount(down),
                                   width: vImagePixelCount(across), rowBytes: rowBytes)
        var pixels = [UInt8](repeating: 0, count: width * height)
        let error = pixels.withUnsafeMutableBytes { raw -> vImage_Error in
            var target = vImage_Buffer(data: raw.baseAddress, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width)
            return vImageScale_Planar8(&source, &target, nil, vImage_Flags(kvImageEdgeExtend))
        }
        guard error == kvImageNoError else { throw ScanError("a frame could not be scaled (vImage \(error))") }
        self.init(width: width, height: height, pixels: pixels)
    }

    /// A mask without the model's doubts. Lights and smoke behind the person come as a half grey haze, and a text behind
    /// the person must not show through as a ghost there.
    func withoutDoubt(from low: Double = 0.45, to high: Double = 0.85) -> Plane {
        let table = (0...255).map { level -> UInt8 in
            let t = min(1, max(0, (Double(level) / 255 - low) / (high - low)))
            return UInt8((t * t * (3 - 2 * t) * 255).rounded())
        }
        return Plane(width: width, height: height, pixels: pixels.map { table[Int($0)] })
    }

    /// The first row that a twentieth of the width fills, 0...1 from the top; nil for an empty mask. A light that the mask
    /// took in is smaller than that.
    var top: Double? {
        (0..<height).first { row in
            pixels[(row * width)..<((row + 1) * width)].reduce(0) { $0 + ($1 > 128 ? 1 : 0) } * 20 >= width
        }.map { Double($0) / Double(height) }
    }
    func mixed(with other: Plane, share: Float) -> Plane {
        let part = Int((min(1, max(0, share)) * 256).rounded())
        var out = self
        for index in 0..<min(pixels.count, other.pixels.count) {
            out.pixels[index] = UInt8((Int(pixels[index]) * (256 - part) + Int(other.pixels[index]) * part) >> 8)
        }
        return out
    }
    /// Each pixel the mean of the square of `side` pixels (odd) around it.
    func blurred(_ side: Int) -> Plane {
        var out = pixels
        var input = pixels
        input.withUnsafeMutableBytes { from in
            out.withUnsafeMutableBytes { to in
                var source = vImage_Buffer(data: from.baseAddress, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width)
                var target = vImage_Buffer(data: to.baseAddress, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: width)
                vImageBoxConvolve_Planar8(&source, &target, nil, 0, 0, UInt32(side), UInt32(side), 0, vImage_Flags(kvImageEdgeExtend))
            }
        }
        return Plane(width: width, height: height, pixels: out)
    }
}

/// Vision's person mask. The same request sees every frame of a scene, so its model remembers the frame before; a new
/// scene starts a new request.
final class PersonMasker {
    private let level: VNGeneratePersonSegmentationRequest.QualityLevel
    private let remembers: Bool
    private var request: VNGeneratePersonSegmentationRequest
    private var handler = VNSequenceRequestHandler()

    init(level: VNGeneratePersonSegmentationRequest.QualityLevel = .balanced, remembers: Bool = true) {
        self.level = level
        self.remembers = remembers
        request = Self.request(level)
    }

    private static func request(_ level: VNGeneratePersonSegmentationRequest.QualityLevel) -> VNGeneratePersonSegmentationRequest {
        let request = VNGeneratePersonSegmentationRequest()
        request.qualityLevel = level
        request.outputPixelFormat = kCVPixelFormatType_OneComponent8
        return request
    }

    func startScene() {
        request = Self.request(level)
        handler = VNSequenceRequestHandler()
    }

    /// The mask of the part `box` (0...1 from the top left) of a frame, or nil when the model gave none.
    func mask(_ frame: CVPixelBuffer, box: CGRect) throws -> CVPixelBuffer? {
        if !remembers { startScene() }
        if box == CGRect(x: 0, y: 0, width: 1, height: 1) {
            try handler.perform([request], on: frame)
        } else {
            let image = CIImage(cvPixelBuffer: frame), whole = image.extent
            let part = CGRect(x: box.minX * whole.width, y: (1 - box.maxY) * whole.height, width: box.width * whole.width,
                              height: box.height * whole.height).integral.intersection(whole)
            try handler.perform([request], on: image.cropped(to: part)
                .transformed(by: CGAffineTransform(translationX: -part.minX, y: -part.minY)))
        }
        return request.results?.first?.pixelBuffer
    }
}

/// Holds the mask still where the picture is still, and measures how much it flickers there. A new mask counts in full
/// where the picture moved; where it did not, only a small share of the change gets through. The doubts are cut off after
/// that, because the cut makes every small change of a half grey haze large.
struct SteadyMask {
    /// Grey levels of change (of 255, after a small blur) up to which a pixel counts as still, and from which as moved.
    /// They hold for a bright place; a black cap that moves over a dark room changes the picture by a few levels only.
    static let still = 2.0, moved = 8.0
    static let share = 0.12

    static func sensitivity(brightness: Int) -> Double { 1 / min(1, 0.35 + Double(brightness) / 130) }

    struct Flicker {
        private(set) var edge = 0.0, edgePixels = 0.0

        /// Mean change of the mask, in grey levels of 255, on its soft edge where the picture barely moved.
        var mean: Double { edgePixels > 0 ? edge / edgePixels : 0 }

        mutating func add(_ change: Double, pixels: Double) {
            edge += change
            edgePixels += pixels
        }

        static func + (a: Flicker, b: Flicker) -> Flicker {
            var sum = a
            sum.add(b.edge, pixels: b.edgePixels)
            return sum
        }
    }

    struct Step {
        var mask: Plane
        var raw = Flicker()
        var held = Flicker()
        /// The share of the picture that the person covers, 0...1.
        var cover = 0.0
    }

    private var last: (held: Plane, mask: Plane, raw: Plane, grey: Plane)?

    mutating func startScene() { last = nil }

    mutating func next(_ raw: Plane, grey: Plane) -> Step {
        let count = raw.pixels.count
        let sure = raw.withoutDoubt()
        var step = Step(mask: sure)
        step.cover = Double(sure.pixels.reduce(0) { $0 + Int($1) }) / Double(255 * count)
        guard let last, last.mask.pixels.count == count, grey.pixels.count == count else {
            self.last = (raw, sure, sure, grey)
            return step
        }
        let gain = (0...255).map { Self.sensitivity(brightness: $0) * 8 }
        var change = Plane(width: grey.width, height: grey.height, pixels: [UInt8](repeating: 0, count: count))
        for index in 0..<count {
            let a = Int(grey.pixels[index]), b = Int(last.grey.pixels[index])
            change.pixels[index] = UInt8(min(255, Double(abs(a - b)) * gain[max(a, b)]))
        }
        change = change.blurred(9)
        let share = (0...255).map { level -> Double in
            let t = min(1, max(0, (Double(level) / 8 - Self.still) / (Self.moved - Self.still)))
            return Self.share + (1 - Self.share) * t * t * (3 - 2 * t)
        }
        let quiet = UInt8(Self.still * 8)
        var held = raw
        for index in 0..<count {
            let now = Double(raw.pixels[index]), before = Double(last.held.pixels[index])
            // The step of a rounded mean stops short of its goal; a still edge must not stay grey for ever.
            guard abs(now - before) >= 4 else { continue }
            // The model is sure on both sides of a real move: a cap that rises in front of a dark wall turns from nothing to
            // all there, and the picture hardly changes. A flickering chair stays in between.
            let flip = min(1, max(0, (abs(now - before) - 110) / 90)) * 0.7
            held.pixels[index] = UInt8(min(255, max(0, (before + (now - before) * max(flip, share[Int(change.pixels[index])])).rounded())))
        }
        step.mask = held.withoutDoubt()
        var rawChange = 0, heldChange = 0, edges = 0
        for index in 0..<count {
            guard change.pixels[index] <= quiet else { continue }
            let old = last.raw.pixels[index], now = sure.pixels[index]
            guard (old > 12 && old < 243) || (now > 12 && now < 243) else { continue }
            edges += 1
            rawChange += abs(Int(now) - Int(old))
            heldChange += abs(Int(step.mask.pixels[index]) - Int(last.mask.pixels[index]))
        }
        step.raw.add(Double(rawChange), pixels: Double(edges))
        step.held.add(Double(heldChange), pixels: Double(edges))
        self.last = (held, step.mask, sure, grey)
        return step
    }
}
