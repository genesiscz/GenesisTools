import Accelerate
import AVFoundation
import Foundation

/// The audio thread's side of the listener: the gate, the ring of a few seconds and the recognition that hears it while
/// the gate is open. The ring is the only sound held.
final class WakeAudioPipe: @unchecked Sendable {
    static let ringSeconds: Double = 5
    /// What stays in the ring from before the gate opened: the start of the first word.
    static let leadSeconds: Double = 0.6

    private let lock = NSLock()
    private var gate = WakeSoundGate()
    private let ring = AudioRing()
    private var bufferSeconds: Double = 0
    private var recognition: WakeRecognition?
    private var closed = false
    /// Frames taken in since the microphone opened; a position in it names one moment of the sound.
    private var written = 0
    private var rate: Double = 0
    /// Set before the microphone opens; called on the audio thread.
    var gateChanged: (@Sendable (Bool) -> Void)?

    var isOpen: Bool {
        lock.lock()
        defer { lock.unlock() }
        return gate.isOpen
    }

    func process(_ buffer: AVAudioPCMBuffer) {
        let seconds = buffer.format.sampleRate > 0 ? Double(buffer.frameLength) / buffer.format.sampleRate : 0
        let rms = Self.rms(buffer)
        // Copy: the tap reuses its buffer.
        guard seconds > 0, let copy = buffer.deepCopy() else { return }
        lock.lock()
        guard !closed else {
            lock.unlock()
            return
        }
        if !ring.isConfigured {
            bufferSeconds = seconds
            ring.configure(capacity: Int((Self.ringSeconds / seconds).rounded(.up)))
        }
        rate = copy.format.sampleRate
        written += Int(copy.frameLength)
        ring.append(copy)
        let change = gate.process(rms: rms, seconds: seconds)
        var ended: WakeRecognition?
        switch change {
        case .opened:
            ring.keep(newest: Int((Self.leadSeconds / bufferSeconds).rounded(.up)) + 2)
        case .closed:
            ended = recognition
            recognition = nil
        case .none:
            recognition?.append(copy)
        }
        lock.unlock()
        ended?.end()
        if change != .none { gateChanged?(change == .opened) }
    }

    /// Feeds what the ring holds, then every later buffer. Under the lock, so a live buffer cannot overtake them.
    /// Returns the position of the first sound fed, or nil when the gate closed meanwhile.
    @discardableResult
    func attach(_ next: WakeRecognition) -> Int? {
        lock.lock()
        defer { lock.unlock() }
        guard gate.isOpen, !closed else { return nil }
        var fed = 0
        for buffer in ring.snapshot() {
            next.append(buffer)
            fed += Int(buffer.frameLength)
        }
        recognition = next
        return written - fed
    }

    /// Stops feeding the recognition and hands it back, and keeps the ring whole: its last result is still to come.
    func finish() -> WakeRecognition? {
        lock.lock()
        defer { lock.unlock() }
        defer { recognition = nil }
        return recognition
    }

    var sampleRate: Double {
        lock.lock()
        defer { lock.unlock() }
        return rate
    }

    /// The seconds of sound taken in after `position`.
    func seconds(since position: Int) -> Double {
        lock.lock()
        defer { lock.unlock() }
        return rate > 0 ? Double(written - position) / rate : 0
    }

    /// The recognition ended by itself while the gate is open: what it heard must not reach the next one twice.
    func detach() {
        lock.lock()
        defer { lock.unlock() }
        recognition = nil
        if bufferSeconds > 0 { ring.keep(newest: Int((Self.leadSeconds / bufferSeconds).rounded(.up))) }
    }

    /// Forgets everything and takes nothing in afterwards. Hands over only the held sound from `position` on, which is
    /// none without one: a word from before the phrase never leaves.
    @discardableResult
    func close(from position: Int? = nil) -> [AVAudioPCMBuffer] {
        lock.lock()
        defer { lock.unlock() }
        closed = true
        recognition = nil
        let held = ring.drain()
        guard let position else { return [] }
        var start = written - held.reduce(0) { $0 + Int($1.frameLength) }
        return held.compactMap { buffer in
            let skip = position - start
            start += Int(buffer.frameLength)
            if skip <= 0 { return buffer }
            return skip < Int(buffer.frameLength) ? Self.tail(of: buffer, after: skip) : nil
        }
    }

    private static func tail(of buffer: AVAudioPCMBuffer, after frames: Int) -> AVAudioPCMBuffer? {
        let count = Int(buffer.frameLength) - frames
        guard let tail = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: AVAudioFrameCount(count)) else {
            return nil
        }
        tail.frameLength = AVAudioFrameCount(count)
        let bytes = Int(buffer.format.streamDescription.pointee.mBytesPerFrame)
        let from = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
        let to = UnsafeMutableAudioBufferListPointer(tail.mutableAudioBufferList)
        for index in 0..<from.count {
            guard let source = from[index].mData, let target = to[index].mData else { return nil }
            memcpy(target, source + frames * bytes, count * bytes)
        }
        return tail
    }

    /// RMS of the first channel, full scale 1.
    static func rms(_ buffer: AVAudioPCMBuffer) -> Double {
        let count = vDSP_Length(buffer.frameLength)
        guard count > 0 else { return 0 }
        if let data = buffer.floatChannelData?[0] {
            var value: Float = 0
            vDSP_rmsqv(data, vDSP_Stride(buffer.stride), &value, count)
            return Double(value)
        }
        guard let data = buffer.int16ChannelData?[0] else { return 0 }
        var sum: Double = 0
        for index in 0..<Int(count) {
            let sample = Double(data[index * buffer.stride]) / Double(Int16.max)
            sum += sample * sample
        }
        return (sum / Double(count)).squareRoot()
    }
}
