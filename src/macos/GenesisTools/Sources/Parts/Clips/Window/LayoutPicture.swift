import SwiftUI

/// A layout drawn from one frame of the source: the big result, and the small picture of every other one.
struct LayoutPicture: View {
    let layout: ClipsLayout
    let image: CGImage?
    /// The finished picture, width over height.
    var canvas = SourceParts.canvas

    var body: some View {
        let _ = RenderProbe.hit("clips.layoutPicture")
        GeometryReader { proxy in
            ZStack(alignment: .topLeading) {
                Color.black
                if let image {
                    ForEach(Array(layout.parts.enumerated()), id: \.offset) { _, part in piece(part, image, proxy.size) }
                }
            }
            .frame(width: proxy.size.width, height: proxy.size.height)
            .clipped()
        }
        .aspectRatio(canvas, contentMode: .fit)
        .accessibilityHidden(true)
    }

    private func piece(_ part: ClipsLayout.Part, _ image: CGImage, _ size: CGSize) -> some View {
        let place = CGSize(width: part.canvas.width * size.width, height: part.canvas.height * size.height)
        let whole = CGSize(width: place.width / max(0.001, part.source.width), height: place.height / max(0.001, part.source.height))
        let corner: CGFloat = part.shape == .circle ? min(place.width, place.height) / 2 : part.shape == .rounded ? place.width * 0.07 : 0
        return Image(decorative: image, scale: 1).resizable()
            .frame(width: whole.width, height: whole.height)
            .offset(x: -part.source.x * whole.width, y: -part.source.y * whole.height)
            .frame(width: place.width, height: place.height, alignment: .topLeading)
            .clipShape(RoundedRectangle(cornerRadius: corner, style: part.shape == .circle ? .circular : .continuous))
            .blur(radius: part.soft ? size.width / 14 : 0)
            .brightness(part.soft ? -0.18 : 0)
            .offset(x: part.canvas.x * size.width, y: part.canvas.y * size.height)
    }
}

/// What TikTok lays over a video: a person sees at once what stands under its buttons and its text.
struct AppOverlay: View {
    let caption: String

    var body: some View {
        let _ = RenderProbe.hit("clips.appOverlay")
        GeometryReader { proxy in
            let unit = proxy.size.width / 390
            ZStack {
                HStack(spacing: 20 * unit) {
                    Text("Following").opacity(0.7)
                    Text("For You")
                }
                .font(.system(size: 16 * unit, weight: .semibold))
                .position(x: proxy.size.width / 2, y: 26 * unit)
                Image(systemName: "magnifyingglass").font(.system(size: 19 * unit, weight: .semibold)).position(x: proxy.size.width - 26 * unit, y: 26 * unit)
                buttons(unit).position(x: proxy.size.width - 30 * unit, y: proxy.size.height * 0.64)
                words(unit).frame(width: proxy.size.width * 0.74, alignment: .leading)
                    .position(x: proxy.size.width * 0.41, y: proxy.size.height * 0.91)
            }
            .foregroundStyle(.white)
            .shadow(color: .black.opacity(0.45), radius: 2 * unit, y: unit)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    private func buttons(_ unit: CGFloat) -> some View {
        VStack(spacing: 17 * unit) {
            Circle().fill(.white.opacity(0.9)).frame(width: 44 * unit, height: 44 * unit)
                .overlay(Image(systemName: "person.fill").font(.system(size: 22 * unit)).foregroundStyle(.gray))
            ForEach([("heart.fill", "12.4K"), ("ellipsis.bubble.fill", "318"), ("bookmark.fill", "904"), ("arrowshape.turn.up.right.fill", "127")], id: \.0) { symbol, count in
                VStack(spacing: 2 * unit) {
                    Image(systemName: symbol).font(.system(size: 29 * unit))
                    Text(verbatim: count).font(.system(size: 11 * unit, weight: .semibold))
                }
            }
        }
    }

    private func words(_ unit: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 5 * unit) {
            Text(verbatim: "@channel").font(.system(size: 15 * unit, weight: .semibold))
            Text(verbatim: caption).font(.system(size: 14 * unit)).lineLimit(2)
            Label("original sound", systemImage: "music.note").font(.system(size: 13 * unit))
        }
    }
}
