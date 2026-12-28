import Foundation

/// One number read again and again over a recording. The signals of src/clips/lib/signals read these tracks and decide what
/// they mean, so a threshold can change without a second pass over the recording.
struct MeasureTrack {
    let name: String
    /// The time of each value: evenly spaced from `fromSec`, or `at` when frames were left out.
    var fromSec = 0.0
    var stepSec = 0.0
    var at: [Double] = []
    /// Nil where nothing could be read (no face, no voice), which is not the same as zero.
    var values: [Double?] = []

    var line: [String: Any] {
        var line: [String: Any] = ["type": "track", "name": name, "values": values.map { value -> Any in
            guard let value, value.isFinite else { return NSNull() }
            return short(value)
        }]
        if at.isEmpty {
            line["fromSec"] = short(fromSec)
            line["stepSec"] = stepSec
        } else {
            line["at"] = at.map(seconds)
        }
        return line
    }
}
