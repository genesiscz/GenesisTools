import AppKit
import SwiftUI

/// The pictures of the pages in memory. The kit's cache reads and decodes them away from the main thread; this keeps the ones
/// on screen at hand, so that a card that comes back never shows an empty field first.
@MainActor @Observable
final class ClipsPictures {
    static let shared = ClipsPictures()
    /// Counts the jobs that ended. A job can draw a file again under its old name, so the pictures on screen look again.
    private(set) var turn = 0
    @ObservationIgnored private let ready = NSCache<NSString, CGImage>()
    @ObservationIgnored private var crowns: [String: CGFloat] = [:]

    private init() { ready.totalCostLimit = 160 << 20 }

    private static func key(_ path: String, _ pixels: CGFloat) -> NSString { "\(MediaThumbnailCache.bucket(forPixels: pixels)) \(path)" as NSString }

    /// The memory asks the file for its date, so a picture that is the same is not read again.
    func lookAgain() { turn += 1 }

    func now(_ path: String, _ pixels: CGFloat) -> CGImage? { ready.object(forKey: Self.key(path, pixels)) }

    /// Where a cut-out begins, 0...1 from its upper edge: the hat, the hair or the headphones.
    func crown(of image: CGImage, _ path: String) -> CGFloat {
        if let known = crowns[path] { return known }
        let span = HubPerf.begin("clips.pictures.crown", (path as NSString).lastPathComponent)
        defer { span.end() }
        let side = 128
        var alpha = [UInt8](repeating: 0, count: side * side)
        let isDrawn = alpha.withUnsafeMutableBytes { bytes in
            guard let context = CGContext(data: bytes.baseAddress, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.alphaOnly.rawValue) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: side, height: side))
            return true
        }
        // A few loose points of the mask are no hat.
        let row = isDrawn ? (0..<side).first { row in alpha[(row * side)..<((row + 1) * side)].count { $0 > 127 } >= 4 } : nil
        let found = CGFloat(row ?? 0) / CGFloat(side)
        crowns[path] = found
        return found
    }

    func load(_ path: String, _ pixels: CGFloat) async -> CGImage? {
        let span = HubPerf.begin("clips.pictures.load", (path as NSString).lastPathComponent, awaits: true)
        defer { span.end() }
        // A clip without a poster shows a frame of its own movie.
        let isMovie = ["mp4", "mov", "m4v"].contains((path as NSString).pathExtension.lowercased())
        guard case .ready(let picture) = await MediaThumbnailCache.shared.thumbnail(path: path, maxPixels: pixels, kind: isMovie ? .video : .image), !picture.isIcon else { return nil }
        ready.setObject(picture.image, forKey: Self.key(path, pixels), cost: picture.image.bytesPerRow * picture.image.height)
        return picture.image
    }
}

/// A picture from a file. Its place keeps the size that the page gave it, and a missing file shows what stands behind it.
struct ClipsPicture<Shown: View>: View {
    let path: String?
    let pixels: CGFloat
    @ViewBuilder let shown: (CGImage) -> Shown
    @State private var loaded: (path: String, image: CGImage)?

    private struct Look: Equatable {
        let path: String?
        let turn: Int
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.clipsPicture")
        ZStack {
            if let path, let image = loaded?.path == path ? loaded?.image : ClipsPictures.shared.now(path, pixels) { shown(image) } else { Color.clear }
        }
        // What is cut off still took clicks, so a picture takes none. The card or the row around it does.
        .allowsHitTesting(false)
        .task(id: Look(path: path, turn: ClipsPictures.shared.turn)) {
            guard let path, let image = await ClipsPictures.shared.load(path, pixels), !Task.isCancelled else { return }
            if ClipsPictures.shared.now(path, pixels) !== loaded?.image || loaded?.path != path { loaded = (path, image) }
        }
    }
}

extension ClipsPicture where Shown == AnyView {
    /// Fills its place and cuts what is over.
    init(filling path: String?, pixels: CGFloat) {
        self.init(path: path, pixels: pixels) { AnyView(FilledPicture(image: $0)) }
    }
}

/// A picture that fills its place and is never larger than it. A bare `contentMode: .fill` makes a wide picture as wide as it
/// likes, and then it takes the clicks of everything beside it (function check 3: a stage over the wall).
struct FilledPicture: View {
    let image: CGImage

    var body: some View {
        Color.clear.overlay { Image(decorative: image, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fill) }.clipped()
    }
}
