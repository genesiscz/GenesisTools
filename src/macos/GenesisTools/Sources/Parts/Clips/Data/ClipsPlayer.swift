import AVFoundation
import Observation

/// The player of the window: a recording from its web address, or a clip's file. A recording is never loaded as a
/// whole; the site sends the seconds that play.
@MainActor
@Observable
final class ClipsPlayer {
    enum Status: Equatable {
        case empty
        case loading
        case ready
        /// It cannot play here: why, and the page that can show it.
        case unavailable(String, page: URL?)
    }

    static let speeds: [Float] = [0.5, 1, 1.5, 2]
    /// "2×", "1.5×"
    static func words(of speed: Float) -> String { "\(speed.formatted(.number.precision(.fractionLength(0...2)).locale(Locale(identifier: "en_US"))))×" }
    private static let mutedKey = "clips.player.muted"

    /// The open edit of a clip, drawn live. While it is here, it plays and this player rests: every place of the window that
    /// plays, stops or asks for the second goes on as before.
    private(set) var desk: (any EditorDesk)?
    private var ownStatus = Status.empty
    private var plays = false
    private var at = 0.0

    private(set) var status: Status {
        get { desk == nil ? ownStatus : .ready }
        set { ownStatus = newValue }
    }
    private(set) var isPlaying: Bool {
        get { desk?.isPlaying ?? plays }
        set { plays = newValue }
    }
    /// The second on screen. Only the clock and the timeline read it, so a playing recording redraws nothing else.
    private(set) var second: Double {
        get { desk.map { Double($0.sourceUs(atOut: $0.clock.outUs)) / 1_000_000 } ?? at }
        set { at = newValue }
    }
    var speed: Float = 1 {
        didSet {
            desk?.rate = speed
            if plays { av.rate = speed }
            followTwin(playing: plays)
        }
    }
    var muted: Bool {
        didSet {
            desk?.isMuted = muted || silent
            av.isMuted = muted || silent
            standby?.av.isMuted = muted || silent
            defaults.set(muted, forKey: Self.mutedKey)
        }
    }

    /// The player on screen. A step to the prepared moment puts the waiting one here.
    private(set) var av = AVPlayer()
    /// The picture before is still on screen while a new movie loads, so nothing blinks.
    private(set) var holdsPicture = false
    /// The first frame of a new movie took the place of the old one.
    @ObservationIgnored var onPicture: () -> Void = {}
    /// The size of the picture in pixels, as it shows.
    private(set) var pictureSize = CGSize.zero
    @ObservationIgnored private var standby: (av: AVPlayer, second: Double)?
    /// A second movie of the same clip that runs along without sound, for "With" and "Without".
    @ObservationIgnored private var twin: (av: AVPlayer, spans: [ClipsSpan])?
    private(set) var hasTwin = false
    /// The moment to prepare as soon as the recording itself is ready.
    @ObservationIgnored private var next: Double?
    @ObservationIgnored private var address: URL?
    @ObservationIgnored private let defaults: UserDefaults
    /// A picture of the window makes no sound and keeps no setting.
    @ObservationIgnored let silent: Bool
    @ObservationIgnored private var ticks: Any?
    @ObservationIgnored private var watches: [NSKeyValueObservation] = []
    @ObservationIgnored private var page: URL?
    @ObservationIgnored private var seeks = 0
    /// How the seconds of a rendered edit lie in the clip; empty when the player shows the source itself.
    @ObservationIgnored private var spans: [ClipsSpan] = []
    @ObservationIgnored private var repeats = false
    /// What was taken out of the clip. The source itself still has it, so the player goes over it; a rendered edit has none.
    @ObservationIgnored var gaps: [ClosedRange<Double>] = []
    @ObservationIgnored private var ending: (any NSObjectProtocol)?

    init(defaults: UserDefaults = .standard, silent: Bool = false) {
        self.defaults = defaults
        self.silent = silent
        muted = defaults.bool(forKey: Self.mutedKey)
        watch()
    }

    /// Gives the picture to the live edit, or takes it back. The second stays, and nothing plays on by itself.
    func put(desk next: (any EditorDesk)?) {
        guard next !== desk else { return }
        let second = second
        pause()
        desk = next
        next?.isMuted = muted || silent
        next?.rate = speed
        seek(second)
    }

    /// Follows the clock and the state of the player on screen.
    private func watch() {
        av.isMuted = muted || silent
        av.automaticallyWaitsToMinimizeStalling = true
        ticks = av.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 10), queue: .main) { [weak self] time in
            MainActor.assumeIsolated {
                guard let self, self.seeks == 0, time.isNumeric, self.av.currentItem != nil else { return }
                if self.plays, self.spans.isEmpty, let gap = self.gaps.first(where: { $0.lowerBound <= time.seconds && time.seconds < $0.upperBound - 0.05 }) { return self.seek(gap.upperBound) }
                self.second = Self.sourceSecond(time.seconds, in: self.spans)
                self.followTwin(playing: self.plays)
            }
        }
        watches = [av.observe(\.timeControlStatus) { [weak self] player, _ in
            let playing = player.timeControlStatus != .paused
            DispatchQueue.main.async { MainActor.assumeIsolated { if self?.av === player { self?.plays = playing } } }
        }]
    }

    // MARK: The next moment

    /// Keeps a second player waiting at a moment of the same recording, so that a step to it plays at once. A file needs
    /// none: it answers a seek in a few milliseconds.
    func prepare(_ second: Double) {
        next = second
        guard let address, !address.isFileURL, spans.isEmpty, status == .ready else { return }
        let waiting = standby?.av ?? AVPlayer(playerItem: Self.item(AVURLAsset(url: address)))
        waiting.isMuted = muted || silent
        standby = (waiting, second)
        next = nil
        waiting.seek(to: CMTime(seconds: second, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: CMTime(value: 1, timescale: 5))
    }

    /// Puts the waiting player on screen when it stands at this moment. The other one waits from now on.
    private func takeStandby(at second: Double) -> Bool {
        guard let waiting = standby, abs(waiting.second - second) < 0.05, let item = waiting.av.currentItem, item.status == .readyToPlay else { return false }
        let goesOn = plays, old = av
        put(waiting.av)
        standby = (old, -1)
        follow(item)
        self.second = second
        plays = goesOn
        if goesOn { play() }
        return true
    }

    /// Puts another player on screen. The surface keeps the last picture of the old one until this one has a frame.
    private func put(_ next: AVPlayer) {
        if let ticks { av.removeTimeObserver(ticks) }
        av.pause()
        av = next
        watch()
    }

    /// The surface shows a frame of this player.
    func pictureIsUp(_ shown: AVPlayer) {
        guard shown === av else { return }
        holdsPicture = false
        onPicture()
    }

    // MARK: The second movie

    func attachTwin(_ url: URL, spans: [ClipsSpan]) {
        dropTwin()
        let other = AVPlayer(playerItem: Self.item(AVURLAsset(url: url)))
        other.isMuted = true
        twin = (other, spans)
        hasTwin = true
        followTwin(playing: plays, isForced: true)
    }

    func dropTwin() {
        twin?.av.pause()
        twin?.av.replaceCurrentItem(with: nil)
        twin = nil
        if hasTwin { hasTwin = false }
    }

    /// The hidden movie stays at the second of the shown one. Only a drift that can be seen moves it.
    private func followTwin(playing: Bool, isForced: Bool = false) {
        guard let twin else { return }
        let target = Self.playedSecond(second, in: twin.spans)
        if isForced || abs(twin.av.currentTime().seconds - target) > 0.2 {
            twin.av.seek(to: CMTime(seconds: target, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
        }
        if playing {
            if twin.av.rate != speed { twin.av.playImmediately(atRate: speed) }
        } else if twin.av.rate != 0 {
            twin.av.pause()
        }
    }

    /// The hidden movie comes on screen with its sound, and the shown one runs on hidden and silent.
    func swapTwin() {
        guard let other = twin else { return }
        let playing = plays, now = second, old = av
        if let ticks { old.removeTimeObserver(ticks) }
        old.isMuted = true
        twin = (old, spans)
        av = other.av
        spans = other.spans
        watch()
        if let item = av.currentItem {
            follow(item)
            // A sentence about a file that is gone has to look for this one.
            address = (item.asset as? AVURLAsset)?.url ?? address
            // The watch says nothing of a failure that happened while the movie was hidden.
            if item.status == .failed {
                itemChanged(item, .failed, item.error?.localizedDescription)
                return
            }
            status = item.status == .readyToPlay ? .ready : .loading
        }
        second = now
        let target = Self.playedSecond(now, in: spans)
        if abs(av.currentTime().seconds - target) > 0.1 { av.seek(to: CMTime(seconds: target, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) }
        if playing { av.playImmediately(atRate: speed) } else { av.pause() }
        plays = playing
    }

    private func dropStandby() {
        standby?.av.replaceCurrentItem(with: nil)
        standby = nil
        next = nil
    }

    private static func item(_ movie: AVAsset) -> AVPlayerItem {
        let item = AVPlayerItem(asset: movie)
        // Spikes are watched a few seconds at a time, so a long buffer of each would only cost the network.
        item.preferredForwardBufferDuration = 8
        return item
    }

    // MARK: Loading

    func clear() {
        dropStandby()
        dropTwin()
        address = nil
        holdsPicture = false
        av.replaceCurrentItem(with: nil)
        spans = []
        status = .empty
        second = 0
    }

    func waiting() {
        clear()
        status = .loading
    }

    /// The playhead stays where the person put it: the pages beside the picture read it, and "Try again" starts there.
    func fail(_ sentence: String, page: URL?) {
        let held = second
        clear()
        second = held
        status = .unavailable(sentence, page: page)
    }

    /// The second of the clip that a second of the edit shows; the edit's own second without spans.
    static func sourceSecond(_ played: Double, in spans: [ClipsSpan]) -> Double {
        guard let span = spans.last(where: { $0.atSec <= played + 0.0005 }) ?? spans.first else { return played }
        return min(span.toSec, span.fromSec + max(0, played - span.atSec) * span.speed)
    }

    /// Where the edit first shows a second of the clip, else the nearest one it has.
    static func playedSecond(_ source: Double, in spans: [ClipsSpan]) -> Double {
        guard !spans.isEmpty else { return source }
        let span = spans.first { $0.fromSec <= source && source <= $0.toSec }
            ?? spans.min { min(abs($0.fromSec - source), abs($0.toSec - source)) < min(abs($1.fromSec - source), abs($1.toSec - source)) }
        guard let span else { return source }
        return span.atSec + (min(span.toSec, max(span.fromSec, source)) - span.fromSec) / max(0.01, span.speed)
    }

    /// Loads an address and stands at `start` (a second of the clip); it plays when the reader says so.
    func load(_ url: URL, page: URL?, start: Double = 0, spans: [ClipsSpan] = [], repeats: Bool = false) {
        dropStandby()
        dropTwin()
        address = url
        self.page = page
        self.spans = spans
        self.repeats = repeats
        let holds = url.isFileURL && (status == .ready || holdsPicture)
        status = .loading
        let item = Self.item(AVURLAsset(url: url))
        if holds {
            put(AVPlayer(playerItem: item))
            isPlaying = false
            holdsPicture = true
        } else {
            av.replaceCurrentItem(with: item)
        }
        follow(item)
        seek(start)
        if url.isFileURL { fillHoles(of: item) }
    }

    /// A file that lost parts of its sound plays them packed, so it changes places with one that has silence there. To
    /// look takes some milliseconds, and a whole file goes on as it is.
    private func fillHoles(of item: AVPlayerItem) {
        let movie = item.asset
        Task { [weak self] in
            guard let filled = try? await SoundHoles.filled(movie), filled !== movie, let self, self.av.currentItem === item else { return }
            let plays = self.av.rate != 0, better = Self.item(filled)
            self.av.replaceCurrentItem(with: better)
            self.follow(better)
            self.seek(self.second)
            if plays { self.play() }
        }
    }

    /// Hears when the item is ready, failed or at its end.
    private func follow(_ item: AVPlayerItem) {
        let watch = item.observe(\.status) { [weak self] item, _ in
            let state = item.status, words = item.error?.localizedDescription
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.itemChanged(item, state, words) } }
        }
        itemWatch = watch
        if let ending { NotificationCenter.default.removeObserver(ending) }
        ending = NotificationCenter.default.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.repeats, let first = self.spans.first else { return }
                self.seek(first.fromSec)
                self.play()
            }
        }
    }

    @ObservationIgnored private var itemWatch: NSKeyValueObservation?

    private func itemChanged(_ item: AVPlayerItem, _ state: AVPlayerItem.Status, _ words: String?) {
        guard item === av.currentItem else { return }
        switch state {
        case .readyToPlay:
            status = .ready
            pictureSize = item.presentationSize
            if let next { prepare(next) }
        case .failed:
            HubPerf.log("clips.player: \(address?.lastPathComponent ?? "") does not play: \(words ?? "no reason")")
            let isGone = address.map { $0.isFileURL && !FileManager.default.fileExists(atPath: $0.path) } ?? false
            fail(isGone ? "This movie is not on this Mac any more." : address?.isFileURL == true ? "This movie does not play. Its file is broken." : "This recording does not play here.", page: page)
        default: break
        }
    }

    func seek(_ to: Double) {
        if let desk {
            // A second that was cut out shows the next one that plays, as the timeline does.
            var us = Int64(max(0, to) * 1_000_000)
            if let gap = gaps.first(where: { $0.contains(to) && to < $0.upperBound }) { us = Int64(gap.upperBound * 1_000_000) }
            at = to
            return desk.seek(outUs: desk.outUs(ofSource: us) ?? (us <= desk.sourceUs(atOut: 0) ? 0 : desk.durationUs))
        }
        if takeStandby(at: to) { return }
        let played = Self.playedSecond(max(0, to), in: spans)
        second = Self.sourceSecond(played, in: spans)
        followTwin(playing: plays, isForced: true)
        guard av.currentItem != nil else { return }
        seeks += 1
        av.seek(to: CMTime(seconds: played, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: CMTime(value: 1, timescale: 5)) { [weak self] _ in
            DispatchQueue.main.async { MainActor.assumeIsolated { self?.seeks -= 1 } }
        }
    }

    func play() {
        if let desk {
            if desk.clock.outUs >= desk.durationUs - 50_000 { desk.seek(outUs: 0) }
            return desk.play()
        }
        guard let item = av.currentItem else { return }
        // At its end a movie has nothing left to play, so it starts again.
        let now = seeks == 0 ? av.currentTime().seconds : Self.playedSecond(second, in: spans)
        if item.duration.isNumeric, now >= item.duration.seconds - 0.05 { seek(spans.first?.fromSec ?? 0) }
        av.playImmediately(atRate: speed)
        followTwin(playing: true)
    }

    func pause() {
        desk?.pause()
        av.pause()
        followTwin(playing: false)
    }
    func toggle() {
        HubMainBusy.measure("clips.player.toggle")
        isPlaying ? pause() : play()
    }
    func skip(_ seconds: Double) { seek(second + seconds) }

    /// The key L: plays, then each press goes one speed up.
    func faster() {
        guard isPlaying else {
            speed = 1
            return play()
        }
        speed = Self.speeds.first { $0 > speed } ?? speed
    }

    /// The key J: one speed down to normal, then ten seconds back.
    func slower() {
        if isPlaying, speed > 1 {
            speed = Self.speeds.last { $0 < speed } ?? 1
        } else {
            skip(-10)
        }
    }
}
