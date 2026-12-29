import Accelerate
import Foundation

/// A fiftieth of a second of sound with what every sound measure needs: its level, its spectrum and its pitch.
struct SoundFrame {
    /// dB below full scale.
    var db: Double
    /// Power per spectrum line, `SoundFrames.lineHz` apart.
    var power: [Float]
    /// The pitch in Hz when the frame is voiced.
    var pitch: Double?
    /// How periodic the frame is, 0...1: a voice is near 1, noise near 0.
    var voicing: Double
}

/// Cuts a stream of 16 kHz samples into overlapping frames and reads each one once.
final class SoundFrames {
    static let rate = 16_000.0
    static let hop = 320
    static let perSecond = rate / Double(hop)
    private static let size = 1024
    private static let padded = 2048
    static let lineHz = rate / Double(padded)
    private static let lowestPitch = 75.0, highestPitch = 1000.0
    /// Below this correlation a frame has no pitch.
    private static let voicedFrom = 0.5
    private static let silentDb = -90.0

    private var rest: [Float] = []
    private let window = vDSP.window(ofType: Float.self, usingSequence: .hanningDenormalized, count: size, isHalfWindow: false)
    private let forward: vDSP.DiscreteFourierTransform<Float>
    private let backward: vDSP.DiscreteFourierTransform<Float>
    /// The correlation of the window with itself, which every correlation is divided by.
    private var windowShape: [Float] = []
    private let zeros = [Float](repeating: 0, count: padded)

    init() throws {
        forward = try vDSP.DiscreteFourierTransform(count: Self.padded, direction: .forward, transformType: .complexComplex, ofType: Float.self)
        backward = try vDSP.DiscreteFourierTransform(count: Self.padded, direction: .inverse, transformType: .complexComplex, ofType: Float.self)
        windowShape = correlation(of: power(of: window + [Float](repeating: 0, count: Self.padded - Self.size)))
    }

    func add(_ samples: UnsafeBufferPointer<Float>, _ body: (SoundFrame) -> Void) {
        rest.append(contentsOf: samples)
        var from = 0
        while from + Self.size <= rest.count {
            body(read(Array(rest[from..<from + Self.size])))
            from += Self.hop
        }
        rest.removeFirst(from)
    }

    private func power(of padded: [Float]) -> [Float] {
        let (real, imaginary) = forward.transform(real: padded, imaginary: zeros)
        return vDSP.add(vDSP.square(real), vDSP.square(imaginary))
    }

    private func correlation(of power: [Float]) -> [Float] { backward.transform(real: power, imaginary: zeros).real }

    private func read(_ samples: [Float]) -> SoundFrame {
        let level = vDSP.meanSquare(samples)
        let db = level > 0 ? max(Self.silentDb, 10 * log10(Double(level))) : Self.silentDb
        let centred = vDSP.add(-vDSP.mean(samples), samples)
        let spectrum = power(of: vDSP.multiply(centred, window) + [Float](repeating: 0, count: Self.padded - Self.size))
        let half = Array(spectrum[0..<Self.padded / 2])
        guard db > -65 else { return SoundFrame(db: db, power: half, pitch: nil, voicing: 0) }
        let (pitch, voicing) = pitch(correlation(of: spectrum))
        return SoundFrame(db: db, power: half, pitch: voicing >= Self.voicedFrom ? pitch : nil, voicing: voicing)
    }

    /// The first strong peak of the correlation. A peak at twice the period is as high, so the shortest period that comes
    /// near the best one wins.
    private func pitch(_ correlation: [Float]) -> (Double?, Double) {
        guard correlation[0] > 0, windowShape[0] > 0 else { return (nil, 0) }
        let shortest = Int(Self.rate / Self.highestPitch), longest = Int(Self.rate / Self.lowestPitch)
        let normal = (0...longest + 1).map { lag in Double(correlation[lag] / correlation[0]) / max(0.05, Double(windowShape[lag] / windowShape[0])) }
        var peaks: [(lag: Int, height: Double)] = []
        for lag in shortest...longest where normal[lag] > normal[lag - 1] && normal[lag] >= normal[lag + 1] { peaks.append((lag, normal[lag])) }
        guard let best = peaks.map(\.height).max(), let first = peaks.first(where: { $0.height >= 0.88 * best }) else { return (nil, 0) }
        let (before, here, after) = (normal[first.lag - 1], normal[first.lag], normal[first.lag + 1])
        let bend = before - 2 * here + after
        let shift = bend < 0 ? 0.5 * (before - after) / bend : 0
        return (Self.rate / (Double(first.lag) + shift), min(1, max(0, first.height)))
    }
}
