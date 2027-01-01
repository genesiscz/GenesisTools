import CoreGraphics
import Foundation

/// The part of a recording that a timeline of a fixed width shows. Every change keeps the view inside the recording,
/// so a hand can pan and pinch a recording of many hours without a scroll view as wide as the recording.
public struct TimelineWindow: Equatable, Sendable {
    public let durationUs: Int64
    /// The closest zoom: this many microseconds over the whole width.
    public let closestUs: Int64
    public var width: CGFloat
    public private(set) var startUs: Int64 = 0
    public private(set) var spanUs: Int64

    public init(durationUs: Int64, width: CGFloat = 1, closestUs: Int64 = 20_000_000) {
        self.durationUs = max(1_000_000, durationUs)
        self.closestUs = max(1, closestUs)
        self.width = max(1, width)
        spanUs = max(1_000_000, durationUs)
    }

    public var endUs: Int64 { startUs + spanUs }
    public var isFitted: Bool { spanUs >= durationUs - 1000 }
    public var scale: TimelineScale {
        let points = Double(width) / (Double(spanUs) / 1_000_000)
        return TimelineScale(pointsPerSecond: points, inset: -CGFloat(Double(startUs) / 1_000_000 * points))
    }

    public func us(_ x: CGFloat) -> Int64 { min(durationUs, max(0, scale.us(x))) }

    /// 0 shows the whole recording, 1 the closest zoom. Each equal step of a slider multiplies the zoom equally.
    public var level: Double {
        let reach = log(Double(durationUs) / Double(closestUs))
        return reach <= 0 ? 0 : min(1, max(0, log(Double(durationUs) / Double(spanUs)) / reach))
    }

    public mutating func setLevel(_ level: Double, around us: Int64) {
        let reach = log(max(1, Double(durationUs) / Double(closestUs)))
        setSpan(Double(durationUs) / exp(reach * min(1, max(0, level))), around: us)
    }

    /// The time under the pointer stays under the pointer.
    public mutating func zoom(by factor: Double, around us: Int64) {
        guard factor > 0 else { return }
        setSpan(Double(spanUs) / factor, around: us)
    }

    public mutating func pan(by points: CGFloat) {
        move(to: startUs + Int64(Double(points / width) * Double(spanUs)))
    }

    public mutating func fit() {
        spanUs = durationUs
        startUs = 0
    }

    public mutating func show(_ range: Range<Int64>, margin: Double = 1) {
        let length = max(Double(closestUs), Double(range.upperBound - range.lowerBound) * (1 + 2 * margin))
        spanUs = min(durationUs, Int64(length))
        move(to: range.lowerBound + (range.upperBound - range.lowerBound) / 2 - spanUs / 2)
    }

    /// Brings a time that left the view back into it, a quarter in from the left.
    public mutating func reveal(_ us: Int64) {
        guard us < startUs || us > endUs else { return }
        move(to: us - spanUs / 4)
    }

    private mutating func setSpan(_ next: Double, around us: Int64) {
        let share = min(1, max(0, Double(us - startUs) / Double(spanUs)))
        spanUs = min(durationUs, max(min(closestUs, durationUs), Int64(next)))
        move(to: us - Int64(share * Double(spanUs)))
    }

    private mutating func move(to next: Int64) {
        startUs = min(durationUs - spanUs, max(0, next))
    }
}
