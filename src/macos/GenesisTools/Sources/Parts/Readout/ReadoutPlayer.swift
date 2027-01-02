import AVFoundation
import Observation

/// The movie of the window. The lanes, the playhead and the clock read `second`; nothing else does, so a playing movie draws
/// only these again.
@MainActor
@Observable
final class ReadoutPlayer: TimelineClock {
    private(set) var av = AVPlayer()
    private(set) var second = 0.0
    private(set) var isPlaying = false
    /// The file that plays; nil: none.
    private(set) var file: URL?
    /// Hears each tick of a playing movie.
    @ObservationIgnored var onTick: (Double) -> Void = { _ in }
    @ObservationIgnored private var ticks: Any?
    @ObservationIgnored private var watch: NSKeyValueObservation?
    /// A drag asks for many places. One seek runs at a time, and the last place asked for is the next one.
    @ObservationIgnored private var wanted: Double?
    @ObservationIgnored private var isSeeking = false

    var outUs: Int64 { Int64(second * 1_000_000) }

    init() {
        ticks = av.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 20), queue: .main) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.isPlaying, !self.isSeeking, time.isNumeric else { return }
                self.second = time.seconds
                self.onTick(time.seconds)
            }
        }
        watch = av.observe(\.timeControlStatus) { [weak self] player, _ in
            let plays = player.timeControlStatus != .paused
            DispatchQueue.main.async { MainActor.assumeIsolated { if self?.isPlaying != plays { self?.isPlaying = plays } } }
        }
    }

    func open(_ next: URL?, at start: Double = 0) {
        guard next != file else { return }
        av.pause()
        file = next
        (second, wanted, isSeeking) = (start, nil, false)
        av.replaceCurrentItem(with: next.map { AVPlayerItem(url: $0) })
        if next != nil, start > 0 { seek(start) }
    }

    func toggle() { isPlaying ? av.pause() : play() }
    func pause() { av.pause() }

    func play() {
        guard file != nil else { return }
        if let end = av.currentItem?.duration, end.isNumeric, second >= end.seconds - 0.05 { seek(0) }
        av.play()
    }

    func seek(_ to: Double) {
        second = max(0, to)
        guard file != nil else { return }
        wanted = second
        if !isSeeking { chase() }
    }

    private func chase() {
        guard let to = wanted else { return isSeeking = false }
        (wanted, isSeeking) = (nil, true)
        let item = av.currentItem
        av.seek(to: CMTime(seconds: to, preferredTimescale: 60_000), toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { if self?.av.currentItem === item { self?.chase() } } }
        }
    }
}
