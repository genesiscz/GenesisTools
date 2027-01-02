import AVFoundation
import SwiftUI

/// Two seconds of a clip on its card, again and again and without sound, while the pointer rests on it. There is one at a
/// time, because there is one pointer, and it is gone with it.
struct HoverMovie: NSViewRepresentable {
    static let seconds = 2.0
    /// How often they play for a pointer that does not leave.
    static let rounds = 5.0
    /// So many play now, for the measurement: it must be one or none.
    @MainActor private(set) static var running = 0
    /// The lower part of a finished clip, where the game stands in the usual layout.
    static let game = 0.34...1.0

    let url: URL
    let from: Double
    /// Which part of the height of the movie stands in the middle of its place. All of it begins at the upper edge.
    var part: ClosedRange<Double>?

    final class Surface: NSView {
        private let picture = AVPlayerLayer()
        private var looper: AVPlayerLooper?
        private var playing: URL?
        var part: ClosedRange<Double>? { didSet { needsLayout = true } }

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            layer?.masksToBounds = true
            picture.videoGravity = .resizeAspectFill
            layer?.addSublayer(picture)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError("made in code only") }

        func play(_ url: URL, from: Double) {
            guard playing != url else { return }
            if playing == nil { HoverMovie.running += 1 }
            playing = url
            let player = AVQueuePlayer()
            player.isMuted = true
            // A clip that ends within the two seconds plays what is left of it.
            let range = CMTimeRange(start: CMTime(seconds: max(0, from), preferredTimescale: 600), duration: CMTime(seconds: HoverMovie.seconds, preferredTimescale: 600))
            looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: url), timeRange: range)
            picture.player = player
            player.play()
        }

        func stop() {
            if playing != nil { HoverMovie.running -= 1 }
            playing = nil
            picture.player?.pause()
            picture.player = nil
            looper = nil
        }

        override func layout() {
            super.layout()
            // The movie is 9:16 and fills the width. The layer counts from below.
            let height = bounds.width * 16 / 9, middle = part.map { ($0.lowerBound + $0.upperBound) / 2 }
            let y = middle.map { bounds.midY - height * (1 - $0) } ?? bounds.height - height
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            picture.frame = CGRect(x: 0, y: min(0, max(bounds.height - height, y)), width: bounds.width, height: max(height, bounds.height))
            CATransaction.commit()
        }
    }

    func makeNSView(context: Context) -> Surface { Surface() }

    func updateNSView(_ view: Surface, context: Context) {
        view.part = part
        view.play(url, from: from)
    }

    static func dismantleNSView(_ view: Surface, coordinator: ()) { view.stop() }
}

extension ClipCard {
    /// The second that shows best what it is about: a little before its strongest reason, else before the first thing that
    /// happens in it, else its first third.
    var bestSecond: Double {
        let own = why.filter { $0.reason != .viewers && $0.toSec > $0.fromSec && $0.toSec <= stageSec + 1 }.max { $0.score * $0.weight < $1.score * $1.weight }?.fromSec
        return min(max(0, stageSec - HoverMovie.seconds), max(0, (own ?? hillMarks.first?.fromSec ?? stageSec / 3) - 0.4))
    }
}
