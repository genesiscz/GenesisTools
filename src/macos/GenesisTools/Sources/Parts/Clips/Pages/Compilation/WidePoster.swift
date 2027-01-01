import SwiftUI

/// What a clip looks like on this page, and nothing else of it, so that a wagon is drawn again only when that changes.
struct ClipFace: Equatable {
    let id: String
    let reason: ClipsReason?
    let cover: ClipCard.Cover?
    /// A wide picture of the stream; else the poster of the finished clip.
    let wide: String?
    let upright: String?
    let isGone: Bool

    /// `drawn`: the video has drawn this clip as it is now, so its picture is the picture of the clip. The movie and the
    /// cut-out of the clip are from before whatever was changed in it.
    init(_ card: ClipCard?, entry: ClipsCompilation.Entry.Clip? = nil, id: String, drawn: Bool = false) {
        let picture = drawn ? entry?.poster : nil
        self.id = id
        reason = card?.reason
        cover = picture == nil ? card?.cover.flatMap { $0.poster == true ? nil : $0 } : nil
        upright = card?.still ?? entry?.poster
        wide = picture ?? (card?.gone == nil ? card?.movie ?? upright : upright)
        isGone = card?.gone != nil || entry?.gone != nil
    }
}

/// A clip as a wide card: his game, and he steps out of the colour beside it. Without a cut-out the picture of the stream stands
/// in a frame of the colour, as on the wall.
struct WidePoster: View, Equatable {
    let face: ClipFace
    let size: CGSize
    var corner: CGFloat = 18
    /// How far his head stands over the edge, as a share of the height.
    static let over = 0.16

    @Environment(\.clipsSkin) private var skin

    static func == (a: WidePoster, b: WidePoster) -> Bool { a.face == b.face && a.size == b.size && a.corner == b.corner }

    var body: some View {
        let _ = RenderProbe.hit("clips.widePoster")
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: corner, style: .continuous).fill(face.isGone ? skin(.field) : skin(face.reason)).frame(width: size.width, height: size.height)
            if face.isGone {
                GoneSign(size: min(44, size.height * 0.4)).frame(width: size.width, height: size.height)
            } else if skin.look == .cutouts, let cover = face.cover { cutout(cover) } else { framed }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .accessibilityHidden(true)
    }

    /// A short wagon has room for him alone.
    private var isShort: Bool { size.width < size.height * 1.25 }

    @ViewBuilder private func cutout(_ cover: ClipCard.Cover) -> some View {
        let hasGame = cover.game != nil && !isShort, field = hasGame ? min(size.width * 0.37, size.height * 0.8) : size.width
        if hasGame, let game = cover.game {
            ClipsPicture(filling: game, pixels: max(size.width, size.height) * 2)
                .frame(width: size.width - field, height: size.height)
                .clipShape(UnevenRoundedRectangle(topLeadingRadius: corner, bottomLeadingRadius: corner, style: .continuous))
        }
        let over = size.height * Self.over, tall = size.height + over
        HeadPicture(path: cover.person, head: cover.head, width: size.height * 0.6, middle: hasGame ? size.width - size.height * 0.52 : size.width / 2, top: 2, foot: tall + 5)
            .frame(width: size.width, height: tall, alignment: .topLeading)
            .clipShape(OpenTop(corner: corner))
            .offset(y: -over)
    }

    private var framed: some View {
        let edge = max(3, (size.height * 0.036).rounded())
        let wide = size.width - edge * 2, tall = size.height - edge * 2
        // A long clip shows only a band of its picture, and a face stands in the upper half of it.
        let whole = max(tall, wide * 9 / 16)
        return ClipsPicture(filling: face.wide, pixels: max(size.width, size.height) * 2)
            .frame(width: wide, height: whole)
            .offset(y: (tall - whole) * 0.2)
            .frame(width: wide, height: tall, alignment: .top)
            .background(.black)
            .clipShape(RoundedRectangle(cornerRadius: corner - edge, style: .continuous))
            .offset(x: edge, y: edge)
    }
}

/// The place of a clip in the order, like a piece of paper that somebody stuck on it.
struct NumberTag: View {
    let number: Int
    var size: CGFloat = 31
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        Text(verbatim: "\(number)").font(.system(size: size * (number > 99 ? 0.42 : 0.6), weight: .black, design: .rounded)).monospacedDigit().foregroundStyle(skin(.ink)).contentTransition(.numericText(value: Double(number)))
            .frame(minWidth: size).frame(height: size)
            .background(skin(.paper), in: RoundedRectangle(cornerRadius: size * 0.29, style: .continuous))
            .shadow(color: .black.opacity(0.32), radius: 3, y: 2)
            .rotationEffect(.degrees(number.isMultiple(of: 2) ? 5 : -7))
            .accessibilityHidden(true)
    }
}

/// How a note looks, in the size of a stamp: the plate with its bar, the strip, the line, or the letters of an own style.
struct NoteStamp: View {
    let style: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let isLine = style == "plain-line", isStrip = style == "strip", isNone = style == ClipsCompilation.Note.none
        Text(verbatim: isNone ? "–" : "Aa").font(.system(size: 11, weight: .heavy, design: .rounded))
            .foregroundStyle(isStrip ? skin(.ink) : style == "bar-plate" ? .white : isNone ? skin(.second) : skin(.text))
            .frame(width: 30, height: 18)
            .background { if isStrip { RoundedRectangle(cornerRadius: 4).fill(.white).overlay(RoundedRectangle(cornerRadius: 4).strokeBorder(skin(.hairline), lineWidth: 1)) } else if style == "bar-plate" { RoundedRectangle(cornerRadius: 4).fill(Color(white: 0.05)) } else if !isLine, !isNone { RoundedRectangle(cornerRadius: 4).strokeBorder(skin(.third), lineWidth: 1) } }
            .overlay(alignment: .leading) { if style == "bar-plate" { skin(.laugh).frame(width: 3.5).clipShape(RoundedRectangle(cornerRadius: 1.5)) } }
            .overlay(alignment: .bottom) { if isLine { skin(.text).frame(height: 2.5) } }
            .accessibilityHidden(true)
    }
}
