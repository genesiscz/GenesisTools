import Foundation

/// The playhead's time. A window keeps it apart from its model, so that only the views that show the time render again
/// while a movie plays. Observable, so a block that reads it follows it.
@MainActor
public protocol TimelineClock: AnyObject {
    var outUs: Int64 { get }
}

/// How the blocks write a time.
public enum TimelineTime {
    /// "01:05", or "01:05.4" when tenths matter.
    public static func clock(_ us: Int64, tenths: Bool = false) -> String {
        let total = max(0, Double(us) / 1_000_000)
        let minutes = Int(total) / 60
        let seconds = Int(total) % 60
        if tenths {
            return String(format: "%02d:%02d.%d", minutes, seconds, Int((total * 10).rounded(.down)) % 10)
        }
        return String(format: "%02d:%02d", minutes, seconds)
    }

    /// "00:12.5 of 00:44.8", as VoiceOver reads a playhead.
    public static func spoken(_ atUs: Int64, of durationUs: Int64) -> String {
        "\(clock(atUs, tenths: true)) of \(clock(durationUs, tenths: true))"
    }
}
