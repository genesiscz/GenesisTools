import CoreGraphics
import Foundation

/// Finds the webcam window of a stream: a rectangle with straight edges around a face that stays in one place while the
/// game behind it moves. It names nothing when a person fills the picture, and nothing when the webcam has no edges (a
/// cut-out person): a guessed box would crop a face.
struct WebcamFinder {
    struct Webcam {
        /// 0...1 from the top left.
        var box: CGRect
        var fromSec: Double
        var toSec: Double
        /// How clear its edges are, 0...1.
        var score: Double
    }

    /// Where one person's face was over a stretch of the movie.
    private struct Track {
        var faces: [(atSec: Double, box: CGRect)]
        var last: CGRect { faces[faces.count - 1].box }
    }

    private static let minimumFaces = 5
    /// The weakest side a box may have, and what a side must have on average over a wrong line.
    static let weakestSide = 0.12
    private static let ordinarySide = 0.15
    /// An average side of this strength is as clear as it gets.
    private static let clearSide = 0.45
    private static let linesPerSide = 10
    private static let mostTracks = 8
    /// The smallest share of the picture a webcam takes; below it stand portraits and icons of the game.
    private static let smallest = 0.018
    /// How far a hand misses a line, as a share of the picture.
    private static let handReach = 0.03

    let planes: [GreyPlane]
    let step: Double
    let durationSec: Double

    func find(_ samples: [HeadSensor.Sample], known: CGRect?) -> [Webcam] {
        guard !planes.isEmpty else { return [] }
        if let known {
            for box in [known, snapped(known)].compactMap({ $0 }) {
                let spans = shown(box)
                if !spans.isEmpty { return spans }
            }
        }

        // A stream that watches another video shows two faces in two windows. The webcam is the one that stays longest,
        // and of two that stay it is the smaller.
        let windows = tracks(samples).prefix(Self.mostTracks).compactMap { box(around: $0).map(shown) }.filter { !$0.isEmpty }
        let weight = { (spans: [Webcam]) in
            spans.reduce(0) { $0 + ($1.toSec - $1.fromSec) * $1.score } * (1 - Double(spans[0].box.width * spans[0].box.height))
        }
        var webcams: [Webcam] = []
        for spans in windows.sorted(by: { weight($0) > weight($1) }) {
            webcams += spans.filter { span in !webcams.contains { $0.fromSec < span.toSec && span.fromSec < $0.toSec } }
        }
        return webcams.sorted { $0.fromSec < $1.fromSec }
    }

    /// Faces of one person: near each other in time, place and size. A large face that stays comes before a small one: the
    /// portrait of a game character in a corner is a face too.
    private func tracks(_ samples: [HeadSensor.Sample]) -> [Track] {
        var tracks: [Track] = []
        for sample in samples where !sample.tracked {
            for face in sample.faces {
                let index = tracks.lastIndex { track in
                    let last = track.faces[track.faces.count - 1]
                    let apart = hypot(last.box.midX - face.box.midX, last.box.midY - face.box.midY)
                    let ratio = last.box.width / max(0.001, face.box.width)
                    return sample.atSec - last.atSec <= 2 && sample.atSec > last.atSec && apart < 1.2 * max(last.box.width, face.box.width)
                        && ratio > 0.6 && ratio < 1.7
                }
                if let index {
                    tracks[index].faces.append((sample.atSec, face.box))
                } else {
                    tracks.append(Track(faces: [(sample.atSec, face.box)]))
                }
            }
        }
        let weight = { (track: Track) in track.faces.reduce(0) { $0 + $1.box.width * $1.box.height } }
        return tracks.filter { $0.faces.count >= Self.minimumFaces }.sorted { weight($0) > weight($1) }
    }

    /// The rectangle around the track's face whose sides are the clearest lines; a side may be the picture's own edge.
    private func box(around track: Track) -> CGRect? {
        let from = track.faces[0].atSec, to = track.faces[track.faces.count - 1].atSec
        let during = planes.filter { $0.atSec >= from && $0.atSec <= to }
        let every = max(1, during.count / 40)
        let used = during.enumerated().filter { $0.offset % every == 0 }.map(\.element)
        guard used.count >= 3 else { return nil }
        let lines = LineMap(used)
        let width = Double(lines.width), height = Double(lines.height)
        // The part the face stays in for four fifths of the time; the box is around all of it.
        let sorted = { (value: (CGRect) -> CGFloat) in track.faces.map { value($0.box) }.sorted() }
        let xs = (sorted { $0.minX }, sorted { $0.maxX }), ys = (sorted { $0.minY }, sorted { $0.maxY })
        let low = { (values: [CGFloat]) in values[values.count / 10] }, high = { (values: [CGFloat]) in values[values.count * 9 / 10] }
        let face = CGRect(x: low(xs.0) * width, y: low(ys.0) * height, width: (high(xs.1) - low(xs.0)) * width,
                          height: (high(ys.1) - low(ys.0)) * height)
        let faceWidth = sorted { $0.width }[track.faces.count / 2] * width
        let rows = max(0, Int(face.minY - face.height * 0.3))..<min(lines.height, Int(face.maxY + face.height * 0.3))
        let columns = max(0, Int(face.minX - face.width * 0.3))..<min(lines.width, Int(face.maxX + face.width * 0.3))
        guard rows.count > 3, columns.count > 3 else { return nil }

        let lefts = strongest(1..<max(2, Int(face.minX)), edge: 0) { lines.vertical($0, rows) }
        let rights = strongest(min(lines.width - 1, Int(face.maxX) + 1)..<lines.width, edge: lines.width) { lines.vertical($0, rows) }
        let tops = strongest(1..<max(2, Int(face.minY)), edge: 0) { lines.horizontal($0, columns) }
        let bottoms = strongest(min(lines.height - 1, Int(face.maxY) + 1)..<lines.height, edge: lines.height) { lines.horizontal($0, columns) }
        var best: (score: Double, sides: (Int, Int, Int, Int))?
        for left in lefts {
            for right in rights {
                for top in tops {
                    for bottom in bottoms {
                        let share = Double((right - left) * (bottom - top)) / (width * height)
                        let part = faceWidth / Double(right - left)
                        guard share > Self.smallest, share < 0.6, part > 0.08, part < 0.85 else { continue }
                        let shape = Double(right - left) / Double(bottom - top)
                        guard shape > 0.45, shape < 3 else { continue }
                        let sides = lines.sides(left: left, top: top, right: right, bottom: bottom)
                        guard let weakest = sides.map(\.clearness).min(), weakest >= Self.weakestSide else { continue }
                        let score = sides.reduce(0) { $0 + $1.clearness - Self.ordinarySide }
                        if score > best?.score ?? 0 { best = (score, (left, top, right, bottom)) }
                    }
                }
            }
        }
        return best.map { best in
            let (left, top, right, bottom) = best.sides
            return CGRect(x: Double(left) / width, y: Double(top) / height, width: Double(right - left) / width, height: Double(bottom - top) / height)
        }
    }

    /// The picture's edge and the strongest lines, none beside a stronger one.
    private func strongest(_ range: Range<Int>, edge: Int, _ strength: (Int) -> Double) -> [Int] {
        var kept: [Int] = []
        for (at, _) in range.map({ ($0, strength($0)) }).sorted(by: { $0.1 > $1.1 }) where !kept.contains(where: { abs($0 - at) < 3 }) {
            kept.append(at)
            if kept.count == Self.linesPerSide { break }
        }
        return kept + [edge]
    }

    /// A box that a person drew by hand, with each side on the clearest line near it: no hand meets the line itself.
    /// nil when no window stands there; over a busy game the strongest line near a side is still no edge.
    private func snapped(_ box: CGRect) -> CGRect? {
        let every = max(1, planes.count / 40)
        let lines = LineMap(planes.enumerated().filter { $0.offset % every == 0 }.map(\.element))
        let columns = Int((Double(box.minX) * Double(lines.width)).rounded())..<Int((Double(box.maxX) * Double(lines.width)).rounded())
        let rows = Int((Double(box.minY) * Double(lines.height)).rounded())..<Int((Double(box.maxY) * Double(lines.height)).rounded())
        let nearest = { (at: Int, length: Int, strength: (Int) -> Double) -> Double in
            let reach = max(2, Int(Self.handReach * Double(length)))
            if at <= reach { return 0 }
            if at >= length - reach { return 1 }
            let best = (at - reach...at + reach).max { strength($0) < strength($1) } ?? at
            return Double(best) / Double(length)
        }
        let left = nearest(columns.lowerBound, lines.width) { lines.vertical($0, rows) }
        let right = nearest(columns.upperBound, lines.width) { lines.vertical($0, rows) }
        let top = nearest(rows.lowerBound, lines.height) { lines.horizontal($0, columns) }
        let bottom = nearest(rows.upperBound, lines.height) { lines.horizontal($0, columns) }
        let pixel = { (value: Double, length: Int) in Int((value * Double(length)).rounded()) }
        let sides = lines.sides(left: pixel(left, lines.width), top: pixel(top, lines.height), right: pixel(right, lines.width),
                                bottom: pixel(bottom, lines.height))
        guard let weakest = sides.map(\.clearness).min(), weakest >= Self.weakestSide else { return nil }
        return CGRect(x: left, y: top, width: right - left, height: bottom - top)
    }

    /// When the box is in the picture: its own edges are there. A gap under a second is a frame where the game matched it.
    private func shown(_ box: CGRect) -> [Webcam] {
        var spans: [(from: Double, to: Double, strengths: [Double])] = []
        for plane in planes {
            let lines = LineMap([plane])
            let width = Double(lines.width), height = Double(lines.height)
            let at = { (value: CGFloat, length: Double) in Int((Double(value) * length).rounded()) }
            let sides = lines.sides(left: at(box.minX, width), top: at(box.minY, height), right: min(lines.width, at(box.maxX, width)),
                                    bottom: min(lines.height, at(box.maxY, height)))
            guard !sides.isEmpty else { return [] }
            let strength = sides.reduce(0) { $0 + $1.mean } / Double(sides.count)
            guard strength >= Self.weakestSide, sides.allSatisfy({ $0.mean >= Self.weakestSide / 2 }) else { continue }
            if let last = spans.last, plane.atSec - last.to <= 1 {
                spans[spans.count - 1].to = plane.atSec + step
                spans[spans.count - 1].strengths.append(strength)
            } else {
                spans.append((plane.atSec, plane.atSec + step, [strength]))
            }
        }
        return spans.filter { $0.to - $0.from >= 1 }.map { span in
            let mean = span.strengths.reduce(0, +) / Double(span.strengths.count)
            return Webcam(box: box, fromSec: span.from, toSec: min(durationSec, span.to), score: min(1, mean / Self.clearSide))
        }
    }
}

/// How much the picture jumps across each vertical and horizontal line, averaged over frames: a window's edge jumps in
/// every frame at the same place, a moving picture's edges do not. A line counts as far as it is sharper than its
/// surroundings and against it where it is softer, so a soft shadow, a busy wall and noise come out near 0.
struct LineMap {
    let width: Int
    let height: Int
    /// Running sums: down each column for vertical lines, along each row for horizontal ones.
    private var down: [Float]
    private var along: [Float]

    /// A jump of this many grey levels is a full edge.
    private static let fullJump: Float = 40
    private static let around = 5

    init(_ planes: [GreyPlane]) {
        let width = planes[0].width, height = planes[0].height
        self.width = width
        self.height = height
        var vertical = [Float](repeating: 0, count: width * height), horizontal = vertical
        for plane in planes {
            plane.pixels.withUnsafeBufferPointer { pixels in
                for y in 0..<height {
                    for x in 0..<width {
                        let here = y * width + x
                        if x >= 2, x < width - 1 {
                            vertical[here] += min(Self.fullJump, abs(Float(pixels[here + 1]) - Float(pixels[here - 2])))
                        }
                        if y >= 2, y < height - 1 {
                            horizontal[here] += min(Self.fullJump, abs(Float(pixels[here + width]) - Float(pixels[here - 2 * width])))
                        }
                    }
                }
            }
        }
        let full = Self.fullJump * Float(planes.count), around = Self.around
        down = [Float](repeating: 0, count: width * (height + 1))
        along = [Float](repeating: 0, count: (width + 1) * height)
        for y in 0..<height {
            for x in 0..<width {
                let here = y * width + x
                let left = vertical[x >= around ? here - around : here + around], right = vertical[x + around < width ? here + around : here - around]
                let above = horizontal[y >= around ? here - around * width : here + around * width]
                let below = horizontal[y + around < height ? here + around * width : here - around * width]
                down[(y + 1) * width + x] = down[here] + (vertical[here] - (left + right) / 2) / full
                along[y * (width + 1) + x + 1] = along[y * (width + 1) + x] + (horizontal[here] - (above + below) / 2) / full
            }
        }
    }

    /// The mean strength, 0...1, of the line left of column `x` over `rows`.
    func vertical(_ x: Int, _ rows: Range<Int>) -> Double {
        guard x > 0, x < width, !rows.isEmpty else { return 0 }
        return Double(down[rows.upperBound * width + x] - down[rows.lowerBound * width + x]) / Double(rows.count)
    }

    /// The mean strength of the line above row `y` over `columns`.
    func horizontal(_ y: Int, _ columns: Range<Int>) -> Double {
        guard y > 0, y < height, !columns.isEmpty else { return 0 }
        let row = y * (width + 1)
        return Double(along[row + columns.upperBound] - along[row + columns.lowerBound]) / Double(columns.count)
    }

    struct Side {
        var mean: Double
        /// The weakest quarter of the side: a window's edge is there all the way, a wall in the game only for a part.
        var weakest: Double
        /// The line's strength past the window's corners: the edge of a window ends there, a wall goes on.
        var beyond: Double

        var clearness: Double { 0.6 * mean + 0.4 * weakest - 0.5 * max(0, beyond) }
    }

    /// Each side that is not the picture's own edge.
    func sides(left: Int, top: Int, right: Int, bottom: Int) -> [Side] {
        guard left < right, top < bottom else { return [] }
        var sides: [Side] = []
        if left > 0 { sides.append(side(top..<bottom, of: height) { vertical(left, $0) }) }
        if right < width { sides.append(side(top..<bottom, of: height) { vertical(right, $0) }) }
        if top > 0 { sides.append(side(left..<right, of: width) { horizontal(top, $0) }) }
        if bottom < height { sides.append(side(left..<right, of: width) { horizontal(bottom, $0) }) }
        return sides
    }

    private func side(_ range: Range<Int>, of length: Int, _ strength: (Range<Int>) -> Double) -> Side {
        let quarter = max(1, range.count / 4), corner = 3
        var weakest = Double.infinity
        for part in 0..<4 {
            let from = min(range.upperBound - 1, range.lowerBound + part * quarter)
            weakest = min(weakest, strength(from..<(part == 3 ? range.upperBound : min(range.upperBound, from + quarter))))
        }
        var beyond = 0.0
        let before = max(0, range.lowerBound - corner - quarter)..<max(0, range.lowerBound - corner)
        let after = min(length, range.upperBound + corner)..<min(length, range.upperBound + corner + quarter)
        for part in [before, after] where part.count >= 4 { beyond = max(beyond, strength(part)) }
        return Side(mean: strength(range), weakest: weakest, beyond: beyond)
    }
}
