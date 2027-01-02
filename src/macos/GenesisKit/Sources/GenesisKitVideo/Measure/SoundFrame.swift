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

/// How the pitch is chosen among the peaks of the correlation. A peak at twice the period is as high as the right one, so the
/// shortest period wins that comes near the best.
struct PitchRule {
    /// The share of the best peak from which a shorter period wins.
    let nearBest: Double
    /// The power of each line is raised to this before the periods are searched, so that one strong formant does not pass
    /// for the voice. 1 leaves the spectrum as it is.
    let flatness: Float
    let lowestHz: Double

    /// For any sound, a laugh or a shout as well as a word.
    static let sound = PitchRule(nearBest: 0.88, flatness: 1, lowestHz: 75)
    /// For speech. Against electrodes at the larynx of 20 people, a telephone band made 15% of the values of `sound` too
    /// high and 5% of these, and a clean recording 2% of both.
    static let speech = PitchRule(nearBest: 0.95, flatness: 0.5, lowestHz: 60)
}

/// Cuts a stream of 16 kHz samples into overlapping frames and reads each one once.
final class SoundFrames {
    static let rate = 16_000.0
    static let hop = 320
    static let perSecond = rate / Double(hop)
    /// One frame covers this much time.
    static let windowSec = Double(size) / rate
    private static let size = 1024
    private static let padded = 2048
    static let lineHz = rate / Double(padded)
    private static let highestPitch = 1000.0
    /// Below this correlation a frame has no pitch.
    private static let voicedFrom = 0.5
    private static let silentDb = -90.0

    private let rule: PitchRule
    private var rest: [Float] = []
    private let window = vDSP.window(ofType: Float.self, usingSequence: .hanningDenormalized, count: size, isHalfWindow: false)
    private let forward: vDSP.DiscreteFourierTransform<Float>
    private let backward: vDSP.DiscreteFourierTransform<Float>
    /// The correlation of the window with itself, which every correlation is divided by.
    private var windowShape: [Float] = []
    private let zeros = [Float](repeating: 0, count: padded)

    init(pitch rule: PitchRule = .sound) throws {
        self.rule = rule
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
        let (pitch, voicing) = pitch(in: spectrum)
        return SoundFrame(db: db, power: half, pitch: voicing >= Self.voicedFrom ? pitch : nil, voicing: voicing)
    }

    /// The pitch, and how periodic the sound itself is at that period, also when the period was found in a flat spectrum.
    private func pitch(in spectrum: [Float]) -> (Double?, Double) {
        let whole = heights(correlation(of: spectrum))
        guard rule.flatness < 1 else { return firstPeak(whole) }
        let (pitch, _) = firstPeak(heights(correlation(of: spectrum.map { powf($0, rule.flatness) })))
        guard let pitch, !whole.isEmpty else { return (nil, 0) }
        let lag = Int((Self.rate / pitch).rounded())
        let voicing = whole[max(0, lag - 2)...min(whole.count - 1, lag + 2)].max() ?? 0
        return (pitch, min(1, max(0, voicing)))
    }

    /// The correlation at each period as a share of that at 0, without the shape of the window; empty for silence.
    private func heights(_ correlation: [Float]) -> [Double] {
        guard correlation[0] > 0, windowShape[0] > 0 else { return [] }
        let longest = Int(Self.rate / rule.lowestHz)
        return (0...longest + 1).map { lag in Double(correlation[lag] / correlation[0]) / max(0.05, Double(windowShape[lag] / windowShape[0])) }
    }

    /// The first peak that comes near the best one.
    private func firstPeak(_ normal: [Double]) -> (Double?, Double) {
        guard !normal.isEmpty else { return (nil, 0) }
        let shortest = Int(Self.rate / Self.highestPitch), longest = Int(Self.rate / rule.lowestHz)
        var peaks: [(lag: Int, height: Double)] = []
        for lag in shortest...longest where normal[lag] > normal[lag - 1] && normal[lag] >= normal[lag + 1] { peaks.append((lag, normal[lag])) }
        guard let best = peaks.map(\.height).max(), let first = peaks.first(where: { $0.height >= rule.nearBest * best }) else { return (nil, 0) }
        let (before, here, after) = (normal[first.lag - 1], normal[first.lag], normal[first.lag + 1])
        let bend = before - 2 * here + after
        let shift = bend < 0 ? 0.5 * (before - after) / bend : 0
        return (Self.rate / (Double(first.lag) + shift), min(1, max(0, first.height)))
    }
}
