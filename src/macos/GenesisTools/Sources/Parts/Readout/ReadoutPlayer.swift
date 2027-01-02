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
    /// Where a moment that plays alone ends.
    @ObservationIgnored private var until: Double?

    var outUs: Int64 { Int64(second * 1_000_000) }

    init() {
        ticks = av.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 20), queue: .main) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.isPlaying, !self.isSeeking, time.isNumeric else { return }
                self.second = time.seconds
                if let end = self.until, time.seconds >= end { return self.pause() }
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
        pause()
        file = next
        (second, wanted, isSeeking) = (start, nil, false)
        av.replaceCurrentItem(with: next.map { AVPlayerItem(url: $0) })
        if next != nil, start > 0 { seek(start) }
    }

    func toggle() { isPlaying ? pause() : play() }
    func pause() {
        until = nil
        av.pause()
    }

    /// On to the end of the movie, or only to the end of a moment.
    func play(until end: Double? = nil) {
        guard file != nil else { return }
        until = end
        if let end = av.currentItem?.duration, end.isNumeric, second >= end.seconds - 0.05 { seek(0) }
        av.play()
    }

    func seek(_ to: Double) {
        (second, until) = (max(0, to), nil)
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
