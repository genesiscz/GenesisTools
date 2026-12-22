import Foundation

/// Tells speech from silence by loudness alone, against the noise of the room. A recognizer knows better, but its
/// answer comes late, and the end of a command must be known at once.
public struct SpeechGate {
    /// `paused`: the sentence may be over. `ended`: it is.
    public enum Edge: Equatable { case began, paused, ended }

    /// Silence that may end a sentence, and silence that does, in seconds.
    private let pause: Double
    private let end: Double
    private var paused = false
    private var floor: Double?
    private var loud = 0.0
    private var quiet = 0.0
    public private(set) var speaking = false

    /// Above the noise by this much is speech.
    private static let margin = 12.0
    /// Softer than this is never speech.
    private static let softest = -50.0
    /// A click of the mouse is shorter than a word.
    private static let shortest = 0.06
    /// How fast the noise may rise, in dB for each second. Slow, so that a long sentence does not become noise.
    private static let rise = 1.5

    public init(pause: Double, end: Double) {
        self.pause = pause
        self.end = end
    }

    /// `level`: the loudness of the next `seconds` of sound, in dB below full scale.
    public mutating func hear(level: Double, seconds: Double) -> Edge? {
        let noise = min(level, (floor ?? level) + Self.rise * seconds)
        floor = noise
        if level > max(noise + Self.margin, Self.softest) {
            loud += seconds
            if loud >= Self.shortest {
                quiet = 0
                paused = false
            }
            if !speaking, loud >= Self.shortest {
                speaking = true
                return .began
            }
        } else {
            loud = 0
            quiet += seconds
            if speaking, quiet >= end {
                speaking = false
                paused = false
                return .ended
            }
            if speaking, !paused, quiet >= pause {
                paused = true
                return .paused
            }
        }
        return nil
    }
}

/// Loudness of 16-bit samples in dB below full scale.
public func loudness(_ samples: UnsafeBufferPointer<Int16>) -> Double {
    guard !samples.isEmpty else { return -120 }
    let power = samples.reduce(0.0) { $0 + Double($1) * Double($1) } / Double(samples.count)
    return max(-120, 10 * log10(max(power, 1e-3) / (32768.0 * 32768.0)))
}
