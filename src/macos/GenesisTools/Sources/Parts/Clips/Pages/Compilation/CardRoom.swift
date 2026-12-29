import AppKit
import GenesisKitEditing
import SwiftUI
import UniformTypeIdentifiers

/// The page of the intro or of the end: the card as it will be in the movie, its words, its colour, and who stands on it.
struct CardRoom: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let card: VideoCard
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @State private var words: String
    @State private var line: String

    init(model: CompilationModel, video: ClipsCompilation, card: VideoCard, size: CGSize) {
        (self.model, self.video, self.card, self.size) = (model, video, card, size)
        _words = State(initialValue: card.words)
        _line = State(initialValue: card.line ?? "")
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.cardRoom")
        let ratio = model.format(video.compilation.format)?.ratio ?? 16 / 9, picture = RoomPicture.size(ratio, in: size)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                RoomHead(title: card.kind.title, fact: ClipsTime.length(card.seconds))
                IconButton(systemName: "xmark", tooltip: "Back to the whole video (Esc)") { model.choose(nil) }.foregroundStyle(skin(.second)).padding(.top, 20)
            }
            CardPicture(card: card, path: model.cardPictures.paths[card.kind], size: picture, corner: 22)
                .shadow(color: skin(.stageShadow), radius: 18, y: 14).frame(maxWidth: .infinity).padding(.top, 10)
                .accessibilityElement().accessibilityLabel("The card: \(card.words)")
            RoomScroll {
                VStack(alignment: .leading, spacing: 9) {
                    // Everything but its time belongs to the drawn card, and his own picture stands in the place of that.
                    if card.look.picture == nil {
                        wordsBox
                        HeadsBox(model: model, video: video, card: card, set: set)
                        colorBox
                    }
                    pictureBox
                }
                .padding(.vertical, 12)
            }
            .padding(.horizontal, -12)
            HStack(spacing: 11) {
                Button("Take it out") { model.change(.card(card.kind, nil)) }.buttonStyle(.clipsKey(.room, .large, fills: true)).instantTooltip("The video has no \(card.kind == .intro ? "intro" : "end") then (⌫)")
                Button(needsDraft ? "Draw it" : "Done") { needsDraft ? model.order(.draft) : model.choose(nil) }.buttonStyle(.clipsKey(.main, .large, fills: true))
                    .disabled(model.isWorking || video.entries.isEmpty).instantTooltip(needsDraft ? "Draws a small version of what is new, so that it plays here" : "Back to the whole video (Esc)")
            }
            .padding(.top, 8)
        }
        .padding(.bottom, 28)
        // Undo, or somebody else, wrote other words.
        .onChange(of: card.words) { words = card.words }
        .onChange(of: card.line) { line = card.line ?? "" }
    }

    private var needsDraft: Bool { video.state != .ready }

    private func set(_ edit: (inout VideoCard) -> Void) {
        var next = card
        edit(&next)
        if next != card { model.change(.card(card.kind, next)) }
    }

    private func keep() {
        let own = words.trimmingCharacters(in: .whitespacesAndNewlines), under = line.trimmingCharacters(in: .whitespacesAndNewlines)
        // A card needs words. An empty field gets the ones of before back.
        if own.isEmpty { words = card.words }
        set { ($0.words, $0.line) = (own.isEmpty ? card.words : own, under.isEmpty ? nil : under) }
    }

    private var stays: some View { NumberBoxes([NumberBoxes.seconds("Stays", card.seconds, in: 0.5...15, step: 0.5) { seconds in set { $0.seconds = seconds } }]).frame(width: 112) }

    private var wordsBox: some View {
        RoomBox(title: "What it says") { stays } content: {
            LineField(name: card.kind.names.words, hint: card.words, text: $words, done: keep)
            LineField(name: card.kind.names.line, hint: "Nothing", text: $line, done: keep)
        }
    }

    private var colorBox: some View {
        RoomBox(title: "Colour") {
            InspectorColors(value: card.look.color ?? card.kind.color, colors: Self.colors) { color in set { $0.look.color = color == card.kind.color ? nil : color } }
        } content: { EmptyView() }
    }

    private var pictureBox: some View {
        RoomBox(title: card.look.picture.map { URL(fileURLWithPath: $0).lastPathComponent } ?? "Your own picture") {
            if card.look.picture != nil {
                stays
                Button("Take it away") { set { $0.look.picture = nil } }.buttonStyle(.clipsKey(.room)).instantTooltip("The drawn card comes back")
            }
            Button(card.look.picture == nil ? "Choose…" : "Another…", action: choosePicture).buttonStyle(.clipsKey(.room))
        } content: { EmptyView() }
    }

    private func choosePicture() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.png, .jpeg, .webP]
        panel.message = "It fills the whole card, in the place of the heads and the words."
        guard panel.runModal() == .OK, let file = panel.url else { return }
        set { $0.look.picture = file.path }
    }

    /// The colours of the window, so that a card fits the clips beside it.
    static let colors: [InspectorRow.Choice.Option] = [.init("#66DDD0", "Teal"), .init("#FF86BB", "Pink"), .init("#FFC93C", "Yellow"), .init("#FF8242", "Orange"), .init("#57C0FF", "Blue"), .init("#B49CFF", "Purple"), .init("#4FD394", "Green")]
}

/// Whose heads stand on the card. One of each streamer comes by itself; a click chooses others, from left to right.
private struct HeadsBox: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let card: VideoCard
    let set: ((inout VideoCard) -> Void) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.headsBox")
        let heads = card.look.heads, clips = Self.clips(video) { model.card($0) }
        RoomBox(title: "Who stands on it") {
            ChoiceBar(name: "Whose heads", choices: [.init(true, "One of each"), .init(false, "Nobody")], chosen: heads == nil ? true : heads?.isEmpty == true ? false : nil) { usual in set { $0.look.heads = usual ? nil : [] } }
        } content: {
            if clips.isEmpty {
                Text("No clip of this video has a cut-out head.").font(ClipsFont.read(13)).foregroundStyle(skin(.second))
            } else {
                ScrollView(.horizontal) {
                    HStack(spacing: 11) {
                        ForEach(clips) { clip in
                            let place = heads?.firstIndex(of: clip.id)
                            // lint-rules-ignore: short list (the clips of one video that have a head)
                            Button { set { $0 = $0.toggling(head: clip.id) } } label: { HeadTile(clip: clip, number: place.map { $0 + 1 }) }
                                .buttonStyle(CardPress())
                                .disabled(place == nil && (heads?.count ?? 0) >= VideoCard.mostHeads)
                                .accessibilityLabel("The head of \(clip.title)\(place.map { ", number \($0 + 1)" } ?? "")")
                                .accessibilityAddTraits(place == nil ? [] : .isSelected)
                        }
                    }
                    .padding(7)
                }
                .scrollIndicators(.never)
                .padding(-7)
            }
        }
    }

    /// Each clip once, and only one that has a head to show.
    static func clips(_ video: ClipsCompilation, card: (String) -> ClipCard?) -> [ClipCard] {
        var seen: Set<String> = []
        return video.entries.compactMap { seen.insert($0.clipId).inserted ? card($0.clipId) : nil }.filter { $0.cover != nil }
    }
}

struct HeadTile: View {
    let clip: ClipCard
    let number: Int?
    @Environment(\.clipsSkin) private var skin
    private static let size: CGFloat = 50

    var body: some View {
        let _ = RenderProbe.hit("clips.headTile")
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        ZStack {
            shape.fill(skin(clip.reason))
            if let cover = clip.cover { HeadPicture(path: cover.person, head: cover.head, width: Self.size * 0.8, middle: Self.size / 2, top: 4, foot: Self.size) }
        }
        .frame(width: Self.size, height: Self.size)
        .clipShape(shape)
        .background { if number != nil { RoundedRectangle(cornerRadius: 18, style: .continuous).inset(by: -4).strokeBorder(skin(.text), lineWidth: 3) } }
        .overlay(alignment: .topLeading) { if let number { NumberTag(number: number, size: 19).offset(x: -5, y: -6) } }
        .contentShape(shape)
    }
}
