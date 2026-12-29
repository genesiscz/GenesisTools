import AVFoundation
import SwiftUI

/// The movie. A new player comes in under a layer of its own, and the old picture goes when the first frame is there, so
/// that a change of the movie never shows black.
public struct PlayerSurface: NSViewRepresentable {
    let player: AVPlayer
    let ground: Color
    let isUp: (AVPlayer) -> Void

    /// `ground` shows where the movie does not reach; `isUp` hears when a player that took over shows its first frame.
    public init(_ player: AVPlayer, ground: Color = .black, isUp: @escaping (AVPlayer) -> Void = { _ in }) {
        self.player = player
        self.ground = ground
        self.isUp = isUp
    }

    public final class Surface: NSView {
        var isUp: (AVPlayer) -> Void = { _ in }
        var ground: CGColor? {
            didSet {
                guard ground != oldValue else { return }
                CATransaction.begin()
                CATransaction.setDisableActions(true)
                shown?.backgroundColor = ground
                coming?.backgroundColor = ground
                CATransaction.commit()
            }
        }
        private var shown: AVPlayerLayer?
        private var coming: AVPlayerLayer?
        private var watch: NSKeyValueObservation?

        func show(_ player: AVPlayer) {
            guard (coming ?? shown)?.player !== player else { return }
            coming?.removeFromSuperlayer()
            let next = AVPlayerLayer(player: player)
            next.videoGravity = .resizeAspect
            next.backgroundColor = ground
            next.frame = bounds
            guard let below = shown else {
                layer?.addSublayer(next)
                shown = next
                return
            }
            // Under the shown one: its ground would cover the old picture until the new one is there, and a movie
            // without a picture never is.
            layer?.insertSublayer(next, below: below)
            coming = next
            watch = next.observe(\.isReadyForDisplay, options: [.initial, .new]) { [weak self] layer, _ in
                guard layer.isReadyForDisplay else { return }
                DispatchQueue.main.async { MainActor.assumeIsolated { self?.arrived(layer) } }
            }
        }

        private func arrived(_ layer: AVPlayerLayer) {
            guard coming === layer else { return }
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            shown?.removeFromSuperlayer()
            CATransaction.commit()
            shown = layer
            coming = nil
            if let player = layer.player { isUp(player) }
        }

        override public func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            shown?.frame = bounds
            coming?.frame = bounds
            CATransaction.commit()
        }
    }

    public func makeNSView(context: Context) -> Surface {
        let view = Surface()
        view.wantsLayer = true
        updateNSView(view, context: context)
        return view
    }

    public func updateNSView(_ view: Surface, context: Context) {
        view.isUp = isUp
        view.ground = NSColor(ground).cgColor
        view.show(player)
    }
}
