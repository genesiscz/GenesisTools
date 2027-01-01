import Foundation
import GenesisKit
import GenesisKitEditing

/// The time over the length of the clip: both count what plays. The ruler of the timeline counts the seconds of the movie.
@MainActor
final class PlayedClock: TimelineClock {
    private unowned let model: ClipsWindowModel
    init(_ model: ClipsWindowModel) { self.model = model }

    /// A replay plays some seconds twice, and the live edit knows it.
    var outUs: Int64 { model.player.desk?.clock.outUs ?? Int64(sec: model.played(model.player.second)) }
    var durationUs: Int64 { model.player.desk?.durationUs ?? Int64(sec: model.playedSeconds ?? model.timeline.scale.duration) }
}

extension ClipsWindowModel {
    /// How much of the clip has played at a second of the movie.
    func played(_ second: Double) -> Double {
        pieces.isEmpty ? second : pieces.reduce(0) { $0 + max(0, min(second, $1.toSec) - $1.fromSec) }
    }

    /// From the first second that plays to the last one.
    var playedRange: ClosedRange<Double>? {
        guard let first = pieces.first, let last = pieces.last, first.fromSec < last.toSec else { return nil }
        return first.fromSec...last.toSec
    }
}
