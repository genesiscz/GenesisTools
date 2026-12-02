import Foundation

/// Sound handed from a capture thread to a writer queue and not yet written. The capture thread cannot wait for the
/// writer, so without a bound a stalled writer holds every buffer that arrives until memory runs out. Past the limit the
/// recording fails once with a reason; it never drops sound in silence.
public final class AudioBacklog: @unchecked Sendable {
    public enum Verdict: Equatable {
        /// Counted: queue the buffer and call `written` once the writer took it.
        case queue
        /// The first buffer past the limit: fail the recording with this reason.
        case overflow(String)
        /// A later buffer after the overflow: drop it, the failure was already reported.
        case drop
    }

    private let lock = NSLock()
    private let limit: Int
    private let rate: Double
    private var frames = 0
    private var overflowed = false

    /// `limitSeconds` of sound at `sampleRate` frames per second may wait for the writer.
    public init(sampleRate: Double, limitSeconds: Double = 10) {
        rate = max(1, sampleRate)
        limit = Int(max(1, sampleRate) * limitSeconds)
    }

    public func add(_ count: Int) -> Verdict {
        lock.lock()
        defer { lock.unlock() }
        if overflowed { return .drop }
        guard frames + count <= limit else {
            overflowed = true
            let seconds = Int((Double(frames) / rate).rounded())
            return .overflow("The recording writer fell \(seconds) s behind the system audio, so the recording stopped.")
        }
        frames += count
        return .queue
    }

    public func written(_ count: Int) {
        lock.lock()
        frames -= count
        lock.unlock()
    }
}
