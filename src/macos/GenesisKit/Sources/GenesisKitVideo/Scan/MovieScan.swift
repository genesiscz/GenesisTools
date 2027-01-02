import AVFoundation
import Foundation
import GenesisKit

/// One pass over the picture and one over the sound. The webcam box needs all sampled frames, so the pass keeps a small
/// grey copy of each and the facts about faces are printed after it.
public struct MovieScan {
    let request: ScanRequest
    let lines: ScanLines

    public init(request: ScanRequest, lines: ScanLines) { (self.request, self.lines) = (request, lines) }

    public func run() async throws {
        let started = ContinuousClock.now
        guard FileManager.default.fileExists(atPath: request.movie.path) else {
            throw ScanError("there is no movie at \(request.movie.path)")
        }
        let asset = AVURLAsset(url: request.movie)
        // The music under an edit is a sound file: it has beats and no picture.
        let hasPicture = try await !asset.loadTracks(withMediaType: .video).isEmpty
        // A laugh behind a part that the file lost is found at its own second.
        let heard = try await SoundHoles.filled(asset)
        if !request.sensors.isDisjoint(with: [.listen, .watch, .print]) { return try await measure(asset, heard: heard, since: started) }
        let sampler = hasPicture ? try await FrameSampler(asset: asset, fps: request.fps) : nil
        let durationSec = if let sampler { sampler.durationSec } else { try await asset.load(.duration).seconds }
        lines.write(["type": "movie", "durationSec": seconds(durationSec), "width": Int(sampler?.display.width ?? 0),
                     "height": Int(sampler?.display.height ?? 0)])
        let pace = Pace(maxLoad: request.maxLoad)
        var done: [String: Any] = ["type": "done"]
        if let sampler, !request.sensors.isDisjoint(with: [.webcam, .head, .text, .motion]) {
            done.merge(try picture(sampler, pace: pace)) { _, new in new }
        }
        if !request.sensors.isDisjoint(with: [.sound, .beat]) {
            try await SoundSensor(request: request, lines: lines, pace: pace, isMusic: !hasPicture).run(asset: heard)
        }
        if request.sensors.contains(.voice), let target = request.voice {
            try await VoiceSensor(target: target, lines: lines, pace: pace).run(asset: heard)
        }
        if request.sensors.contains(.track), let seed = request.seed {
            let keys = try await ObjectSensor(seed: seed).run(asset: asset, pace: pace)
            if let first = keys.first, let last = keys.last, keys.count > 1 {
                lines.fact("tracked", ["fromSec": seconds(first.atSec), "toSec": seconds(last.atSec), "x": seed.x, "y": seed.y,
                                       "score": seconds(keys.map(\.confidence).reduce(0, +) / Double(keys.count)),
                                       "keys": keys.map { ["atSec": seconds($0.atSec), "box": $0.box.boxFields] }])
            }
        }
        if request.sensors.contains(.cutout), let folder = request.cutout {
            try await CutoutSensor(folder: folder, window: request.knownBox, at: request.cutoutAt, lines: lines, pace: pace)
                .run(asset: asset)
        }
        if request.sensors.contains(.matte), let target = request.matte {
            done["matte"] = try await MatteSensor(movie: request.movie, target: target, spans: request.matteSpans, lines: lines, pace: pace)
                .run(asset: asset)
        }
        done["seconds"] = seconds((ContinuousClock.now - started) / .seconds(1))
        done["work"] = pace.spent.mapValues { seconds($0) }
        lines.write(done)
    }

    /// A part of a whole recording: numbers over time, and no facts. What they mean is decided over the whole of it.
    private func measure(_ asset: AVURLAsset, heard: AVAsset, since started: ContinuousClock.Instant) async throws {
        let pace = Pace(maxLoad: request.maxLoad)
        var done: [String: Any] = ["type": "done"]
        let size = try await asset.loadTracks(withMediaType: .video).first?.load(.naturalSize) ?? .zero
        lines.write(["type": "movie", "durationSec": seconds(try await asset.load(.duration).seconds), "width": Int(size.width),
                     "height": Int(size.height)])
        if request.sensors.contains(.listen) { try await ListenPass(prints: request.prints, lines: lines, pace: pace).run(asset: heard) }
        if request.sensors.contains(.print), let wanted = request.printOf {
            let sound = try await ListenPass.print(of: heard, id: wanted.id, fromSec: wanted.fromSec, toSec: wanted.toSec)
            lines.write(["type": "print", "id": sound.id, "print": sound.text])
        }
        if request.sensors.contains(.watch) {
            let watch = request.watch
            guard let measures = PictureMeasures.named(watch.measures, PictureSetup(zones: watch.zones)) else {
                throw ScanError("--measures takes \(PictureMeasures.all.map { $0.id }.joined(separator: ", "))")
            }
            done["frames"] = try await WatchPass(windows: watch.windows, fps: request.fps, facesPerSec: watch.facesPerSec, lines: lines, pace: pace)
                .run(asset: asset, measures: measures)
        }
        done["seconds"] = seconds((ContinuousClock.now - started) / .seconds(1))
        done["work"] = pace.spent.mapValues { seconds($0) }
        lines.write(done)
    }

    private func picture(_ sampler: FrameSampler, pace: Pace) throws -> [String: Any] {
        let wantsFaces = request.sensors.contains(.webcam) || request.sensors.contains(.head)
        let heads = HeadSensor()
        var text = ScreenTextSensor(languages: request.languages)
        var samples: [HeadSensor.Sample] = []
        var planes: [GreyPlane] = []
        var motion = MotionSensor()
        // A long movie keeps fewer grey copies: 900 of them are about 120 MB.
        let planeStep = max(1 / request.fps, sampler.durationSec / 900)
        var nextPlane = 0.0, nextText = 0.0, tenth = 0
        // macOS's text reader can fail for a while in every app. The other sensors have their facts by then, so only the
        // text is given up, after the second failure.
        var textFailures = 0
        while let frame = try pace.work("decode", { try sampler.next() }) {
            try autoreleasepool {
                if wantsFaces {
                    samples.append(try pace.work("faces") { try heads.sample(frame) })
                }
                let kept = request.sensors.contains(.webcam) && frame.atSec >= nextPlane
                if kept || request.sensors.contains(.motion) {
                    let plane = try GreyPlane(frame)
                    if request.sensors.contains(.motion), let found = pace.work("motion", { motion.add(plane) }) {
                        lines.fact("motion", ["atSec": seconds(found.atSec), "columns": MotionSensor.columns, "cells": found.text])
                    }
                    if kept {
                        planes.append(plane)
                        nextPlane += planeStep
                    }
                }
                if request.sensors.contains(.text), textFailures < 2, frame.atSec >= nextText {
                    do {
                        try pace.work("text") { try text.read(frame) }
                    } catch {
                        textFailures += 1
                        if textFailures == 2 {
                            lines.write(["type": "failed", "sensor": "text", "error": error.localizedDescription])
                        }
                    }
                    nextText += request.textEverySec
                }
            }
            let now = Int(frame.atSec / max(0.1, sampler.durationSec) * 10)
            if now > tenth {
                tenth = now
                lines.write(["type": "progress", "percent": min(100, now * 10)])
            }
        }
        for line in text.lines where textFailures < 2 {
            lines.fact("screen-text", ["atSec": seconds(line.atSec), "toSec": seconds(line.toSec), "readings": line.readings,
                                       "box": line.box.boxFields, "text": line.text])
        }
        guard wantsFaces else { return ["frames": sampler.count] }

        let webcams = request.sensors.contains(.webcam)
            ? pace.work("webcam") { WebcamFinder(planes: planes, step: planeStep, durationSec: sampler.durationSec).find(samples, known: request.knownBox) }
            : request.knownBox.map { [WebcamFinder.Webcam(box: $0, fromSec: 0, toSec: sampler.durationSec, score: 1)] } ?? []
        if request.sensors.contains(.webcam) {
            for webcam in webcams {
                lines.fact("webcam-box", ["fromSec": seconds(webcam.fromSec), "toSec": seconds(webcam.toSec), "box": webcam.box.boxFields,
                                          "score": seconds(webcam.score)])
            }
        }
        var withHead = 0
        for sample in samples {
            // While a webcam box shows, a face outside it belongs to the game.
            let webcam = webcams.first { sample.atSec >= $0.fromSec && sample.atSec < $0.toSec }
            let shown = sample.faces.filter { face in
                webcam.map { $0.box.contains(CGPoint(x: face.box.midX, y: face.box.midY)) } ?? true
            }
            withHead += shown.isEmpty ? 0 : 1
            guard request.sensors.contains(.head) else { continue }
            // Somebody in a video call, or a face of the game: nobody to follow, but no text should cover it.
            for face in sample.faces where !shown.contains(where: { $0.box == face.box }) {
                lines.fact("other-face", ["atSec": seconds(sample.atSec), "box": face.box.boxFields])
            }
            for face in shown {
                var fields: [String: Any] = ["atSec": seconds(sample.atSec), "box": face.box.boxFields,
                                             "mouthOpen": face.mouthOpen.map { seconds($0) } ?? NSNull(),
                                             "yaw": face.yaw.map { ($0 * 10).rounded() / 10 } ?? NSNull()]
                if let centre = face.centre { fields["centre"] = ["x": seconds(centre.x), "y": seconds(centre.y)] }
                lines.fact("head", fields)
            }
        }
        return ["frames": samples.count, "framesWithHead": withHead, "framesTracked": samples.filter(\.tracked).count]
    }
}

struct ScanError: LocalizedError {
    var errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
