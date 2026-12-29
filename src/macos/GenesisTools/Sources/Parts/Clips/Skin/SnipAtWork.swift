import AppKit
import SwiftUI

/// Snip while he cuts. The blades are layers that the window server turns, because a SwiftUI animation that repeats lays the
/// window out again for every frame. It is only made while he works and somebody looks; else the drawing `Snip` stands there.
struct SnipAtWork: NSViewRepresentable {
    let size: CGFloat

    func makeNSView(context: Context) -> SnipLayers { SnipLayers(size: size) }
    func updateNSView(_ view: SnipLayers, context: Context) {}
    func sizeThatFits(_ proposal: ProposedViewSize, nsView: SnipLayers, context: Context) -> CGSize? { CGSize(width: size, height: size * 1.25) }

    final class SnipLayers: NSView {
        private let far = CAShapeLayer()
        private let near = CAShapeLayer()

        init(size: CGFloat) {
            super.init(frame: NSRect(x: 0, y: 0, width: size, height: size * 1.25))
            wantsLayer = true
            layer?.masksToBounds = false
            let scale = size / SnipDrawing.field.width, dark = NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let all = CALayer()
            all.isGeometryFlipped = true
            all.frame = bounds
            all.setAffineTransform(CGAffineTransform(scaleX: scale, y: scale))
            all.anchorPoint = .zero
            all.position = .zero
            all.bounds = CGRect(origin: .zero, size: SnipDrawing.field)
            for (blade, path, steel) in [(far, SnipDrawing.farBlade, SnipDrawing.steel), (near, SnipDrawing.nearBlade, SnipDrawing.shine)] {
                // The blade turns around the screw, so that is its place and its anchor.
                blade.bounds = CGRect(origin: .zero, size: SnipDrawing.field)
                blade.anchorPoint = CGPoint(x: SnipDrawing.pivot.x / SnipDrawing.field.width, y: SnipDrawing.pivot.y / SnipDrawing.field.height)
                blade.position = SnipDrawing.pivot
                blade.path = path.cgPath
                blade.fillColor = (dark ? steel.dark : steel.light).nsColor.cgColor
                all.addSublayer(blade)
            }
            let orange = NSColor(srgbRed: 1, green: 0.353, blue: 0.212, alpha: 1).cgColor, ink = NSColor(white: 0.067, alpha: 1).cgColor
            add(SnipDrawing.bridge, orange, to: all)
            for x in SnipDrawing.eyes {
                add(.disc(x, 32, 25), orange, to: all)
                add(.disc(x, 32, 16.5), NSColor.white.cgColor, to: all)
                add(.disc(x, 39, 8.2), ink, to: all)
                add(.disc(x + 3, 35.6, 2.6), NSColor.white.cgColor, to: all)
            }
            add(.disc(52, 75, 5), ink, to: all)
            layer?.addSublayer(all)
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { fatalError("made in code only") }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            guard window != nil else { return }
            cut(far, 1)
            cut(near, -1)
        }

        private func add(_ path: Path, _ color: CGColor, to parent: CALayer) {
            let shape = CAShapeLayer()
            shape.path = path.cgPath
            shape.fillColor = color
            parent.addSublayer(shape)
        }

        /// Open, shut, open: one cut in 1.2 s with a short rest, like a hand that cuts paper.
        private func cut(_ blade: CAShapeLayer, _ side: Double) {
            let turn = CAKeyframeAnimation(keyPath: "transform.rotation.z")
            turn.values = [24, 3, 24, 24].map { $0 * side * .pi / 180 }
            turn.keyTimes = [0, 0.32, 0.72, 1]
            turn.timingFunctions = [.init(name: .easeIn), .init(name: .easeOut), .init(name: .linear)]
            turn.duration = ClipsMotion.cutSeconds
            turn.repeatCount = .infinity
            blade.add(turn, forKey: "cut")
        }
    }
}
