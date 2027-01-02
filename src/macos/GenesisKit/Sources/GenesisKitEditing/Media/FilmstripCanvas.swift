import GenesisKitBase
import SwiftUI

public extension Filmstrip {
    /// One picture of a strip and where it stands.
    struct Place {
        public let image: CGImage
        public let frame: CGRect
    }

    /// The pictures of a source span, side by side over `size`, each the frame nearest the middle of its place. Only
    /// the ones inside `window` (nil: all of them). `FilmstripCanvas` draws them, and so can an `NSView`.
    func places(of span: Range<Int64>, size: CGSize, window: ClosedRange<CGFloat>? = nil) -> [Place] {
        guard size.width > 0, size.height > 0 else { return [] }
        let frame = tiles.first.map { CGSize(width: $0.image.width, height: $0.image.height) }
        let width = FilmstripCanvas.tileWidth(height: size.height, frame: frame)
        let count = max(1, Int((size.width / width).rounded(.up)))
        // A window beside the strip has its ends the wrong way round, which a range does not take.
        let first = window.map { max(0, Int($0.lowerBound / width)) } ?? 0
        let end = window.map { min(count, max(0, Int($0.upperBound / width) + 1)) } ?? count
        guard first < end else { return [] }
        return (first..<end).compactMap { index in
            let x = CGFloat(index) * width
            let share = Double(min(size.width, x + width / 2)) / Double(max(1, size.width))
            let sourceUs = span.lowerBound + Int64(Double(span.upperBound - span.lowerBound) * share)
            return tile(atSource: sourceUs).map { Place(image: $0.image, frame: CGRect(x: x, y: 0, width: width, height: size.height)) }
        }
    }
}

/// The pictures of one source span, side by side at the lane's height.
public struct FilmstripCanvas: View {
    let filmstrip: Filmstrip
    let span: Range<Int64>
    @Environment(\.editorSkin) private var skin

    public init(filmstrip: Filmstrip, span: Range<Int64>) {
        self.filmstrip = filmstrip
        self.span = span
    }

    public var body: some View {
        let _ = RenderProbe.hit("kit.filmstripCanvas")
        Canvas { context, size in
            context.fill(Path(CGRect(origin: .zero, size: size)), with: .color(skin.colors.lane))
            for place in filmstrip.places(of: span, size: size) {
                context.draw(Image(decorative: place.image, scale: 1), in: place.frame)
            }
        }
    }

    /// A tile is as wide as the movie's frame at the lane's height, so a portrait phone recording keeps its shape
    /// instead of being stretched into a 16:10 tile. Before any tile exists, 16:10.
    public nonisolated static func tileWidth(height: CGFloat, frame: CGSize?) -> CGFloat {
        guard let frame, frame.width > 0, frame.height > 0 else { return height * 16 / 10 }
        return max(4, height * frame.width / frame.height)
    }
}
