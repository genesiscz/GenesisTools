import AVFoundation
import Foundation

/// A fixed-size ring of tap buffers, safe to write from the audio thread. The pre-roll and the wake word hold their
/// short history in it: nothing older than the capacity exists anywhere.
///
/// A plain array with `removeFirst()` would allocate on every tap callback, which must not happen on the render thread.
final class AudioRing: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [AVAudioPCMBuffer?] = []
    private var next = 0
    private var filled = 0

    func configure(capacity: Int) {
        lock.lock()
        storage = Array(repeating: nil, count: max(1, capacity))
        next = 0
        filled = 0
        lock.unlock()
    }

    var isConfigured: Bool {
        lock.lock()
        defer { lock.unlock() }
        return !storage.isEmpty
    }

    func append(_ buffer: AVAudioPCMBuffer) {
        lock.lock()
        defer { lock.unlock() }
        guard !storage.isEmpty else { return }
        storage[next] = buffer
        next = (next + 1) % storage.count
        filled = min(filled + 1, storage.count)
    }

    /// Oldest first; the ring keeps them.
    func snapshot() -> [AVAudioPCMBuffer] {
        lock.lock()
        defer { lock.unlock() }
        return ordered()
    }

    /// Forgets all but the newest `count` buffers.
    func keep(newest count: Int) {
        lock.lock()
        defer { lock.unlock() }
        guard filled > count else { return }
        let dropped = filled - max(0, count)
        let start = (next - filled + storage.count) % storage.count
        for index in 0..<dropped { storage[(start + index) % storage.count] = nil }
        filled -= dropped
    }

    /// Oldest first, then reset.
    func drain() -> [AVAudioPCMBuffer] {
        lock.lock()
        defer { lock.unlock() }
        let all = ordered()
        storage = Array(repeating: nil, count: storage.count)
        next = 0
        filled = 0
        return all
    }

    private func ordered() -> [AVAudioPCMBuffer] {
        guard filled > 0 else { return [] }
        let start = (next - filled + storage.count) % storage.count
        return (0..<filled).compactMap { storage[(start + $0) % storage.count] }
    }
}
