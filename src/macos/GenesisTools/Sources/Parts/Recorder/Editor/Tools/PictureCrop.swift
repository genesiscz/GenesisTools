import SwiftUI

/// Which part of a picture is shown: the whole of it with a frame. A hand moves the frame and pulls its corners.
struct PictureCrop: View {
    let picture: CGImage
    let crop: EditProject.MediaLayer.Crop?
    let set: (EditProject.MediaLayer.Crop?) -> Void
    let drop: () -> Void

    var body: some View {
        let _ = RenderProbe.hit("recorder.pictureCrop")
        let color = ToolNames[.picture].color, shown = crop ?? .init(x: 0, y: 0, width: 1, height: 1)
        GeometryReader { place in
            let size = place.size, box = CGRect(x: shown.x * size.width, y: shown.y * size.height, width: shown.width * size.width, height: shown.height * size.height)
            ZStack(alignment: .topLeading) {
                Image(decorative: picture, scale: 1).resizable().frame(width: size.width, height: size.height)
                Path { path in
                    path.addRect(CGRect(origin: .zero, size: size))
                    path.addRect(box)
                }
                .fill(.black.opacity(0.55), style: FillStyle(eoFill: true)).allowsHitTesting(false)
                HandleBox(rect: box, look: HandleLook(line: color), sizeTip: "Drag a corner to cut the picture", move: { (start: CGRect, hand: CGSize) in
                    set(Self.crop(Self.moved(start, hand, in: size), in: size))
                }, resize: { (corner: HandleCorner, start: CGRect, hand: CGSize) in
                    set(Self.crop(Self.pulled(start, corner, hand, in: size), in: size))
                }, drop: drop) { (frame: HandleFrame) in frame.instantTooltip("Drag to show another part") }
            }
        }
        .aspectRatio(CGFloat(picture.width) / CGFloat(max(1, picture.height)), contentMode: .fit)
        .background(.black)
        .clipShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel("The part that is shown")
        .accessibilityValue(crop == nil ? "all of it" : "\(Int((shown.width * 100).rounded())) by \(Int((shown.height * 100).rounded())) %")
        .accessibilityIdentifier("recorder.layers.crop")
    }

    static func moved(_ start: CGRect, _ hand: CGSize, in size: CGSize) -> CGRect {
        CGRect(x: min(size.width - start.width, max(0, start.minX + hand.width)), y: min(size.height - start.height, max(0, start.minY + hand.height)), width: start.width, height: start.height)
    }

    /// The corner across stays where it is, and at least a twentieth of the picture is left.
    static func pulled(_ start: CGRect, _ corner: HandleCorner, _ hand: CGSize, in size: CGSize) -> CGRect {
        let least = CGSize(width: size.width / 20, height: size.height / 20)
        let left = corner.isRight ? start.minX : min(start.maxX - least.width, max(0, start.minX + hand.width)), right = corner.isRight ? max(start.minX + least.width, min(size.width, start.maxX + hand.width)) : start.maxX
        let top = corner.isBottom ? start.minY : min(start.maxY - least.height, max(0, start.minY + hand.height)), bottom = corner.isBottom ? max(start.minY + least.height, min(size.height, start.maxY + hand.height)) : start.maxY
        return CGRect(x: left, y: top, width: right - left, height: bottom - top)
    }

    /// The whole picture is no crop.
    static func crop(_ rect: CGRect, in size: CGSize) -> EditProject.MediaLayer.Crop? {
        let share = { (value: CGFloat, whole: CGFloat) in (Double(value / max(1, whole)) * 1000).rounded() / 1000 }
        let crop = EditProject.MediaLayer.Crop(x: share(rect.minX, size.width), y: share(rect.minY, size.height), width: share(rect.width, size.width), height: share(rect.height, size.height))
        return crop.width > 0.995 && crop.height > 0.995 ? nil : crop
    }
}
