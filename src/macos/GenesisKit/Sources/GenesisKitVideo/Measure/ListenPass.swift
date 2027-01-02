import AVFoundation
import Foundation
import SoundAnalysis

/// One pass over the sound of a part of a recording: every sound measure and the classes of Apple's sound classifier.
struct ListenPass {
    /// The track of each class (or the strongest of several) that a signal reads.
    static let classes: [(track: String, of: [String])] = [
        ("laughter", ["laughter", "belly_laugh", "giggling", "chuckle_chortle", "snicker"]),
        ("scream", ["screaming"]),
        ("shouting", ["shout", "yell", "battle_cry"]),
        ("gasp", ["gasp"]),
        ("sigh", ["sigh"]),
        ("crying", ["crying_sobbing"]),
        ("cheer", ["cheering", "applause", "clapping", "crowd"]),
        ("babble", ["babble", "chatter"]),
        ("speech", ["speech"]),
        ("singing", ["singing", "humming", "rapping", "whistling"]),
        ("music", ["music"]),
        ("bang", ["gunshot_gunfire", "artillery_fire", "boom", "eruption", "firecracker", "fireworks"]),
        ("knock", ["slap_smack", "thump_thud", "knock", "bowling_impact", "door_slam", "glass_breaking"]),
        ("cough", ["cough", "sneeze", "burp", "hiccup"]),
    ]

    var prints: [SoundPrint] = []
    let lines: ScanLines
    let pace: Pace

    /// The print of a stretch of the sound, from `fromSec` to `toSec`.
    static func print(of asset: AVAsset, id: String, fromSec: Double, toSec: Double) async throws -> SoundPrint {
        let length = toSec - fromSec
        guard length >= SoundPrint.shortestSec, length <= SoundPrint.longestSec else {
            throw ScanError("a known sound is \(SoundPrint.shortestSec) to \(SoundPrint.longestSec) s long, and this is \(length) s")
        }
        guard let track = try await asset.loadTracks(withMediaType: .audio).first,
              let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: SoundFrames.rate, channels: 1, interleaved: false)
        else { throw ScanError("the movie has no sound") }
        let frames = try SoundFrames()
        var levels: [[Float]] = [], count = 0
        try SoundBlocks.read(asset: asset, track: track, format: format) { buffer in
            guard let samples = buffer.floatChannelData?[0] else { return }
            frames.add(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength))) { frame in
                let atSec = Double(count) / SoundFrames.perSecond
                if atSec >= fromSec, atSec < toSec { levels.append(SoundPrint.bandLevels(frame)) }
                count += 1
            }
        }
        guard Double(levels.count) >= SoundPrint.shortestSec * SoundFrames.perSecond else { throw ScanError("the movie ends before that sound") }
        return SoundPrint(id: id, levels: levels)
    }

    func run(asset: AVAsset) async throws {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { return }
        let heard = Heard()
        let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
        request.windowDuration = CMTime(seconds: 1.5, preferredTimescale: 48_000)
        request.overlapFactor = 2.0 / 3.0
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: SoundFrames.rate, channels: 1, interleaved: false) else {
            throw ScanError("no sound format")
        }
        let analyzer = SNAudioStreamAnalyzer(format: format)
        try analyzer.add(request, withObserver: heard)
        var rows = SoundRows()
        var known = KnownSounds(prints)
        let frames = try SoundFrames()
        var position: AVAudioFramePosition = 0
        try SoundBlocks.read(asset: asset, track: track, format: format) { buffer in
            pace.work("classes") { analyzer.analyze(buffer, atAudioFramePosition: position) }
            position += AVAudioFramePosition(buffer.frameLength)
            guard let samples = buffer.floatChannelData?[0] else { return }
            pace.work("sound") {
                frames.add(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength))) { frame in
                    rows.add(frame)
                    known.add(frame)
                }
            }
        }
        analyzer.completeAnalysis()
        if let error = heard.error { throw error }
        for track in rows.tracks + heard.tracks + known.tracks { lines.write(track.line) }
    }

    /// The rows of all measures.
    private struct SoundRows {
        private var measures: [any SoundMeasure] = SoundMeasures.all.map { $0.init() }
        private var columns: [[Double?]] = Array(repeating: [], count: SoundMeasures.all.reduce(0) { $0 + $1.names.count })
        private var count = 0

        mutating func add(_ frame: SoundFrame) {
            for index in measures.indices { measures[index].add(frame) }
            count += 1
            guard count == Int(SoundMeasures.stepSec * SoundFrames.perSecond) else { return }
            count = 0
            var column = 0
            for index in measures.indices {
                for value in measures[index].row() {
                    columns[column].append(value)
                    column += 1
                }
            }
        }

        var tracks: [MeasureTrack] {
            zip(SoundMeasures.all.flatMap { $0.names }, columns).map { MeasureTrack(name: $0, stepSec: SoundMeasures.stepSec, values: $1) }
        }
    }

    private final class Heard: NSObject, SNResultsObserving {
        private var columns: [[Double?]] = Array(repeating: [], count: ListenPass.classes.count)
        private var from = 0.0, step = 0.0, last: Double?
        var error: Error?

        func request(_ request: SNRequest, didProduce result: SNResult) {
            guard let result = result as? SNClassificationResult else { return }
            let start = result.timeRange.start.seconds
            if let last { step = step == 0 ? start - last : step } else { from = start }
            last = start
            for (index, track) in ListenPass.classes.enumerated() {
                columns[index].append(track.of.compactMap { result.classification(forIdentifier: $0)?.confidence }.max())
            }
        }

        func request(_ request: SNRequest, didFailWithError error: Error) { self.error = error }

        var tracks: [MeasureTrack] {
            zip(ListenPass.classes, columns).map { MeasureTrack(name: $0.track, fromSec: from, stepSec: step == 0 ? 0.5 : step, values: $1) }
        }
    }
}

/// The sound of a movie as mono buffers of one rate, in the order they play.
///
/// Apple's reader can change the rate by itself, but it starts anew at blocks whose size differs from run to run, so one file
/// gave other numbers each time. It now only decodes, and the rate changes here in blocks that are always the same.
enum SoundBlocks {
    private static let blockFrames = 8192

    static func read(asset: AVAsset, track: AVAssetTrack, format: AVAudioFormat, _ body: (AVAudioPCMBuffer) throws -> Void) throws {
        try read(asset: asset, track: track, format: format, range: nil) { buffer, _ in try body(buffer) }
    }

    /// Only a part of the sound. Each buffer comes with the time in the movie at which the sound of this part starts, which is
    /// often a little after the picture.
    static func read(asset: AVAsset, track: AVAssetTrack, format: AVAudioFormat, range: CMTimeRange?,
                     _ body: (AVAudioPCMBuffer, _ startSec: Double) throws -> Void) throws {
        let reader = try AVAssetReader(asset: asset)
        if let range { reader.timeRange = range }
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVNumberOfChannelsKey: 1, AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: false, AVLinearPCMIsBigEndianKey: false,
        ])
        reader.add(output)
        guard reader.startReading() else { throw ScanError("cannot read the sound: \(reader.error?.localizedDescription ?? "unknown format")") }
        var rate: RateChange?, startSec = 0.0
        while let sample = output.copyNextSampleBuffer() {
            let frames = CMSampleBufferGetNumSamples(sample)
            guard frames > 0, let description = CMSampleBufferGetFormatDescription(sample) else { continue }
            let decoded = AVAudioFormat(cmAudioFormatDescription: description)
            if rate == nil {
                rate = try RateChange(from: decoded, to: format, blockFrames: blockFrames)
                startSec = CMSampleBufferGetPresentationTimeStamp(sample).seconds
            }
            guard let buffer = AVAudioPCMBuffer(pcmFormat: decoded, frameCapacity: AVAudioFrameCount(frames)) else { continue }
            buffer.frameLength = AVAudioFrameCount(frames)
            let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList)
            guard status == noErr, let samples = buffer.floatChannelData?[0] else { throw ScanError("the sound could not be copied (\(status))") }
            try rate?.add(UnsafeBufferPointer(start: samples, count: frames)) { try body($0, startSec) }
        }
        if reader.status == .failed { throw ScanError("the sound stopped decoding: \(reader.error?.localizedDescription ?? "unknown error")") }
        try rate?.finish { try body($0, startSec) }
    }
}

/// Changes the rate of a stream in blocks of one size, whatever the size of the pieces that come in.
final class RateChange {
    private let converter: AVAudioConverter
    private let input: AVAudioPCMBuffer
    private let output: AVAudioPCMBuffer
    private let blockFrames: Int

    init(from: AVAudioFormat, to: AVAudioFormat, blockFrames: Int) throws {
        let room = Int((Double(blockFrames) * to.sampleRate / from.sampleRate).rounded(.up)) + 1024
        guard let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: from.sampleRate, channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: mono, to: to),
              let input = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: AVAudioFrameCount(blockFrames)),
              let output = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: AVAudioFrameCount(room)) else {
            throw ScanError("the sound of \(from.sampleRate) Hz cannot be changed to \(to.sampleRate) Hz")
        }
        converter.sampleRateConverterQuality = AVAudioQuality.max.rawValue
        (self.converter, self.input, self.output, self.blockFrames) = (converter, input, output, blockFrames)
    }

    func add(_ samples: UnsafeBufferPointer<Float>, _ body: (AVAudioPCMBuffer) throws -> Void) throws {
        var from = 0
        while from < samples.count {
            let held = Int(input.frameLength), count = min(blockFrames - held, samples.count - from)
            input.floatChannelData![0].advanced(by: held).update(from: samples.baseAddress! + from, count: count)
            input.frameLength = AVAudioFrameCount(held + count)
            from += count
            if held + count == blockFrames { try change(isLast: false, body) }
        }
    }

    func finish(_ body: (AVAudioPCMBuffer) throws -> Void) throws { try change(isLast: true, body) }

    private func change(isLast: Bool, _ body: (AVAudioPCMBuffer) throws -> Void) throws {
        var given = input.frameLength == 0, error: NSError?
        while true {
            output.frameLength = 0
            let status = converter.convert(to: output, error: &error) { _, answer in
                if given {
                    answer.pointee = isLast ? .endOfStream : .noDataNow
                    return nil
                }
                given = true
                answer.pointee = .haveData
                return self.input
            }
            if let error { throw ScanError("the rate of the sound could not be changed: \(error.localizedDescription)") }
            if output.frameLength > 0 { try body(output) }
            guard status == .haveData else { break }
        }
        input.frameLength = 0
    }
}
