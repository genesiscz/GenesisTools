import AVFoundation
import CoreMedia
import Foundation
import GenesisToolsHost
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
        let windows = try classify(asset: asset, track: track)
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

    func classify(asset: AVAsset, track: AVAssetTrack) throws -> [Window] {
        let rate = 16_000.0
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false) else {
            throw ScanError("no sound format")
        }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: false, AVLinearPCMIsBigEndianKey: false,
        ])
        reader.add(output)
        guard reader.startReading() else { throw ScanError("cannot read the sound: \(reader.error?.localizedDescription ?? "unknown format")") }

        let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
        request.windowDuration = CMTime(seconds: 1.5, preferredTimescale: 48_000)
        request.overlapFactor = 0.5
        let analyzer = SNAudioStreamAnalyzer(format: format)
        let heard = Heard()
        try analyzer.add(request, withObserver: heard)
        var position: AVAudioFramePosition = 0
        while let sample = output.copyNextSampleBuffer() {
            let frames = CMSampleBufferGetNumSamples(sample)
            guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)) else { continue }
            buffer.frameLength = AVAudioFrameCount(frames)
            let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList)
            guard status == noErr else { throw ScanError("the sound could not be copied (\(status))") }
            pace.work("sound") { analyzer.analyze(buffer, atAudioFramePosition: position) }
            position += AVAudioFramePosition(frames)
        }
        analyzer.completeAnalysis()
        if reader.status == .failed { throw ScanError("the sound stopped decoding: \(reader.error?.localizedDescription ?? "unknown error")") }
        if let error = heard.error { throw error }
        return heard.windows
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
        HubPerf.log("clips.scan: this macOS has no beat model")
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
