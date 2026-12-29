import AVFoundation

/// Three dry sounds, each under a quarter of a second, made here from numbers and not from files. They are off until a person
/// wants them, and they are silent while a clip plays with sound.
@MainActor
final class ClipsSounds {
    enum Sound: CaseIterable { case stamp, snip, whoosh }

    private static let rate = 44_100.0
    private var ready: [Sound: AVAudioPlayer] = [:]

    func play(_ sound: Sound) {
        let player = ready[sound] ?? HubPerf.measure("clips.sounds.make") { try? AVAudioPlayer(data: Self.wave(Self.samples(of: sound))) }
        ready[sound] = player
        player?.volume = 0.5
        player?.currentTime = 0
        player?.play()
    }

    static func samples(of sound: Sound) -> [Float] {
        var noise = SystemNoise()
        func made(_ seconds: Double, _ value: (Double) -> Double) -> [Float] { (0..<Int(seconds * rate)).map { Float(max(-1, min(1, value(Double($0) / rate)))) } }
        switch sound {
        case .stamp:
            // A low thud that falls in pitch, with a short click of the rubber on the paper.
            return made(0.16) { at in sin(2 * .pi * (150 - 420 * at) * at) * exp(-at * 34) * 0.9 + noise.next() * exp(-at * 260) * 0.35 }
        case .snip:
            // Two blades: two clicks, the second one a little higher.
            return made(0.13) { at in
                let second = at - 0.062
                return noise.next() * exp(-at * 300) * 0.5 + (second > 0 ? (noise.next() * 0.5 + sin(2 * .pi * 5200 * second) * 0.35) * exp(-second * 210) * 0.7 : 0)
            }
        case .whoosh:
            var low = 0.0
            return made(0.23) { at in
                let share = at / 0.23, open = 0.04 + 0.3 * sin(.pi * share)
                low += (noise.next() - low) * open
                return low * sin(.pi * share) * 1.6
            }
        }
    }

    /// One channel of 16 bit, as a file in memory.
    static func wave(_ samples: [Float]) -> Data {
        var data = Data()
        func put(_ text: String) { data.append(contentsOf: text.utf8) }
        func put<T: FixedWidthInteger>(_ number: T) { withUnsafeBytes(of: number.littleEndian) { data.append(contentsOf: $0) } }
        let bytes = UInt32(samples.count * 2)
        put("RIFF"); put(36 + bytes); put("WAVEfmt "); put(UInt32(16)); put(UInt16(1)); put(UInt16(1))
        put(UInt32(rate)); put(UInt32(rate) * 2); put(UInt16(2)); put(UInt16(16)); put("data"); put(bytes)
        for sample in samples { put(Int16(sample * 32_000)) }
        return data
    }

    /// The same noise each time.
    private struct SystemNoise {
        var state: UInt64 = 88_172_645_463_325_252
        mutating func next() -> Double {
            state ^= state << 13
            state ^= state >> 7
            state ^= state << 17
            return Double(state % 20_001) / 10_000 - 1
        }
    }
}
