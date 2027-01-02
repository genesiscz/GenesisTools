import AVFoundation
import CoreMedia
import Foundation
import GenesisKitBase
import SoundAnalysis
#if canImport(MusicUnderstanding)
import MusicUnderstanding
#endif

/// Laughs, shouts, applause, music and silence from Apple's sound classifier, and the beats of a clip that is mostly
/// music. A score is the classifier's own confidence; how sure is sure enough is the reader's choice.
struct SoundSensor {
    /// The classifier's names behind each label of facts.ts.
    static let labels: [(label: String, classes: [String])] = [
        ("laugh", ["laughter", "belly_laugh", "giggling", "chuckle_chortle", "snicker"]),
        ("shout", ["screaming", "shout", "yell", "battle_cry", "children_shouting"]),
        ("applause", ["applause", "clapping", "cheering"]),
        ("music", ["music"]),
        ("silence", ["silence"]),
    ]
    /// Read beside the labels for the voice alone; it is no fact of its own.
    private static let speech = (label: "speech", classes: ["speech"])
    static let minimumScore = 0.3
    private static let musicForBeats = 0.6

    struct Window {
        var fromSec: Double
        var toSec: Double
        var scores: [String: Double]
    }

    struct Span: Equatable {
        var label: String
        var fromSec: Double
        var toSec: Double
        var score: Double
    }

    let request: ScanRequest
    let lines: ScanLines
    let pace: Pace
    /// The file is music and nothing else, so its beats are read without asking whether it is.
    var isMusic = false

    func run(asset: AVAsset) async throws {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { return }
        let duration = try await asset.load(.duration).seconds
        if isMusic {
            if request.sensors.contains(.beat) { try await beats(asset: asset).forEach(write) }
            return
        }
        let windows = try Self.classify(asset: asset, track: track, pace: pace)
        let spans = Self.spans(windows)
        if request.sensors.contains(.sound) {
            for span in spans {
                lines.fact("sound", ["fromSec": seconds(span.fromSec), "toSec": seconds(min(duration, span.toSec)), "label": span.label,
                                     "score": seconds(span.score)])
            }
        }
        // On speech the tempo is noise, so only a clip with music has beats.
        let music = windows.filter { $0.scores["music"] ?? 0 >= Self.musicForBeats }
        guard request.sensors.contains(.beat), !windows.isEmpty, Double(music.count) >= Double(windows.count) * 0.3 else { return }
        for beat in try await beats(asset: asset) where music.contains(where: { beat.atSec >= $0.fromSec && beat.atSec <= $0.toSec }) {
            write(beat)
        }
    }

    private func write(_ beat: Beat) { lines.fact("beat", ["atSec": seconds(beat.atSec), "bar": beat.bar]) }

    struct Beat {
        var atSec: Double
        /// The first beat of a bar.
        var bar: Bool
    }

    /// Neighbouring windows with one label as one span, with the highest score in it.
    static func spans(_ windows: [Window]) -> [Span] {
        labels.flatMap { label, _ in
            windows.reduce(into: [Span]()) { spans, window in
                guard let score = window.scores[label], score >= minimumScore else { return }
                if let last = spans.last, window.fromSec <= last.toSec + 0.05 {
                    spans[spans.count - 1].toSec = max(last.toSec, window.toSec)
                    spans[spans.count - 1].score = max(last.score, score)
                } else {
                    spans.append(Span(label: label, fromSec: window.fromSec, toSec: window.toSec, score: score))
                }
            }
        }.sorted { $0.fromSec < $1.fromSec }
    }

    static let windowSec = 1.5
    static let overlap = 0.5

    /// The scores of each window, over all of the sound or a part of it, in the time of the movie.
    static func classify(asset: AVAsset, track: AVAssetTrack, range: CMTimeRange? = nil, pace: Pace) throws -> [Window] {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false) else {
            throw ScanError("no sound format")
        }
        let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
        request.windowDuration = CMTime(seconds: windowSec, preferredTimescale: 48_000)
        request.overlapFactor = overlap
        let analyzer = SNAudioStreamAnalyzer(format: format)
        let heard = Heard()
        try analyzer.add(request, withObserver: heard)
        var position: AVAudioFramePosition = 0, startSec = 0.0
        try SoundBlocks.read(asset: asset, track: track, format: format, range: range) { block, atSec in
            startSec = atSec
            // The reader fills its one block again, and the analyzer may still hold the last one.
            guard let buffer = block.copy() as? AVAudioPCMBuffer else { throw ScanError("the sound could not be copied") }
            pace.work("sound") { analyzer.analyze(buffer, atAudioFramePosition: position) }
            position += AVAudioFramePosition(buffer.frameLength)
        }
        analyzer.completeAnalysis()
        if let error = heard.error { throw error }
        return heard.windows.map { Window(fromSec: $0.fromSec + startSec, toSec: $0.toSec + startSec, scores: $0.scores) }
    }

    private func beats(asset: AVAsset) async throws -> [Beat] {
        #if canImport(MusicUnderstanding)
        if #available(macOS 27, *) {
            let session = try await MusicUnderstandingSession(asset: asset)
            let result = try await session.analyze(for: [.rhythm])
            let bars = result.rhythm?.bars.map(\.seconds) ?? []
            return result.rhythm?.beats.map(\.seconds).map { beat in Beat(atSec: beat, bar: bars.contains { abs($0 - beat) < 0.05 }) } ?? []
        }
        #endif
        PerfSpans.log("clips.scan: this macOS has no beat model")
        return []
    }

    private final class Heard: NSObject, SNResultsObserving {
        var windows: [Window] = []
        var error: Error?

        func request(_ request: SNRequest, didProduce result: SNResult) {
            guard let result = result as? SNClassificationResult else { return }
            var scores: [String: Double] = [:]
            for (label, classes) in SoundSensor.labels + [SoundSensor.speech] {
                scores[label] = classes.compactMap { result.classification(forIdentifier: $0)?.confidence }.max() ?? 0
            }
            windows.append(Window(fromSec: result.timeRange.start.seconds, toSec: result.timeRange.end.seconds, scores: scores))
        }

        func request(_ request: SNRequest, didFailWithError error: Error) { self.error = error }
    }
}
