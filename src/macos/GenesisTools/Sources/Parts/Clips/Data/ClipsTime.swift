import Foundation

/// Times of a recording as a person reads them.
enum ClipsTime {
    /// "1:02:11", "4:05".
    static func clock(_ seconds: Double) -> String {
        // The player says 0.99999 for the picture of second 1.
        let whole = max(0, Int((seconds + 0.002).rounded(.down)))
        let (hours, minutes, rest) = (whole / 3600, whole / 60 % 60, whole % 60)
        return hours > 0 ? String(format: "%d:%02d:%02d", hours, minutes, rest) : String(format: "%d:%02d", minutes, rest)
    }

    /// "0:17.4", for a place that a hand sets.
    static func fine(_ seconds: Double) -> String {
        let tenths = max(0, Int((seconds * 10).rounded()))
        return "\(clock(Double(tenths / 10))).\(tenths % 10)"
    }

    /// "9 h 5 min", "41 s".
    static func length(_ seconds: Double) -> String {
        let whole = max(0, Int(seconds.rounded()))
        if whole >= 3600 { return whole / 60 % 60 == 0 ? "\(whole / 3600) h" : "\(whole / 3600) h \(whole / 60 % 60) min" }
        if whole >= 60 { return whole % 60 == 0 ? "\(whole / 60) min" : "\(whole / 60) min \(whole % 60) s" }
        return "\(whole) s"
    }
}
