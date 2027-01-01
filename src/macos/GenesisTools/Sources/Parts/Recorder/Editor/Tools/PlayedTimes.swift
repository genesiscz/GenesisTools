import Foundation

/// The two numbers on the card of an element, "From" and "Lasts". They count in the edited movie, as the line above them
/// and the timeline do: after a trim at the start the card said "0:02.0 to 0:04.0" and "From 5 s". An element that is cut
/// out altogether plays nowhere, so it keeps the seconds of the recording.
struct PlayedTimes {
    private let project: EditProject
    private let shown: TimelineMap.Shown?
    let startUs: Int64, endUs: Int64

    init(_ project: EditProject, startUs: Int64, endUs: Int64) {
        (self.project, self.startUs, self.endUs) = (project, startUs, endUs)
        shown = TimelineMap.shown(fromUs: startUs, toUs: endUs, in: project)
    }

    private var wholeUs: Int64 { shown == nil ? project.source.durationUs : project.outputDurationUs }
    var fromUs: Int64 { shown?.startOut ?? startUs }
    var lastsUs: Int64 { shown.map { $0.endOut - $0.startOut } ?? endUs - startUs }
    var from: Double { Double(fromUs) / 1_000_000 }
    var lasts: Double { Double(lastsUs) / 1_000_000 }
    var whole: Double { Double(wholeUs) / 1_000_000 }

    /// The element where it comes at this second and is as long as before.
    func moved(toUs: Int64) -> (startUs: Int64, endUs: Int64) {
        let start = shown == nil ? toUs : TimelineMap.sourceTime(atOutput: toUs, in: project)
        return (start, min(project.source.durationUs, start + endUs - startUs))
    }

    /// Where it ends when it lasts this long.
    func end(afterUs: Int64) -> Int64 {
        guard let shown else { return min(project.source.durationUs, startUs + afterUs) }
        // The end of the movie belongs to its last clip, and one microsecond before it is still inside.
        let last = min(shown.startOut + afterUs, project.outputDurationUs)
        return min(project.source.durationUs, TimelineMap.sourceTime(atOutput: last - 1, in: project) + 1)
    }

    static func us(_ seconds: Double) -> Int64 { Int64((seconds * 1_000_000).rounded()) }
}
