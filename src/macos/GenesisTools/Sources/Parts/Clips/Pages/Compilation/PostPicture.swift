import GenesisKitBase
import GenesisKitEditing
import SwiftUI

/// The picture that stands for the video: the one that is taken, three to choose from, and every part of it to change.
struct PostPicture: View {
    let model: CompilationModel
    let page: VideoPostModel
    let post: VideoPost
    @Environment(\.clipsSkin) private var skin
    @State private var words = ""

    var body: some View {
        let _ = RenderProbe.hit("clips.postPicture")
        VStack(alignment: .leading, spacing: 12) {
            large
            if let failure = page.failure { Text(verbatim: failure).font(ClipsFont.read(12.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true) }
            HStack(spacing: 10) {
                ForEach(Array(post.thumbnail.proposals.enumerated()), id: \.offset) { index, one in
                    // lint-rules-ignore: short list (three proposals)
                    Button { page.take(one) } label: { shot(one.path, corner: 8) }
                        .buttonStyle(CardPress())
                        .overlay { if page.choice == one.choice { RoundedRectangle(cornerRadius: 11, style: .continuous).inset(by: -3).strokeBorder(skin(.text), lineWidth: 2.5) } }
                        .accessibilityLabel("Proposal \(index + 1): \(one.choice.text)")
                }
            }
            .padding(.horizontal, 4)
            if let choice = page.choice { parts(choice) } else {
                Text("Take one of the three, then change what you like.").font(ClipsFont.read(13)).foregroundStyle(skin(.second))
            }
        }
    }

    private var large: some View {
        ZStack {
            // Until he takes one, the first proposal stands large, so that it can be judged; nothing is saved by that.
            if let path = page.path ?? post.thumbnail.proposals.first?.path { shot(path, corner: 14) } else {
                RoundedRectangle(cornerRadius: 14, style: .continuous).fill(skin(.roomKey).opacity(0.7)).aspectRatio(16 / 9, contentMode: .fit)
                    .overlay { Text(verbatim: page.isDrawing ? "Drawing it" : "No picture yet").font(ClipsFont.read(13.5)).foregroundStyle(skin(.second)) }
            }
        }
        .opacity(page.isDrawing && page.path != nil ? 0.6 : 1)
        .accessibilityElement().accessibilityLabel(page.choice.map { "The thumbnail: \($0.text)" } ?? "No thumbnail yet")
    }

    private func shot(_ path: String, corner: CGFloat) -> some View {
        ClipsPicture(path: path, pixels: 1280) { Image(decorative: $0, scale: 1).resizable() }
            .aspectRatio(16 / 9, contentMode: .fit)
            .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
    }

    private static let names = ["#FFD23F": "Yellow", "#FF86BB": "Pink", "#66DDD0": "Teal", "#7C5CFF": "Purple", "#FF5A36": "Red", "#7BE04E": "Green", "#FFFFFF": "White"]

    @ViewBuilder private func parts(_ choice: VideoPost.Choice) -> some View {
        let source = post.thumbnail.entries.first { $0.entry == choice.entry }
        let look = post.thumbnail.looks.first { $0.id == choice.look }
        RoomBox(title: "Words on it") { EmptyView() } content: {
            LineField(name: "Words", hint: "Nothing", text: $words) { if words != choice.text { page.change { $0.text = words } } }
        }
        .onAppear { words = choice.text }
        .onChange(of: choice.text) { words = choice.text }
        RoomBox(title: "Look") {
            ChoiceBar(name: "Look", choices: post.thumbnail.looks.map { .init($0.id, $0.title) }, chosen: choice.look) { id in page.change { $0.look = id } }
        } content: {
            InspectorColors(value: choice.color ?? look?.color ?? "", colors: post.thumbnail.colors.map { .init($0, Self.names[$0] ?? $0) }) { color in page.change { $0.color = color == look?.color ? nil : color } }
        }
        RoomBox(title: "The picture behind") {
            MenuButton(style: .genHoverPlain(), items: {
                post.thumbnail.entries.map { one in
                    .action(one.title, checked: one.entry == choice.entry) { page.change { ($0.entry, $0.atSec) = (one.entry, min($0.atSec, one.durationSec)) } }
                }
            }) { Text(verbatim: source?.title ?? "Choose a clip").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(1) }
        } content: {
            if let source {
                HStack(spacing: 10) {
                    Slider(value: Binding(get: { choice.atSec }, set: { second in page.change(keeps: false) { $0.atSec = (second * 10).rounded() / 10 } }), in: 0...max(0.1, source.durationSec)) { isHeld in
                        if !isHeld { page.change { _ in } }
                    }
                    .accessibilityLabel("The second of the picture")
                    Text(verbatim: ClipsTime.clock(choice.atSec)).font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second))
                }
            }
        }
        heads(choice)
        HStack(spacing: 8) {
            Button("Show the file") { if let path = page.path { PathOpener.reveal(path) } }
                .buttonStyle(.clipsKey(.room)).disabled(page.path == nil).instantTooltip("1280 × 720, for YouTube Studio")
            Spacer(minLength: 0)
            Button("No picture", action: page.noPicture).buttonStyle(.clipsKey())
        }
    }

    @ViewBuilder private func heads(_ choice: VideoPost.Choice) -> some View {
        let chosen = choice.heads ?? []
        let clips = post.thumbnail.entries.reduce(into: [ClipCard]()) { found, one in
            guard one.hasHead, !found.contains(where: { $0.id == one.clipId }), let card = model.card(one.clipId), card.cover != nil else { return }
            found.append(card)
        }
        RoomBox(title: "Who stands on it") { EmptyView() } content: {
            if clips.isEmpty {
                Text("No clip of this video has a cut-out head.").font(ClipsFont.read(13)).foregroundStyle(skin(.second))
            } else {
                ScrollView(.horizontal) {
                    HStack(spacing: 11) {
                        // lint-rules-ignore: short list (the clips of one video that have a head)
                        ForEach(clips) { head($0, among: chosen) }
                    }
                    .padding(7)
                }
                .scrollIndicators(.never)
                .padding(-7)
            }
        }
    }

    private func head(_ clip: ClipCard, among chosen: [String]) -> some View {
        let place = chosen.firstIndex(of: clip.id), number = place.map { $0 + 1 }
        let name = "The head of \(clip.title)" + (number.map { ", number \($0)" } ?? "")
        return Button {
            page.change { $0.heads = place == nil ? chosen + [clip.id] : chosen.filter { $0 != clip.id } }
        } label: { HeadTile(clip: clip, number: number) }
            .buttonStyle(CardPress())
            .disabled(place == nil && chosen.count >= VideoCard.mostHeads)
            .accessibilityLabel(name)
            .accessibilityAddTraits(place == nil ? [] : .isSelected)
    }
}
