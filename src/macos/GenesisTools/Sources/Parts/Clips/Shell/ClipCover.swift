import SwiftUI

/// The card of a clip: the streamer steps out of a field in the colour of the reason, and the game stands under him. The
/// service says whether his cut-out is good enough. Without one, and in the look "Stickers", the picture of the clip stands in
/// the same field like a photo in its frame, so that both kinds belong together on one wall.
struct ClipCover: View {
    let card: ClipCard
    var size = ClipsMeasure.card
    /// How far the head stands over the upper edge.
    var head = ClipsMeasure.head
    /// The height of the game; nil takes the share of the design.
    var gameHeight: CGFloat?
    var headWidth: CGFloat?
    var isPointed = false
    /// The pointer rests on it: two seconds of the clip play in the place of the still.
    var plays = false
    /// No line under the card says what is done to a clip that is not made yet.
    var saysStep = true

    @Environment(\.clipsSkin) private var skin

    static func isCutout(_ card: ClipCard, _ skin: ClipsSkin) -> Bool {
        skin.look == .cutouts && card.cover.map { $0.poster != true } == true
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.clipCover")
        ZStack(alignment: .topLeading) {
            shape.fill(card.isShown ? skin(card.reason) : skin(.field)).frame(width: size.width, height: size.height)
            if !card.isShown {
                CoverInWork(step: card.step, saysStep: saysStep)
            } else if Self.isCutout(card, skin), let cover = card.cover {
                if let game = cover.game { picture(of: game) }
                person(cover)
            } else {
                poster
            }
        }
        // From the upper left: a head over the edge makes the stack taller than the card, and centred it would push the field down.
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }

    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: ClipsMeasure.cardCorner * min(1, size.width / 90 + 0.1), style: .continuous) }
    private var corner: CGFloat { ClipsMeasure.cardCorner * min(1, size.width / 90 + 0.1) }
    private func game(_ cover: ClipCard.Cover) -> CGFloat { cover.game == nil ? 0 : gameHeight ?? (size.height * 0.494).rounded() }

    private func picture(of path: String) -> some View {
        let height = gameHeight ?? (size.height * 0.494).rounded()
        return ClipsPicture(filling: path, pixels: size.width * 2)
            .overlay { if plays { movie(part: HoverMovie.game) } }
            .frame(width: size.width, height: height)
            .clipShape(UnevenRoundedRectangle(bottomLeadingRadius: corner, bottomTrailingRadius: corner, style: .continuous))
            .offset(y: size.height - height)
    }

    /// The parts of the cut-out when the scan has made movies of them, else the finished clip.
    @ViewBuilder private func movie(part: ClosedRange<Double>?) -> some View {
        if card.gone == nil, let path = (part == nil ? nil : card.cover?.gameMovie) ?? card.preview {
            HoverMovie(url: URL(fileURLWithPath: path), from: path == card.preview ? card.bestSecond : 0, part: path == card.preview ? part : nil).transition(.opacity)
        }
    }

    private func person(_ cover: ClipCard.Cover) -> some View {
        let game = game(cover)
        let place = CGSize(width: size.width, height: size.height + head - max(0, game - 1))
        let width = headWidth ?? (game > 0 ? size.width * 0.65 : (size.height + head) * 0.585)
        return HeadPicture(path: cover.person, head: cover.head, width: width, middle: size.width / 2, top: 3 - (isPointed ? 7 : 0), foot: place.height + (isPointed ? 7 : 0))
            .frame(width: place.width, height: place.height, alignment: .topLeading)
            .clipShape(OpenTop(corner: game > 0 ? 0 : corner))
            .offset(y: -head)
    }

    /// The frame is the colour, a little wider at the foot. The picture keeps its upper end, because there is his face.
    private var poster: some View {
        let edge = max(2.5, size.width * 0.036), foot = max(4, size.width * 0.07)
        return ZStack {
            ClipsPicture(path: card.still, pixels: size.height * 2.4) {
                Image(decorative: $0, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fill).frame(width: size.width - edge * 2)
            }
            if plays { movie(part: nil).frame(width: size.width - edge * 2, height: size.height - edge - foot).frame(maxHeight: .infinity, alignment: .top) }
            if card.still == nil, let reason = card.reason { ReasonSign(reason: reason, size: size.width * 0.42, tilt: SignDrawing.tilt(card.id)) }
        }
        .frame(width: size.width - edge * 2)
        .frame(height: size.height - edge - foot, alignment: .top)
        .background(card.still == nil ? Color.clear : .black)
        .clipShape(RoundedRectangle(cornerRadius: max(4, corner - edge), style: .continuous))
        .offset(x: edge, y: edge)
    }
}

/// Cuts at the sides and at the foot, and lets a head go over the upper edge.
struct OpenTop: Shape {
    var corner: CGFloat
    func path(in rect: CGRect) -> Path {
        let tall = CGRect(x: rect.minX, y: rect.minY - 40, width: rect.width, height: rect.height + 40)
        return UnevenRoundedRectangle(bottomLeadingRadius: corner, bottomTrailingRadius: corner, style: .continuous).path(in: tall)
    }
}

/// His head without a background, placed by the head and not by the picture: so wide, its middle here, its top there.
struct HeadPicture: View {
    /// Measured on eight cut-outs with hat and headphones: they are 1.4 faces wide.
    static let headOfFace = 1.42

    let path: String
    let head: ClipCard.Cover.Head
    let width: CGFloat
    let middle: CGFloat
    let top: CGFloat
    /// The picture reaches at least down to here, so that no line of the field shows under a body that was cut high.
    var foot: CGFloat = 0

    var body: some View {
        let _ = RenderProbe.hit("clips.headPicture")
        // The service says where the face is. A head with its hat and headphones is wider, and it begins where the picture does.
        let share = max(0.05, head.width * Self.headOfFace)
        ClipsPicture(path: path, pixels: min(1400, width / share * 2)) { image in
            let shape = CGFloat(image.height) / CGFloat(max(1, image.width)), crown = ClipsPictures.shared.crown(of: image, path)
            let whole = max(width / share, (foot - min(top, 3)) / max(0.05, (1 - crown) * shape)), height = whole * shape
            Image(decorative: image, scale: 1).resizable().interpolation(.high)
                .frame(width: whole, height: height)
                .offset(x: middle - (head.x + head.width / 2) * whole, y: top - crown * height)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
    }
}

/// The place of a clip that is still made: its name of the step, and no grey bar that glimmers.
private struct CoverInWork: View {
    let step: String?
    let saysStep: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        VStack(spacing: 10) {
            Snip(size: saysStep ? 30 : 40, mood: step == nil ? .sleeps : .works)
            if saysStep {
                Text(verbatim: step ?? "Not made yet")
                    .font(ClipsFont.label(11.5))
                    .foregroundStyle(skin(.second))
                    .multilineTextAlignment(.center)
            }
        }
        .padding(8)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
