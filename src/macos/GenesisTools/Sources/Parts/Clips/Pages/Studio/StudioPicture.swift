import CoreImage
import SwiftUI
import Vision

/// Cuts the thing out of the picture of a sentence, so that it steps out of its card as a streamer does. The Mac does it
/// (15 ms for one picture), and each picture is cut once.
actor StudioCutter {
    struct Cut: @unchecked Sendable {
        let image: CGImage
        /// False: nothing stands out in it, so the whole picture fills the card.
        let isCutOut: Bool
    }

    static let shared = StudioCutter()
    private var known: [String: Cut] = [:]
    private var order: [String] = []
    private let context = CIContext(options: [.cacheIntermediates: false])

    func cut(_ path: String) async -> Cut? {
        if let cut = known[path] { return cut }
        guard case .ready(let picture) = await MediaThumbnailCache.shared.thumbnail(path: path, maxPixels: 720, kind: .image), !picture.isIcon else { return nil }
        let cut = HubPerf.measure("clips.studio.cutout", URL(fileURLWithPath: path).lastPathComponent) { lift(picture.image) }.map { Cut(image: $0, isCutOut: true) } ?? Cut(image: picture.image, isCutOut: false)
        known[path] = cut
        order.append(path)
        if order.count > 120 { known[order.removeFirst()] = nil }
        return cut
    }

    private func lift(_ image: CGImage) -> CGImage? {
        let handler = VNImageRequestHandler(cgImage: image), request = VNGenerateForegroundInstanceMaskRequest()
        guard (try? handler.perform([request])) != nil, let found = request.results?.first,
              let buffer = try? found.generateMaskedImage(ofInstances: found.allInstances, from: handler, croppedToInstancesExtent: true) else { return nil }
        let cut = CIImage(cvPixelBuffer: buffer), share = cut.extent.width * cut.extent.height / CGFloat(max(1, image.width * image.height))
        // A speck is not the thing, and nearly the whole picture is no cut-out.
        guard share > 0.03, share < 0.9 else { return nil }
        return context.createCGImage(cut, from: cut.extent)
    }
}

/// The card of a sentence: what it shows stands on a field in the colour of its place and a little over the edge.
struct StudioCard: View {
    let path: String?
    let tint: ClipsReason
    var size = CGSize(width: 86, height: 66)
    /// How far it steps over the upper edge.
    var over: CGFloat = 12
    @Environment(\.clipsSkin) private var skin
    @State private var cut: (path: String, cut: StudioCutter.Cut)?

    var body: some View {
        let _ = RenderProbe.hit("clips.studioCard")
        ZStack(alignment: .topLeading) {
            shape.fill(skin(tint)).frame(width: size.width, height: size.height)
            if let shown = cut?.cut {
                if shown.isCutOut, skin.look == .cutouts { person(shown.image) } else { whole(shown.image) }
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .task(id: path) {
            guard let path else { return cut = nil }
            guard let next = await StudioCutter.shared.cut(path), !Task.isCancelled else { return }
            cut = (path, next)
        }
        .accessibilityHidden(true)
    }

    private var corner: CGFloat { min(17, size.height * 0.26) }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: corner, style: .continuous) }

    private func person(_ image: CGImage) -> some View {
        let place = Self.place(CGSize(width: image.width, height: image.height), on: size, over: over)
        return Image(decorative: image, scale: 1).resizable().interpolation(.high)
            .frame(width: place.width, height: place.height)
            .offset(x: place.minX, y: place.minY + over)
            .frame(width: size.width, height: size.height + over, alignment: .topLeading)
            .clipShape(OpenTop(corner: corner))
            .offset(y: -over)
    }

    /// A round or a tall thing goes over the upper edge, and a wide one stands on the lower one.
    static func place(_ image: CGSize, on card: CGSize, over: CGFloat) -> CGRect {
        let shape = image.width / max(1, image.height), tall = card.height + over - 3
        let width = min(card.width * 0.96, max(card.width * 0.42, tall * shape)), height = width / shape
        return CGRect(x: (card.width - width) / 2, y: max(-over, card.height - 3 - height), width: width, height: height)
    }

    private func whole(_ image: CGImage) -> some View {
        Image(decorative: image, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fill)
            // An upright picture of the Studio has its thing a little above the middle, because the captions stand under it.
            .frame(width: size.width, height: size.height, alignment: .init(horizontal: .center, vertical: .center))
            .offset(y: image.height > image.width ? size.width / CGFloat(image.width) * CGFloat(image.height) * 0.1 : 0)
            .frame(width: size.width, height: size.height)
            .clipShape(shape)
    }
}

/// The place of a picture that is not there yet.
struct EmptyCard: View {
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        RoundedRectangle(cornerRadius: 17, style: .continuous).strokeBorder(skin(.third), style: StrokeStyle(lineWidth: 2, dash: [6, 4])).frame(width: 86, height: 66).accessibilityHidden(true)
    }
}

/// The sign at the end of a row: a colour, a drawing in it, and words for somebody who does not see it.
struct StudioSign: View {
    let sign: StudioRow.Sign
    var size: CGFloat = 26
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        ZStack {
            Circle().fill(ground)
            if sign == .costs {
                Text("$").font(.system(size: size * 0.54, weight: .heavy, design: .rounded)).foregroundStyle(skin(.window))
            } else {
                Image(systemName: symbol).font(.system(size: size * 0.44, weight: .bold)).foregroundStyle(skin(.ink))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }

    private var ground: Color {
        switch sign {
        case .proved, .said: skin(.sound)
        case .read: skin(.laugh)
        case .wrong: skin(.shout)
        case .costs: skin(.second)
        }
    }

    private var symbol: String {
        switch sign {
        case .proved, .said: "checkmark"
        case .read: "eye.fill"
        case .wrong: "hand.raised.fill"
        case .costs: "dollarsign"
        }
    }
}
