import AVFoundation
import SwiftUI

/// A movie that plays from its site, again and again. Nothing of it is written to the disk.
struct BrowseMovie: NSViewRepresentable {
    let url: URL
    var isMuted = true

    final class Surface: NSView {
        private let picture = AVPlayerLayer()
        private var looper: AVPlayerLooper?
        private var playing: URL?

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            layer?.masksToBounds = true
            picture.videoGravity = .resizeAspect
            layer?.addSublayer(picture)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError("made in code only") }

        func play(_ url: URL, muted: Bool) {
            picture.player?.isMuted = muted
            guard playing != url else { return }
            playing = url
            let player = AVQueuePlayer()
            player.isMuted = muted
            looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: url))
            picture.player = player
            player.play()
        }

        func stop() {
            playing = nil
            picture.player?.pause()
            picture.player = nil
            looper = nil
        }

        override func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            picture.frame = bounds
            CATransaction.commit()
        }
    }

    func makeNSView(context: Context) -> Surface { Surface() }

    func updateNSView(_ view: Surface, context: Context) { view.play(url, muted: isMuted) }

    static func dismantleNSView(_ view: Surface, coordinator: ()) { view.stop() }
}
