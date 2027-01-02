import AVFoundation
import Foundation

/// How much each window of the sound is like laughter and like music, from the classifier that the scan uses too.
struct SoundsPass {
    let range: CMTimeRange
    let lines: ScanLines
    let pace: Pace

    func run(asset: AVAsset) async throws {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw ScanError("the movie has no sound") }
        let windows = try SoundSensor.classify(asset: asset, track: track, range: range, pace: pace)
        guard let first = windows.first else { return }
        func scores(_ label: String) -> [Any] { windows.map { short($0.scores[label] ?? 0) } }
        lines.write([
            "type": "sounds", "fromSec": micro((first.fromSec + first.toSec) / 2), "stepSec": SoundSensor.windowSec * (1 - SoundSensor.overlap),
            "windowSec": SoundSensor.windowSec, "laugh": scores("laugh"), "music": scores("music"),
        ])
    }
}
