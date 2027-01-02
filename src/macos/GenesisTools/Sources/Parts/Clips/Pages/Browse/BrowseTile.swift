import SwiftUI

/// One clip of the site: its picture, which moves under a resting pointer, and what the site says of it.
struct BrowseTile: View {
    let model: BrowseModel
    let clip: BrowseClip
    let width: CGFloat
    @State private var movie: URL?
    @State private var rests = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseTile")
        let isOn = model.choice.chosen.contains(clip.id), here = model.clipHere(clip)
        VStack(alignment: .leading, spacing: 6) {
            ZStack {
                BrowsePicture(address: clip.thumbnail, symbol: "film")
                if rests, let movie { BrowseMovie(url: movie).allowsHitTesting(false) }
            }
            .frame(width: width, height: width * 9 / 16)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(alignment: .bottomTrailing) { mark(BrowseWords.length(clip.durationSec)) }
            .overlay(alignment: .topLeading) {
                if isOn { Image(systemName: "checkmark.circle.fill").font(.system(size: 20)).foregroundStyle(skin(.mainKeyText), skin(.mainKey)).padding(6) }
            }
            .overlay(alignment: .topTrailing) { if here != nil { mark("On this Mac") } }
            .overlay { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(isOn ? skin(.mainKey) : skin(.hairline), lineWidth: isOn ? 3 : 1) }
            Text(verbatim: clip.title).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).lineLimit(1).instantTooltip(clip.title)
            Text(verbatim: "\(BrowseWords.count(clip.views)) views · \(BrowseWords.age(clip.createdAt))").font(ClipsFont.read(12)).foregroundStyle(skin(.second)).lineLimit(1)
            Text(verbatim: [clip.creator.map { "by \($0)" }, clip.category].compactMap { $0 }.joined(separator: " · ")).font(ClipsFont.read(12)).foregroundStyle(skin(.third)).lineLimit(1)
        }
        .frame(width: width, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture(count: 2) { if let here { model.showClip(here) } else { model.looks = clip.id } }
        .simultaneousGesture(TapGesture().onEnded { model.click(clip.id, shift: NSEvent.modifierFlags.contains(.shift), command: NSEvent.modifierFlags.contains(.command)) })
        .contextMenu {
            if let here { Button("Open the clip on this Mac") { model.showClip(here) } }
            Button("Look at it") { model.looks = clip.id }
            Button("Copy the address") { Clipboard.copy(clip.url, what: "address") }
        }
        .onHover { inside in
            guard inside else { return rests = false }
            rests = true
        }
        // A pointer that only passes loads nothing and asks the site nothing.
        .task(id: rests) {
            guard rests else { return movie = nil }
            try? await Task.sleep(for: .milliseconds(350))
            guard !Task.isCancelled else { return }
            movie = await model.movie(of: clip)
        }
        .id(clip.id)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isOn ? [.isButton, .isSelected] : .isButton)
        // A press without a pointer adds it to the choice or takes it out, as with ⌘ held.
        .accessibilityAction { model.click(clip.id, shift: false, command: true) }
        .accessibilityAction(named: "Look at it") { model.looks = clip.id }
    }

    private func mark(_ words: String) -> some View {
        Text(verbatim: words).font(.system(size: 11, weight: .bold, design: .rounded)).monospacedDigit().foregroundStyle(.white)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(.black.opacity(0.72), in: Capsule())
            .padding(6)
    }
}

/// Space: the clip large, from the site. Space or Esc closes it, and the arrows go on to the next.
struct BrowseLook: View {
    let model: BrowseModel
    let clip: BrowseClip
    @State private var movie: URL?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.browseLook")
        ZStack {
            Color.black.opacity(0.6).onTapGesture { model.looks = nil }
            VStack(alignment: .leading, spacing: 10) {
                ZStack {
                    BrowsePicture(address: clip.thumbnail, symbol: "film")
                    if let movie { BrowseMovie(url: movie, isMuted: model.isMuted()) }
                }
                .aspectRatio(16 / 9, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                Text(verbatim: ClipsWords.title(clip.title)).font(ClipsFont.part(17)).foregroundStyle(skin(.text)).lineLimit(2)
                HStack(spacing: 10) {
                    Text(verbatim: "\(BrowseWords.length(clip.durationSec)) · \(BrowseWords.count(clip.views)) views").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                    Spacer(minLength: 0)
                    if let here = model.clipHere(clip) { Button("Open the clip on this Mac") { model.showClip(here) }.buttonStyle(.clipsKey(.main)) }
                    Button("Close") { model.looks = nil }.buttonStyle(.clipsKey())
                }
            }
            .padding(16)
            .frame(maxWidth: 760)
            .background(skin(.window), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
            .padding(24)
        }
        .task(id: clip.id) {
            movie = nil
            movie = await model.movie(of: clip)
        }
    }
}
