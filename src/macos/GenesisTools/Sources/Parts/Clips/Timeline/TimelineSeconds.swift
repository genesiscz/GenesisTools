import CoreGraphics
import Foundation

/// This window counts in seconds, the blocks of the recording editor in microseconds.
extension Int64 {
    init(sec: Double) { self = Int64((sec * 1_000_000).rounded()) }
    var sec: Double { Double(self) / 1_000_000 }
}

/// The part of a clip that the timeline shows. What was taken out of the middle has no room on it: the next piece follows
/// at once, as it plays. Every second keeps its number.
struct ClipWindow: Equatable {
    /// The closest zoom: this many seconds over the whole width, so that each word has room.
    static let closest = 3.0

    let duration: Double
    /// What was taken out, from the first to the last.
    let gaps: [ClosedRange<Double>]
    /// It counts only the seconds that are left.
    private var window: TimelineWindow

    init(duration: Double, width: CGFloat = 1, closest: Double = ClipWindow.closest, gaps: [ClosedRange<Double>] = []) {
        self.duration = duration
        self.gaps = gaps
        window = TimelineWindow(durationUs: Int64(sec: gaps.reduce(duration) { $0 - $1.length }), width: width, closestUs: Int64(sec: closest))
    }

    var width: CGFloat {
        get { window.width }
        set { window.width = newValue }
    }
    var level: Double { window.level }
    var isFitted: Bool { window.isFitted }
    var start: Double { whole(window.startUs.sec) }
    var end: Double { whole(window.endUs.sec) }
    var span: Double { window.spanUs.sec }

    /// Where a second stands among those that are left, and the other way round.
    private func left(_ second: Double) -> Double { gaps.reduce(second) { $0 - min(max(0, second - $1.lowerBound), $1.length) } }
    private func whole(_ left: Double) -> Double { gaps.reduce(left) { $0 > $1.lowerBound + 0.0005 ? $0 + $1.length : $0 } }

    func isOut(_ second: Double) -> Bool { gaps.contains { $0.lowerBound < second && second < $0.upperBound } }
    func isOut(_ from: Double, _ to: Double) -> Bool { gaps.contains { $0.lowerBound - 0.01 <= from && to <= $0.upperBound + 0.01 } }

    func x(_ second: Double) -> CGFloat { window.scale.x(Int64(sec: left(second))) }
    func second(_ x: CGFloat) -> Double { whole(window.us(x).sec) }
    /// The second at a place that can also lie outside of the clip.
    func loose(_ x: CGFloat) -> Double { whole(window.startUs.sec + Double(x / width) * span) }
    /// How long a distance on screen is.
    func seconds(_ points: CGFloat) -> Double { window.scale.shift(points).sec }

    mutating func setLevel(_ level: Double, around second: Double) { window.setLevel(level, around: Int64(sec: left(second))) }
    mutating func zoom(by factor: Double, around second: Double) { window.zoom(by: factor, around: Int64(sec: left(second))) }
    mutating func reveal(_ second: Double) { window.reveal(Int64(sec: left(second))) }
    mutating func pan(by points: CGFloat) { window.pan(by: points) }
    mutating func fit() { window.fit() }

    /// A stretch over the whole width, with a little room on both sides.
    mutating func show(_ range: ClosedRange<Double>) { window.show(Int64(sec: left(range.lowerBound))..<Int64(sec: left(range.upperBound)), margin: Self.room) }
    func shows(_ range: ClosedRange<Double>) -> Bool {
        var other = self
        other.show(range)
        return abs(other.span - span) < 0.05 && abs(other.start - start) < 0.05
    }
    /// Both ends of a stretch are on screen.
    func holds(_ range: ClosedRange<Double>) -> Bool { start - 0.02 <= range.lowerBound && range.upperBound <= end + 0.02 }
    private static let room = 0.045

    /// The same clip after a cut: what is on screen stays there.
    func with(gaps next: [ClosedRange<Double>]) -> ClipWindow {
        guard next != gaps else { return self }
        var after = ClipWindow(duration: duration, width: width, closest: window.closestUs.sec, gaps: next)
        guard !isFitted else { return after }
        let from = Int64(sec: after.left(start))
        after.window.show(from..<(from + window.spanUs), margin: 0)
        return after
    }

    struct Tick: Equatable { let second: Double; let label: String }

    /// The labels on screen, at least 84 points apart. After a cut the next one waits until it has room.
    func ticks() -> [Tick] {
        let step = window.scale.labelStep(apart: 84), last = Int((end / step + 0.001).rounded(.down))
        var ticks: [Tick] = [], free = -CGFloat.infinity
        for index in stride(from: Int((start / step - 0.001).rounded(.up)), through: last, by: 1) {
            let second = Double(index) * step, place = x(second)
            guard place >= free, !isOut(second) else { continue }
            ticks.append(Tick(second: second, label: step < 1 ? ClipsTime.fine(second) : ClipsTime.clock(second)))
            free = place + 60
        }
        return ticks
    }
}

extension ClosedRange<Double> {
    var length: Double { upperBound - lowerBound }
}

extension TimelineSnap {
    /// The edge closest to a second within `reach` seconds, or nil: then the hand decides.
    static func nearest(_ second: Double, to edges: [Double], within reach: Double) -> Double? {
        nearest(Int64(sec: second), to: edges.map { Int64(sec: $0) }, toleranceUs: Int64(sec: reach))?.sec
    }
}
