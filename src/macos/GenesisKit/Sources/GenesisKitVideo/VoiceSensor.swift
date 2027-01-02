import AudioToolbox
import AVFoundation
import Foundation
import GenesisKitBase

/// The voice of a clip without its music, as a sound file beside it, made by Apple's sound isolation unit. The movie
/// keeps its own sound; the edit chooses which one plays. It also measures what is left, because nobody hears a number
/// but everybody hears a wrong promise.
struct VoiceSensor {
    static let rate = 48_000.0
    /// A window is speech or a rest only when the classifier is this sure; the ones between say nothing.
    private static let sureSpeech = 0.8
    private static let sureRest = 0.2
    private static let silentDb = -90.0

    let target: URL
    let lines: ScanLines
    let pace: Pace

    func run(asset: AVAsset) async throws {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw ScanError("the movie has no sound") }
        let heard = try SoundSensor.classify(asset: asset, track: track, pace: pace)
        let before = try Self.decode(asset: asset, track: track)
        let after = try pace.work("voice") { try Self.isolate(before) }
        let part = target.deletingPathExtension().appendingPathExtension("part.m4a")
        try? FileManager.default.removeItem(at: part)
        do {
            try Self.write(after, to: part)
        } catch {
            try? FileManager.default.removeItem(at: part)
            throw error
        }
        _ = try FileManager.default.replaceItemAt(target, withItemAt: part)

        let made = AVURLAsset(url: target)
        guard let voice = try await made.loadTracks(withMediaType: .audio).first else { throw ScanError("the voice file has no sound") }
        let left = try SoundSensor.classify(asset: made, track: voice, pace: pace)
        let spoken = heard.filter { $0.scores["speech"] ?? 0 >= Self.sureSpeech }
        let rests = heard.filter { $0.scores["speech"] ?? 0 <= Self.sureRest }
        let highest = { (windows: [SoundSensor.Window], label: String) in windows.compactMap { $0.scores[label] }.max() ?? 0 }
        lines.fact("voice", [
            "fromSec": 0.0, "toSec": seconds(Double(before.frameLength) / Self.rate), "file": target.lastPathComponent,
            "music": Self.pair(highest(heard, "music"), highest(left, "music")),
            "speech": Self.pair(Self.middle(spoken.compactMap { $0.scores["speech"] }),
                                Self.middle(left.filter { window in spoken.contains { abs($0.fromSec - window.fromSec) < 0.1 } }
                                    .compactMap { $0.scores["speech"] })),
            "voiceDb": Self.levels(spoken, before, after) ?? NSNull(),
            "restDb": Self.levels(rests, before, after) ?? NSNull(),
        ])
    }

    private static func pair(_ before: Double, _ after: Double) -> [String: Double] {
        ["before": (before * 1000).rounded() / 1000, "after": (after * 1000).rounded() / 1000]
    }

    private static func middle(_ values: [Double]) -> Double { values.isEmpty ? 0 : values.sorted()[values.count / 2] }

    /// The level of these windows in both sounds, in dB below full scale.
    private static func levels(_ windows: [SoundSensor.Window], _ before: AVAudioPCMBuffer, _ after: AVAudioPCMBuffer) -> [String: Double]? {
        guard !windows.isEmpty else { return nil }
        let level = { (buffer: AVAudioPCMBuffer) -> Double in
            guard let samples = buffer.floatChannelData?[0] else { return silentDb }
            var sum = 0.0, count = 0
            for window in windows {
                let from = max(0, Int(window.fromSec * rate)), to = min(Int(buffer.frameLength), Int(window.toSec * rate))
                guard from < to else { continue }
                for index in from..<to { sum += Double(samples[index]) * Double(samples[index]) }
                count += to - from
            }
            return count > 0 && sum > 0 ? max(silentDb, 10 * log10(sum / Double(count))) : silentDb
        }
        return pair(level(before), level(after))
    }

    /// All of the track in memory: a clip of a minute is 23 MB, and the unit wants one steady stream.
    static func decode(asset: AVAsset, track: AVAssetTrack) throws -> AVAudioPCMBuffer {
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 2, interleaved: false) else {
            throw ScanError("no sound format")
        }
        let reader = try AVAssetReader(asset: asset)
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: rate, AVNumberOfChannelsKey: 2, AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: true, AVLinearPCMIsBigEndianKey: false,
        ])
        reader.add(output)
        guard reader.startReading() else { throw ScanError("cannot read the sound: \(reader.error?.localizedDescription ?? "unknown format")") }
        var parts: [AVAudioPCMBuffer] = []
        // Where the first sample stands: a sound that starts later than the picture keeps its place.
        var lead: AVAudioFrameCount?
        while let sample = output.copyNextSampleBuffer() {
            let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sample))
            guard frames > 0, let part = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { continue }
            lead = lead ?? AVAudioFrameCount(max(0, CMSampleBufferGetPresentationTimeStamp(sample).seconds) * rate)
            part.frameLength = frames
            guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames), into: part.mutableAudioBufferList) == noErr
            else { throw ScanError("the sound could not be copied") }
            parts.append(part)
        }
        if reader.status == .failed { throw ScanError("the sound stopped decoding: \(reader.error?.localizedDescription ?? "unknown error")") }
        let start = lead ?? 0
        let total = parts.reduce(start) { $0 + $1.frameLength }
        guard total > start, let whole = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: total), let to = whole.floatChannelData else {
            throw ScanError("the movie has no sound")
        }
        whole.frameLength = total
        for channel in 0..<2 {
            to[channel].update(repeating: 0, count: Int(start))
            var at = Int(start)
            for part in parts {
                guard let from = part.floatChannelData else { continue }
                to[channel].advanced(by: at).update(from: from[channel], count: Int(part.frameLength))
                at += Int(part.frameLength)
            }
        }
        return whole
    }

    /// Runs the sound through the unit without a speaker, faster than it plays. The unit answers late, so its first
    /// frames are dropped and as many more are asked for at the end: a word stays under its mouth.
    static func isolate(_ input: AVAudioPCMBuffer) throws -> AVAudioPCMBuffer {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let isolation = AVAudioUnitEffect(audioComponentDescription: AudioComponentDescription(
            componentType: kAudioUnitType_Effect, componentSubType: kAudioUnitSubType_AUSoundIsolation,
            componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0))
        engine.attach(player)
        engine.attach(isolation)
        engine.connect(player, to: isolation, format: input.format)
        engine.connect(isolation, to: engine.mainMixerNode, format: input.format)
        let step: AVAudioFrameCount = 4096
        try engine.enableManualRenderingMode(.offline, format: input.format, maximumFrameCount: step)
        var kind = Float(kAUSoundIsolationSoundType_Voice)
        if #available(macOS 15, *) { kind = Float(kAUSoundIsolationSoundType_HighQualityVoice) }
        for (parameter, value) in [(kAUSoundIsolationParam_SoundToIsolate, kind), (kAUSoundIsolationParam_WetDryMixPercent, 100)] {
            let status = AudioUnitSetParameter(isolation.audioUnit, AudioUnitParameterID(parameter), kAudioUnitScope_Global, 0, value, 0)
            guard status == noErr else { throw ScanError("the sound isolation refused a setting (\(status))") }
        }
        try engine.start()
        defer { engine.stop() }
        player.scheduleBuffer(input, completionHandler: nil)
        player.play()
        let late = AVAudioFrameCount((isolation.auAudioUnit.latency * input.format.sampleRate).rounded())
        guard let output = AVAudioPCMBuffer(pcmFormat: input.format, frameCapacity: input.frameLength),
              let piece = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: step),
              let to = output.floatChannelData else { throw ScanError("no memory for the voice") }
        var skip = Int(late), written = 0
        let wanted = Int(input.frameLength)
        while written < wanted {
            guard try engine.renderOffline(step, to: piece) == .success, let from = piece.floatChannelData else {
                throw ScanError("the sound isolation stopped after \(written) of \(wanted) frames")
            }
            let drop = min(skip, Int(piece.frameLength))
            skip -= drop
            let count = min(Int(piece.frameLength) - drop, wanted - written)
            guard count > 0 else { continue }
            for channel in 0..<Int(input.format.channelCount) {
                to[channel].advanced(by: written).update(from: from[channel].advanced(by: drop), count: count)
            }
            written += count
        }
        output.frameLength = input.frameLength
        PerfSpans.log("clips.voice: \(written) frames, \(late) of them late")
        return output
    }

    private static func write(_ buffer: AVAudioPCMBuffer, to url: URL) throws {
        let file = try AVAudioFile(forWriting: url, settings: [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: rate, AVNumberOfChannelsKey: 2, AVEncoderBitRateKey: 192_000,
        ], commonFormat: .pcmFormatFloat32, interleaved: false)
        try file.write(from: buffer)
    }
}
