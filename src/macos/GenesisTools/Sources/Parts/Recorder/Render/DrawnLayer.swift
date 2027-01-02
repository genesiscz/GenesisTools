import CoreImage
import Foundation
import GenesisKitEditing

/// A drawing as a layer: its file is read once, and each frame asks for the picture of its moment.
final class DrawnLayer: @unchecked Sendable {
    /// What a drawing has to know of a frame beside its time.
    struct Moment {
        var clip: (share: Double, seconds: Double)?
        /// Puts a point of the movie's picture on the canvas, both as shares from the top left.
        var onCanvas: ((CGPoint) -> CGPoint)?
    }

    private let lock = NSLock()
    private let painter: DrawingPainter

    init(_ url: URL) throws {
        painter = DrawingPainter(try JSONDecoder().decode(Drawing.self, from: Data(contentsOf: url)))
    }

    /// As large as the canvas, and clear where nothing is drawn.
    func picture(at us: Int64, canvas: CGSize, moment: Moment) -> CIImage? {
        lock.lock()
        defer { lock.unlock() }
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let context = CGContext(data: nil, width: Int(canvas.width.rounded()), height: Int(canvas.height.rounded()), bitsPerComponent: 8,
                                      bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        painter.draw(in: context, size: canvas, at: .init(us: us, clip: moment.clip), place: moment.onCanvas.map { place in
            { point in
                let at = place(point)
                return CGPoint(x: at.x * canvas.width, y: at.y * canvas.height)
            }
        })
        return context.makeImage().map { CIImage(cgImage: $0) }
    }
}
