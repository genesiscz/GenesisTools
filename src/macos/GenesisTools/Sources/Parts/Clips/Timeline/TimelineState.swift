import Foundation
import Observation

/// What the reader does with the timeline: the part on screen, the chosen stretch or piece. The view that draws it and the
/// slider beside it share one.
@MainActor
@Observable
final class TimelineState {
    /// A piece of the clip, or the cut between two pieces.
    enum Taken: Equatable { case piece(String), join(String) }

    var scale = ClipWindow(duration: 1)
    var range: ClosedRange<Double>? { didSet { if range != nil { taken = nil } } }
    var taken: Taken?
    /// What the pointer is on, in words, for the line above the timeline.
    var hover: String?

    /// What plays, from its first second to its last. A clip keeps some of the recording on both sides of it.
    var played: ClosedRange<Double>?

    /// A new clip, with nothing chosen: what plays, or its whole length.
    func show(duration: Double, gaps: [ClosedRange<Double>] = [], played: ClosedRange<Double>? = nil) {
        scale = ClipWindow(duration: duration, width: scale.width, gaps: gaps)
        self.played = played
        if let played { scale.show(played) }
        range = nil
        taken = nil
        hover = nil
    }

    /// The clip was changed. When all that plays was on screen, all of it still is: an undo of a cut brings the end back into
    /// view. Everything else stays where it is.
    func follow(gaps: [ClosedRange<Double>], played next: ClosedRange<Double>?) {
        let wasWhole = played.map(scale.holds) ?? false
        if scale.gaps != gaps { scale = scale.with(gaps: gaps) }
        played = next
        if wasWhole, let next, !scale.holds(next) { scale.show(next) }
    }

    /// It shows exactly what plays, or all of it.
    var isFitted: Bool { played.map(scale.shows) ?? scale.isFitted }

    /// Fit goes to what plays, and from there to the whole movie.
    func fit() { if let played, !scale.shows(played) { scale.show(played) } else { scale.fit() } }

    func zoom(by factor: Double, around second: Double) {
        scale.zoom(by: factor, around: second)
    }

    /// The keys I and O: the range starts or ends at `second`; the other end stays, or stands 30 s away.
    func setStart(_ second: Double) {
        let end = range.map(\.upperBound).flatMap { $0 > second ? $0 : nil } ?? min(scale.duration, second + 30)
        range = second < end ? second...end : nil
    }

    func setEnd(_ second: Double) {
        let start = range.map(\.lowerBound).flatMap { $0 < second ? $0 : nil } ?? max(0, second - 30)
        range = start < second ? start...second : nil
    }
}
