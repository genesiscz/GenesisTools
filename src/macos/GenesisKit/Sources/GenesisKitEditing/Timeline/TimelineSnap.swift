import Foundation

/// The pull of an edge toward a time that means something: the playhead, a cut, a word, another block.
public enum TimelineSnap {
    /// The target closest to `us` within `toleranceUs`, or nil when none is that close (the drag goes where the
    /// pointer is).
    public static func nearest(_ us: Int64, to targets: [Int64], toleranceUs: Int64) -> Int64? {
        let nearest = targets.min { abs($0 - us) < abs($1 - us) }
        guard let nearest, abs(nearest - us) <= toleranceUs else { return nil }
        return nearest
    }

    /// How far a moved block shifts so that the edge that found a target lands on it; the start wins.
    /// `target` gives the time that an edge holds on to, or nil; a start that stands on one already stays there.
    public static func shift(start: Int64, end: Int64, target: (Int64) -> Int64?) -> Int64 {
        if let held = target(start) { return held - start }
        return target(end).map { $0 - end } ?? 0
    }
}
