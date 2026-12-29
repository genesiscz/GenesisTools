import SwiftUI

/// While a segment is dragged: where it starts in the movie and how long it lasts, over the segment, so a move to a
/// time is exact without the inspector.
struct DragTimeTag: View {
    let project: EditProject
    let startUs: Int64
    let endUs: Int64

    /// The tag's text, from the spans the segment draws: it starts where the segment starts on the ruler (the first
    /// kept moment when the item's start was cut) and lasts as long as the segment plays.
    static func label(project: EditProject, startUs: Int64, endUs: Int64) -> String {
        let start = TimelineMap.outputSpans(fromUs: startUs, toUs: endUs, in: project).first?.fromUs
            ?? TimelineMap.outputTime(ofSource: startUs, in: project) ?? startUs
        return "\(formatClock(start, tenths: true)) · \(editLength(project, fromUs: startUs, toUs: endUs))"
    }

    var body: some View {
        let _ = RenderProbe.hit("recorder.dragTimeTag")
        TimelineTag(Self.label(project: project, startUs: startUs, endUs: endUs))
    }
}

/// "01:05", or "01:05.4" when tenths matter.
func formatClock(_ us: Int64, tenths: Bool = false) -> String {
    TimelineTime.clock(us, tenths: tenths)
}

/// A time as the look of the window writes it: "0:03" in the new one.
func shownClock(_ us: Int64, tenths: Bool = false) -> String { RecorderSkin.current.short(formatClock(us, tenths: tenths)) }

func shownRange(_ fromUs: Int64, _ toUs: Int64) -> String { "\(shownClock(fromUs, tenths: true)) to \(shownClock(toUs, tenths: true))" }

/// A time range in words, "00:03.0 to 00:08.0", as the change banner says it (no dash between the two times).
func formatClockRange(_ fromUs: Int64, _ toUs: Int64) -> String {
    "\(formatClock(fromUs, tenths: true)) to \(formatClock(toUs, tenths: true))"
}

/// A source range as the edit plays it, the time the ruler shows ("00:00.5 to 00:03.0", or "Cut from the edit" when
/// none of it plays), and the range in the recording when the edit moved it (nil when the two read the same).
func editRange(_ project: EditProject, fromUs: Int64, toUs: Int64) -> (edit: String, recording: String?) {
    let source = formatClockRange(fromUs, toUs)
    let spans = TimelineMap.outputSpans(fromUs: fromUs, toUs: toUs, in: project)
    guard let first = spans.first, let last = spans.last else { return ("Cut from the edit", "\(source) in the recording") }
    let edit = formatClockRange(first.fromUs, last.toUs)
    return (edit, edit == source ? nil : "\(source) in the recording")
}

/// How long a part of the recording plays, where that is not its own length: "plays 1.5 s".
func editLengthAside(_ project: EditProject, fromUs: Int64, toUs: Int64) -> String? {
    let played = TimelineMap.playedUs(fromUs: fromUs, toUs: toUs, in: project)
    return abs(played - (toUs - fromUs)) < 50_000 ? nil : "plays \(NumberWords.plain(Double(played) / 1_000_000, 1)) s"
}

/// How long a source range plays in the edit ("1.5 s"), and its length in the recording beside it when a clip speed or
/// a cut makes the two differ by 0.05 s or more, as check() says it ("1.5 s, 3.0 s of the recording").
func editLength(_ project: EditProject, fromUs: Int64, toUs: Int64) -> String {
    let played = TimelineMap.playedUs(fromUs: fromUs, toUs: toUs, in: project)
    // Tenths rounded half up, as check() rounds them (printf made 0.25 s "0.2 s" where check() says 0.3 s).
    let tenths = { (us: Int64) in String(format: "%.1f s", (Double(us) / 100_000).rounded() / 10) }
    let edit = tenths(played), recording = tenths(toUs - fromUs)
    return abs(played - (toUs - fromUs)) < 50_000 || edit == recording ? edit : "\(edit), \(recording) of the recording"
}
