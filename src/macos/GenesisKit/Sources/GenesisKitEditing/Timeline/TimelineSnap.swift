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
    public static func shift(start: Int64, end: Int64, snapped: (Int64) -> Int64) -> Int64 {
        let movedStart = snapped(start)
        if movedStart != start { return movedStart - start }
        return snapped(end) - end
    }
}
