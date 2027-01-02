import CoreGraphics
import Foundation

/// Time and x position on a timeline, both ways: time zero stands at `inset`, and a second is `pointsPerSecond` wide.
/// A lane that scrolls keeps its inset; a lane that shows a window of a long recording has a negative one
/// (`TimelineWindow.scale`), so every block draws in both.
public struct TimelineScale: Equatable, Sendable {
    public var pointsPerSecond: Double
    public var inset: CGFloat

    public init(pointsPerSecond: Double = 100, inset: CGFloat = 28) {
        self.pointsPerSecond = pointsPerSecond
        self.inset = inset
    }

    public func x(_ us: Int64) -> CGFloat { inset + CGFloat(Double(us) / 1_000_000 * pointsPerSecond) }
    public func us(_ x: CGFloat) -> Int64 { Int64(max(0, Double(x - inset) / pointsPerSecond * 1_000_000)) }
    public func width(_ us: Int64) -> CGFloat { CGFloat(Double(us) / 1_000_000 * pointsPerSecond) }
    /// The time a drag of `points` stands for, either way.
    public func shift(_ points: CGFloat) -> Int64 { Int64(Double(points) / pointsPerSecond * 1_000_000) }

    /// See `WaveformBars.shown`.
    public static func bars(x: CGFloat, width: CGFloat, count: Int, in window: ClosedRange<CGFloat>?) -> Range<Int> {
        WaveformBars.shown(x: x, width: width, count: count, in: window)
    }

    public struct Tick: Equatable, Sendable {
        public let us: Int64
        /// False on the short ticks between two labels.
        public let isLabelled: Bool
    }

    private static let steps: [Double] = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600]

    /// The seconds from one label to the next, so that labels stand at least `apart` points from each other.
    public func labelStep(apart: CGFloat = 70) -> Double {
        Self.steps.first { $0 * pointsPerSecond >= apart } ?? Self.steps[Self.steps.count - 1]
    }

    /// The ticks of the first `durationUs`, only those inside `window` (nil: all of them); `parts` short ones to a label.
    public func ticks(durationUs: Int64, window: ClosedRange<CGFloat>? = nil, apart: CGFloat = 70, parts: Int = 1) -> [Tick] {
        let small = labelStep(apart: apart) / Double(max(1, parts))
        // A label reaches past its tick, so one more on each side keeps a label at the window's edge.
        let first = window.map { max(0, Int(Double($0.lowerBound - inset) / pointsPerSecond / small) - max(1, parts)) } ?? 0
        let end = Double(durationUs) / 1_000_000 + 0.001
        let last = window.map { min(end, Double($0.upperBound - inset) / pointsPerSecond + small * Double(max(1, parts))) } ?? end
        guard Double(first) * small <= last else { return [] }
        return (first...Int(last / small)).map { Tick(us: Int64(Double($0) * small * 1_000_000), isLabelled: $0 % max(1, parts) == 0) }
    }
}
