import CoreImage
import CoreVideo
import Foundation
import Vision

/// The models that can cut one still out. All of them ship with macOS.
enum CutoutMethod: String, CaseIterable {
    /// The person mask that the scan's matte uses for a movie.
    case balanced
    /// The person mask at the slowest, finest level.
    case accurate
    /// The subject that stands out of the picture, as Finder's "Remove Background" finds it.
    case subject
    /// One mask for each person, so a second person in the window is left out.
    case person

    /// The mask of `box` (0...1 from the top left) of `frame`, at the size of that part in pixels. `face` picks the
    /// instance when the model answers more than one. nil when the model found nothing around the face.
    func mask(of frame: CVPixelBuffer, box: CGRect, face: CGRect) throws -> Plane? {
        let image = CIImage(cvPixelBuffer: frame), whole = image.extent
        let part = CGRect(x: box.minX * whole.width, y: (1 - box.maxY) * whole.height, width: box.width * whole.width,
                          height: box.height * whole.height).integral.intersection(whole)
        guard part.width >= 2, part.height >= 2 else { return nil }
        let cropped = image.cropped(to: part).transformed(by: CGAffineTransform(translationX: -part.minX, y: -part.minY))
        let width = Int(part.width), height = Int(part.height)
        // The face inside the part, 0...1 from the top left.
        let inside = CGRect(x: (face.minX - box.minX) / box.width, y: (face.minY - box.minY) / box.height,
                            width: face.width / box.width, height: face.height / box.height)
        let handler = VNImageRequestHandler(ciImage: cropped)
        let buffer: CVPixelBuffer?
        switch self {
        case .balanced, .accurate:
            let request = VNGeneratePersonSegmentationRequest()
            request.qualityLevel = self == .accurate ? .accurate : .balanced
            request.outputPixelFormat = kCVPixelFormatType_OneComponent8
            try handler.perform([request])
            buffer = request.results?.first?.pixelBuffer
        case .subject, .person:
            let request: VNImageBasedRequest = self == .subject ? VNGenerateForegroundInstanceMaskRequest()
                : VNGeneratePersonInstanceMaskRequest()
            try handler.perform([request])
            guard let found = (request.results as? [VNInstanceMaskObservation])?.first,
                  let instance = Self.instance(of: found, at: CGPoint(x: inside.midX, y: inside.midY)) else { return nil }
            buffer = try found.generateScaledMaskForImage(forInstances: [instance], from: handler)
        }
        guard let buffer else { return nil }
        return try Plane(mask: buffer, width: width, height: height)
    }

    /// The instance under `point` (0...1 from the top left), else the largest one.
    private static func instance(of found: VNInstanceMaskObservation, at point: CGPoint) -> Int? {
        let map = found.instanceMask
        CVPixelBufferLockBaseAddress(map, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(map, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(map) else { return nil }
        let width = CVPixelBufferGetWidth(map), height = CVPixelBufferGetHeight(map), row = CVPixelBufferGetBytesPerRow(map)
        let labels = base.assumingMemoryBound(to: UInt8.self)
        let x = min(width - 1, max(0, Int(point.x * Double(width)))), y = min(height - 1, max(0, Int(point.y * Double(height))))
        if labels[y * row + x] != 0 { return Int(labels[y * row + x]) }
        var size: [Int: Int] = [:]
        for row_ in 0..<height {
            for column in 0..<width where labels[row_ * row + column] != 0 {
                size[Int(labels[row_ * row + column]), default: 0] += 1
            }
        }
        return size.max { $0.value < $1.value }?.key
    }
}

extension Plane {
    /// A model's mask, 8 bit or float, scaled to the size asked for.
    init(mask: CVPixelBuffer, width: Int, height: Int) throws {
        guard CVPixelBufferGetPixelFormatType(mask) == kCVPixelFormatType_OneComponent32Float else {
            try self.init(mask, width: width, height: height)
            return
        }
        CVPixelBufferLockBaseAddress(mask, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(mask, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(mask) else { throw ScanError("a mask has no pixels") }
        let across = CVPixelBufferGetWidth(mask), down = CVPixelBufferGetHeight(mask)
        let row = CVPixelBufferGetBytesPerRow(mask) / 4
        let values = base.assumingMemoryBound(to: Float.self)
        var pixels = [UInt8](repeating: 0, count: width * height)
        for y in 0..<height {
            let from = min(down - 1, y * down / height)
            for x in 0..<width {
                pixels[y * width + x] = UInt8(min(1, max(0, values[from * row + min(across - 1, x * across / width)])) * 255)
            }
        }
        self.init(width: width, height: height, pixels: pixels)
    }
}

/// What a mask says about itself. All numbers are read inside the card's cut: the part that a person would see.
struct MaskMeasures {
    /// The share of the cut that the person covers.
    var cover = 0.0
    /// Half transparent pixels, for each pixel of outline: the width of the soft edge in pixels.
    var softness = 0.0
    /// The share of the face that is inside the mask.
    var faceCovered = 0.0
    /// The share of the mask's top, left and right side of the webcam window that the person touches. A person touches
    /// the bottom; a mask that touches another side is cut there, or has taken the background.
    var topTouch = 0.0, sideTouch = 0.0
    /// The share of the mask that is in its largest piece.
    var mainPiece = 0.0
    /// The share of the pixels inside the outline that are holes (not covered, but shut in).
    var holes = 0.0

    var fields: [String: Double] {
        ["cover": round3(cover), "softness": round3(softness), "faceCovered": round3(faceCovered), "topTouch": round3(topTouch),
         "sideTouch": round3(sideTouch), "mainPiece": round3(mainPiece), "holes": round3(holes)]
    }

    /// `cut` and `face` are 0...1 of the mask, from the top left.
    init(_ mask: Plane, cut: CGRect, face: CGRect) {
        let w = mask.width, h = mask.height
        let columns = max(0, Int(cut.minX * Double(w)))..<min(w, max(1, Int(cut.maxX * Double(w))))
        let rows = max(0, Int(cut.minY * Double(h)))..<min(h, max(1, Int(cut.maxY * Double(h))))
        guard columns.count > 2, rows.count > 2 else { return }
        let total = columns.count * rows.count
        var covered = 0, soft = 0, outline = 0
        for y in rows {
            for x in columns {
                let value = mask.pixels[y * w + x]
                if value > 127 { covered += 1 }
                if value > 25, value < 230 { soft += 1 }
                if value > 127, x + 1 < w, y + 1 < h, mask.pixels[y * w + x + 1] <= 127 || mask.pixels[(y + 1) * w + x] <= 127 {
                    outline += 1
                }
                if value > 127, x > 0, y > 0, mask.pixels[y * w + x - 1] <= 127 || mask.pixels[(y - 1) * w + x] <= 127 {
                    outline += 1
                }
            }
        }
        cover = Double(covered) / Double(total)
        softness = outline > 0 ? Double(soft) / Double(outline) : 0

        let inner = face.insetBy(dx: face.width * 0.2, dy: face.height * 0.2)
        var faceTotal = 0, faceIn = 0
        for y in max(0, Int(inner.minY * Double(h)))..<min(h, Int(inner.maxY * Double(h))) {
            for x in max(0, Int(inner.minX * Double(w)))..<min(w, Int(inner.maxX * Double(w))) {
                faceTotal += 1
                if mask.pixels[y * w + x] > 127 { faceIn += 1 }
            }
        }
        faceCovered = faceTotal > 0 ? Double(faceIn) / Double(faceTotal) : 0

        // Only the sides of the cut that are the window's own edge: elsewhere the card cuts the picture itself.
        if cut.minY <= 0.005 {
            topTouch = Double(columns.filter { mask.pixels[$0] > 127 }.count) / Double(columns.count)
        }
        var sides: [Double] = []
        if cut.minX <= 0.005 { sides.append(Double(rows.filter { mask.pixels[$0 * w] > 127 }.count) / Double(rows.count)) }
        if cut.maxX >= 0.995 { sides.append(Double(rows.filter { mask.pixels[$0 * w + w - 1] > 127 }.count) / Double(rows.count)) }
        sideTouch = sides.max() ?? 0

        let pieces = Self.pieces(mask, columns: columns, rows: rows)
        mainPiece = covered > 0 ? Double(pieces.largest) / Double(covered) : 0
        holes = covered > 0 ? Double(pieces.holes) / Double(covered) : 0
    }

    /// The largest connected piece of the mask, and the pixels that are not covered and cannot be reached from the side
    /// of the cut.
    private static func pieces(_ mask: Plane, columns: Range<Int>, rows: Range<Int>) -> (largest: Int, holes: Int) {
        let w = columns.count, h = rows.count
        var on: [Bool] = []
        on.reserveCapacity(w * h)
        for y in rows {
            for x in columns { on.append(mask.pixels[y * mask.width + x] > 127) }
        }
        var seen = [Bool](repeating: false, count: w * h)
        func fill(_ start: Int) -> Int {
            var stack = [start], size = 0
            seen[start] = true
            while let at = stack.popLast() {
                size += 1
                let x = at % w, y = at / w
                for (nx, ny) in [(x - 1, y), (x + 1, y), (x, y - 1), (x, y + 1)] where nx >= 0 && nx < w && ny >= 0 && ny < h {
                    let next = ny * w + nx
                    if !seen[next], on[next] == on[start] {
                        seen[next] = true
                        stack.append(next)
                    }
                }
            }
            return size
        }
        for x in 0..<w {
            for start in [x, (h - 1) * w + x] where !on[start] && !seen[start] { _ = fill(start) }
        }
        for y in 0..<h {
            for start in [y * w, y * w + w - 1] where !on[start] && !seen[start] { _ = fill(start) }
        }
        var holes = 0, largest = 0
        for index in 0..<(w * h) where !seen[index] {
            if on[index] { largest = max(largest, fill(index)) } else { holes += fill(index) }
        }
        return (largest, holes)
    }
}

/// How much two masks of the same size agree inside `cut` (0...1 from the top left): shared area over joined area.
func maskAgreement(_ a: Plane, _ b: Plane, cut: CGRect) -> Double {
    guard a.width == b.width, a.height == b.height else { return 0 }
    var shared = 0, joined = 0
    for y in max(0, Int(cut.minY * Double(a.height)))..<min(a.height, Int(cut.maxY * Double(a.height))) {
        for x in max(0, Int(cut.minX * Double(a.width)))..<min(a.width, Int(cut.maxX * Double(a.width))) {
            let p = a.pixels[y * a.width + x] > 127, q = b.pixels[y * b.width + x] > 127
            if p && q { shared += 1 }
            if p || q { joined += 1 }
        }
    }
    return joined > 0 ? Double(shared) / Double(joined) : 0
}

func round3(_ value: Double) -> Double { (value * 1000).rounded() / 1000 }

/// The part of the webcam window that a card shows: head and shoulders, with room above for a cap or hair.
func bustCut(face: CGRect, box: CGRect, aspect: Double) -> CGRect {
    // Widths and heights are shares of different sides of the picture; `aspect` is width over height of the frame.
    let side = face.width * 2.4
    let cut = CGRect(x: face.midX - side / 2, y: face.minY - face.height * 0.75, width: side, height: side * aspect)
    let inside = cut.intersection(box)
    return inside.isNull ? box : inside
}
