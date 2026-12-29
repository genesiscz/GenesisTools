import AVFoundation
import SwiftUI

/// Some words in a style on the blurred picture of this clip. Until the picture is drawn, the colours of the style say it.
struct StylePicture: View {
    let style: ClipsCaptions.Style
    let image: CGImage?
    let ground: CGImage?
    /// A plain colour in place of the picture, and words of the clip in place of the name.
    var tint = Color(white: 0.2)
    var words: String?

    var body: some View {
        let _ = RenderProbe.hit("clips.stylePicture")
        ZStack {
            tint
            if let ground {
                Color.clear.overlay { Image(decorative: ground, scale: 1).resizable().aspectRatio(contentMode: .fill).blur(radius: 9).brightness(-0.12) }.clipped()
            }
            if let image {
                Image(decorative: image, scale: 1).resizable().aspectRatio(contentMode: .fit).padding(2)
            } else {
                written.padding(.horizontal, 6)
            }
        }
        .accessibilityHidden(true)
    }

    private func color(_ id: String) -> Color? { (style.values[id] ?? nil)?.text.map(HexColor.color) }

    private var written: some View {
        let isBoxed = ((style.values["box"] ?? nil)?.text ?? "none") != "none"
        let words = words ?? style.title, shown = (style.values["capitals"] ?? nil)?.text == "all" ? words.uppercased() : words
        return Text(verbatim: shown).font(.system(size: self.words == nil ? 15 : 17, weight: .heavy, design: .rounded)).lineLimit(1).minimumScaleFactor(0.45)
            .foregroundStyle(color("color") ?? .white)
            .padding(.horizontal, isBoxed ? 6 : 0).padding(.vertical, isBoxed ? 2 : 0)
            .background(isBoxed ? color("box-color") ?? .black : .clear, in: RoundedRectangle(cornerRadius: 4))
            .shadow(color: .black.opacity(0.6), radius: isBoxed ? 0 : 1.5, y: 1)
    }
}

/// An upright movie that plays again and again without sound, cut to a wide strip around one height of its picture.
struct LoopingMovie: NSViewRepresentable {
    let url: URL
    /// 0...1 of the picture: the line of the captions.
    let middle: Double

    final class Surface: NSView {
        private let picture = AVPlayerLayer()
        private var looper: AVPlayerLooper?
        private var url: URL?
        var middle = 0.5 { didSet { needsLayout = true } }

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
            layer?.masksToBounds = true
            layer?.addSublayer(picture)
        }

        @available(*, unavailable) required init?(coder: NSCoder) { fatalError("not used") }

        func play(_ next: URL) {
            guard next != url else { return }
            url = next
            let player = AVQueuePlayer()
            player.isMuted = true
            looper = AVPlayerLooper(player: player, templateItem: AVPlayerItem(url: next))
            picture.player = player
            player.play()
        }

        func stop() {
            picture.player?.pause()
            picture.player = nil
            looper = nil
        }

        override func layout() {
            super.layout()
            let height = bounds.width / SourceParts.canvas
            // The layer counts from below.
            let y = min(0, max(bounds.height - height, bounds.midY - height * (1 - middle)))
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            picture.frame = CGRect(x: 0, y: y, width: bounds.width, height: height)
            CATransaction.commit()
        }
    }

    func makeNSView(context: Context) -> Surface { Surface() }

    func updateNSView(_ view: Surface, context: Context) {
        view.middle = middle
        view.play(url)
    }

    static func dismantleNSView(_ view: Surface, coordinator: ()) { view.stop() }
}
