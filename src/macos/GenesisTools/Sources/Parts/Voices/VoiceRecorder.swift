import AVFoundation
import Foundation

/// The samples of one recording, in memory only. The audio thread writes, the main actor reads.
final class VoiceSamples: @unchecked Sendable {
    private let lock = NSLock()
    private var samples: [Float] = []
    private var loudest: Float = 0

    /// One channel: the mean of all of them.
    func add(_ buffer: AVAudioPCMBuffer) {
        guard let channels = buffer.floatChannelData, buffer.frameLength > 0 else { return }
        let count = Int(buffer.format.channelCount), step = buffer.stride
        var mono = [Float](repeating: 0, count: Int(buffer.frameLength))
        for channel in 0..<count { for frame in mono.indices { mono[frame] += channels[channel][frame * step] / Float(count) } }
        let level = (mono.reduce(0) { $0 + $1 * $1 } / Float(mono.count)).squareRoot()
        lock.withLock {
            samples.append(contentsOf: mono)
            loudest = max(loudest, level)
        }
    }

    var count: Int { lock.withLock { samples.count } }

    /// The loudest moment since the last question.
    func takeLevel() -> Float {
        lock.withLock {
            defer { loudest = 0 }
            return loudest
        }
    }

    func all() -> [Float] { lock.withLock { samples } }
}

enum VoiceWav {
    /// The rate and the form that the learner reads without another program (src/utils/audio/wav.ts).
    static let rate = 44_100.0

    static func file(_ samples: [Float], from rate: Double, seconds: Double) throws -> Data {
        var mono = rate == Self.rate ? samples : try resampled(samples, from: rate)
        mono = Array(mono.prefix(Int(seconds * Self.rate)))
        let pcm = mono.map { Int16((max(-1, min(1, $0)) * 32_767).rounded()).littleEndian }
        let bytes = UInt32(pcm.count * 2)
        var data = Data("RIFF".utf8)
        func add<Number: FixedWidthInteger>(_ number: Number) { withUnsafeBytes(of: number.littleEndian) { data.append(contentsOf: $0) } }
        add(36 + bytes)
        data.append(Data("WAVEfmt ".utf8))
        add(UInt32(16))
        add(UInt16(1))
        add(UInt16(1))
        add(UInt32(Self.rate))
        add(UInt32(Self.rate) * 2)
        add(UInt16(2))
        add(UInt16(16))
        data.append(Data("data".utf8))
        add(bytes)
        pcm.withUnsafeBytes { data.append(contentsOf: $0) }
        return data
    }

    private static func resampled(_ samples: [Float], from rate: Double) throws -> [Float] {
        guard let from = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1), let to = AVAudioFormat(standardFormatWithSampleRate: Self.rate, channels: 1),
              let converter = AVAudioConverter(from: from, to: to), let input = AVAudioPCMBuffer(pcmFormat: from, frameCapacity: AVAudioFrameCount(max(1, samples.count))),
              let output = AVAudioPCMBuffer(pcmFormat: to, frameCapacity: AVAudioFrameCount(Double(samples.count) * Self.rate / rate) + 4_096) else {
            throw AreaAnswer.Refusal(message: "This microphone records in a form that cannot be read.")
        }
        input.frameLength = AVAudioFrameCount(samples.count)
        samples.withUnsafeBufferPointer { source in
            guard let start = source.baseAddress else { return }
            input.floatChannelData?[0].update(from: start, count: samples.count)
        }
        var isGiven = false
        var problem: NSError?
        converter.convert(to: output, error: &problem) { _, status in
            status.pointee = isGiven ? .endOfStream : .haveData
            defer { isGiven = true }
            return isGiven ? nil : input
        }
        if let problem { throw problem }
        return Array(UnsafeBufferPointer(start: output.floatChannelData?[0], count: Int(output.frameLength)))
    }
}

/// Records one person at the microphone. It starts only when that person presses Record, and nothing of it is written to
/// the disk here.
@Observable
@MainActor
final class VoiceRecorder {
    /// The clock and the level change many times a second, so only the small view that draws them reads this.
    @Observable
    @MainActor
    final class Meter {
        fileprivate(set) var seconds = 0.0
        fileprivate(set) var level = 0.0
    }

    let meter = Meter()
    private(set) var isRecording = false
    /// The microphone that the recording came from, in its own words.
    private(set) var device: String?

    @ObservationIgnored private let source: any CompanionAudioSource
    @ObservationIgnored private var samples = VoiceSamples()
    @ObservationIgnored private var rate = VoiceWav.rate
    @ObservationIgnored private var watch: Task<Void, Never>?

    init(source: any CompanionAudioSource) { self.source = source }

    /// `ended` runs when the recording is as long as it can be.
    func start(atMost: Double, ended: @escaping @MainActor () -> Void) throws {
        cancel()
        let samples = VoiceSamples()
        rate = try source.start { samples.add($0) }.sampleRate
        self.samples = samples
        device = source.deviceLabel
        (meter.seconds, meter.level) = (0, 0)
        isRecording = true
        watch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(60))
                guard let self, self.isRecording, !Task.isCancelled else { return }
                self.meter.seconds = min(atMost, Double(samples.count) / self.rate)
                // A voice at arm's length has a level of about 0.05 to 0.15.
                self.meter.level = min(1, Double(samples.takeLevel()) * 6)
                if self.meter.seconds >= atMost { return ended() }
            }
        }
    }

    /// Ends the recording and gives it as a file in memory. Nil: nothing was recorded.
    func finish(atMost: Double) async throws -> (wav: Data, seconds: Double)? {
        guard isRecording else { return nil }
        cancel()
        let all = samples.all(), from = rate
        samples = VoiceSamples()
        guard !all.isEmpty else { return nil }
        let wav = try await Task.detached(priority: .userInitiated) { try VoiceWav.file(all, from: from, seconds: atMost) }.value
        return (wav, min(atMost, Double(all.count) / from))
    }

    func cancel() {
        watch?.cancel()
        watch = nil
        guard isRecording else { return }
        source.stop()
        isRecording = false
        meter.level = 0
    }

    /// For a picture of the window: no microphone opens.
    func pretend(seconds: Double, level: Double) {
        (meter.seconds, meter.level, isRecording) = (seconds, level, true)
    }
}

/// Plays one sound at a time: a recording from memory, or a file.
@Observable
@MainActor
final class VoicePlayer: NSObject, AVAudioPlayerDelegate {
    /// What sounds now, by the name that its caller gave it.
    private(set) var playing: String?
    @ObservationIgnored private var memory: AVAudioPlayer?
    @ObservationIgnored private var file: AVPlayer?
    @ObservationIgnored private var end: NSObjectProtocol?

    func play(_ data: Data, as name: String) throws {
        stop()
        let player = try AVAudioPlayer(data: data)
        player.delegate = self
        player.play()
        (memory, playing) = (player, name)
    }

    func play(_ url: URL, as name: String) {
        stop()
        let item = AVPlayerItem(url: url), player = AVPlayer(playerItem: item)
        end = NotificationCenter.default.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.stop() }
        }
        player.play()
        (file, playing) = (player, name)
    }

    func stop() {
        memory?.stop()
        file?.pause()
        if let end { NotificationCenter.default.removeObserver(end) }
        (memory, file, end, playing) = (nil, nil, nil, nil)
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let ended = ObjectIdentifier(player)
        Task { @MainActor in if memory.map(ObjectIdentifier.init) == ended { stop() } }
    }
}
