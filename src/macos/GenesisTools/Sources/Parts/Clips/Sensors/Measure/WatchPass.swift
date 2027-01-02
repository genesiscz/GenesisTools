import AVFoundation
import Foundation

/// What `--sensors watch` was asked for.
struct WatchRequest {
    var measures = ["face"]
    var windows: [CGRect] = []
    var zones: [Zone] = []
    var facesPerSec = 5.0
}

/// One pass over the picture of a part of a recording: every asked measure of every frame, one JSON line per frame.
struct WatchPass {
    /// The places where this streamer sits (a corner of the game, the whole picture); none reads every face.
    let windows: [CGRect]
    /// Frames a second for movement; `facesPerSec` of them are read for faces, hands and words.
    let fps: Double
    var facesPerSec = 5.0
    let lines: ScanLines
    let pace: Pace
    /// He is still there when his face hides for this long.
    private static let staysSec = 12.0
    /// Somebody who sits in a known place is looked for in the whole picture again after this long.
    private static let lookAroundSec = 2.0

    /// Answers how many frames it read.
    func run(asset: AVURLAsset, measures: [any PictureMeasure]) async throws -> Int {
        var measures = measures
        let sampler = try await FrameSampler(asset: asset, fps: fps)
        let cutter = WindowCutter()
        var last: (atSec: Double, window: CGRect)?
        var nextFace = 0.0, nextLook = 0.0
        // The text reader of macOS can fail for a while in every app. Only the measure that failed twice is given up.
        var failures: [String: Int] = [:]
        while let frame = try pace.work("decode", { try sampler.next() }) {
            try autoreleasepool {
                let near = last.flatMap { frame.atSec - $0.atSec <= Self.staysSec ? $0.window : nil }
                var depth = PictureFrame.Depth.movement
                if frame.atSec >= nextFace - 0.001 {
                    let looks = near == nil || frame.atSec >= nextLook
                    depth = looks ? .everybody : .window
                    nextFace = max(nextFace + 1 / facesPerSec, frame.atSec)
                    if looks { nextLook = frame.atSec + Self.lookAroundSec }
                }
                let picture = try pace.work("face") { try PictureFrame(frame, windows: windows, last: near, depth: depth, cutter: cutter) }
                if let window = picture.window, !picture.faces.isEmpty {
                    last = (frame.atSec, window)
                } else if depth == .window {
                    nextLook = frame.atSec
                }
                var line: [String: Any] = ["type": "frame", "atSec": short(frame.atSec)]
                for index in measures.indices where depth != .movement || type(of: measures[index]).readsEveryFrame {
                    let id = type(of: measures[index]).id
                    guard failures[id, default: 0] < 2 else { continue }
                    do {
                        let found = try pace.work(id) { try measures[index].read(picture) }
                        line.merge(found) { _, new in new }
                    } catch {
                        failures[id, default: 0] += 1
                        if failures[id] == 2 { lines.write(["type": "failed", "sensor": id, "error": error.localizedDescription]) }
                    }
                }
                lines.write(line)
            }
        }
        return sampler.count
    }
}
