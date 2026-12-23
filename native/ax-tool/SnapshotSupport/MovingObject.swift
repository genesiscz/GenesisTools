import CoreGraphics
import Foundation

/// `chase <ms> --color r,g,b --size w,h`: click the one object of this color and size where it is now. The size is
/// a share of the window, because the caller saw the object in a picture of another scale.
public struct ChaseRequest: Equatable {
    public let milliseconds: Int
    public let color: [Int]
    public let size: CGSize

    public init?(_ argv: [String]) {
        guard argv.count == 5, let ms = Int(argv[0]), (1...2000).contains(ms), argv[1] == "--color", argv[3] == "--size" else { return nil }
        let colorParts = argv[2].split(separator: ",", omittingEmptySubsequences: false)
        let sizeParts = argv[4].split(separator: ",", omittingEmptySubsequences: false)
        let color = colorParts.compactMap { Int($0) }
        let size = sizeParts.compactMap { Double($0) }
        // A part that is no number is a wrong request, not a part to leave out.
        guard color.count == colorParts.count, size.count == sizeParts.count, color.count == 3, color.allSatisfy({ (0...255).contains($0) }),
              size.count == 2, size.allSatisfy({ $0 > 0 && $0 < 1 }) else { return nil }
        milliseconds = ms
        self.color = color
        self.size = CGSize(width: size[0], height: size[1])
    }
}

/// Tightly packed RGBA, the top row first.
public struct ColorImage: Equatable {
    public let width: Int
    public let height: Int
    let pixels: [UInt8]

    public init?(width: Int, height: Int, pixels: [UInt8]) {
        guard width > 0, height > 0, pixels.count == width * height * 4 else { return nil }
        self.width = width
        self.height = height
        self.pixels = pixels
    }

    public init?(_ image: CGImage) {
        let (width, height) = (image.width, image.height)
        guard width > 0, height > 0, width <= 4096, height <= 4096, let space = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
        var buffer = [UInt8](repeating: 0, count: width * height * 4)
        let drawn = buffer.withUnsafeMutableBytes { bytes -> Bool in
            guard let context = CGContext(data: bytes.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: space,
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { return nil }
        self.init(width: width, height: height, pixels: buffer)
    }
}

extension ChaseRequest {
    /// Two pictures of one window go through different color profiles, and an edge pixel mixes with the background.
    private static let colorTolerance = 40

    /// The middle of every object that looks like the wanted one, as shares of the picture.
    public func places(in image: ColorImage) -> [CGPoint] {
        let (width, height) = (image.width, image.height)
        let wanted = CGSize(width: size.width * Double(width), height: size.height * Double(height))
        var open = [Bool](repeating: false, count: width * height)
        image.pixels.withUnsafeBufferPointer { pixels in
            for index in open.indices {
                open[index] = (0..<3).allSatisfy { abs(Int(pixels[index * 4 + $0]) - color[$0]) <= Self.colorTolerance }
            }
        }
        var found: [CGPoint] = []
        var stack: [Int] = []
        for start in open.indices where open[start] {
            open[start] = false
            stack.append(start)
            var (count, sumX, sumY) = (0, 0, 0)
            var (minX, maxX, minY, maxY) = (width, 0, height, 0)
            while let index = stack.popLast() {
                let (x, y) = (index % width, index / width)
                count += 1
                sumX += x
                sumY += y
                (minX, maxX, minY, maxY) = (min(minX, x), max(maxX, x), min(minY, y), max(maxY, y))
                for (inside, next) in [(x > 0, index - 1), (x < width - 1, index + 1), (y > 0, index - width), (y < height - 1, index + width)]
                where inside && open[next] {
                    open[next] = false
                    stack.append(next)
                }
            }
            func fits(_ length: Int, _ expected: Double) -> Bool { abs(Double(length) - expected) <= max(3, expected * 0.3) }
            guard fits(maxX - minX + 1, wanted.width), fits(maxY - minY + 1, wanted.height) else { continue }
            found.append(CGPoint(x: (Double(sumX) / Double(count) + 0.5) / Double(width),
                                 y: (Double(sumY) / Double(count) + 0.5) / Double(height)))
        }
        return found
    }
}

/// The last two frames that differ in color, oldest first. A change of color alone leaves the gray picture equal, so
/// the gray history cannot decide which of these to keep.
public struct ColorTimeline {
    public private(set) var frames: [(captured: Double, image: ColorImage)] = []

    public init() {}

    public mutating func record(_ image: ColorImage, captured: Double) {
        guard captured.isFinite, captured > (frames.last?.captured ?? -.infinity), image != frames.last?.image else { return }
        frames = frames.suffix(1) + [(captured, image)]
    }
}

/// Where the object was in the newest frames, oldest first.
public struct MovingObject {
    public struct Sighting: Equatable {
        public let time: Double
        public let place: CGPoint

        public init(time: Double, place: CGPoint) {
            self.time = time
            self.place = place
        }
    }

    /// Frames come only while something changes, so an object without a new frame for this long stands still.
    public static let stillAfter = 0.12

    /// The point to click: checked by `check` itself, never one computed after the check. The object goes on while a
    /// check runs, so the point is aimed one check ahead.
    public static func aim(clock: () -> TimeInterval, point: (TimeInterval) -> CGPoint?,
                           check: (CGPoint) throws -> Void) rethrows -> CGPoint? {
        let began = clock()
        guard let near = point(began) else { return nil }
        try check(near)
        let now = clock()
        guard let place = point(now + (now - began)) else { return nil }
        try check(place)
        return place
    }

    /// The place at `time`, or nil while one more frame is needed to tell how the object moves, or when the object would
    /// be outside the picture by then. `seenAt` is when the frames were read: only that says whether the object is
    /// still, because a slow check moves `time` on while no newer frame is looked at.
    public static func place(_ sightings: [Sighting], at time: Double, seenAt: Double? = nil) -> CGPoint? {
        guard let last = sightings.last else { return nil }
        if (seenAt ?? time) - last.time > stillAfter { return last.place }
        guard sightings.count > 1 else { return nil }
        let before = sightings[sightings.count - 2]
        let gap = last.time - before.time
        // A longer gap is a pause, and the speed before it says nothing.
        guard gap > 0, gap <= stillAfter else { return nil }
        let share = (time - last.time) / gap
        let place = CGPoint(x: last.place.x + (last.place.x - before.place.x) * share,
                            y: last.place.y + (last.place.y - before.place.y) * share)
        return (0..<1).contains(place.x) && (0..<1).contains(place.y) ? place : nil
    }
}
