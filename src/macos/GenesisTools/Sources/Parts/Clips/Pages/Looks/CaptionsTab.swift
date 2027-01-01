import SwiftUI

/// Every caption style in its own letters. The pointer on one makes it say the words of the clip on the stage; a click gives
/// it to all new clips.
struct CaptionsTab: View {
    let shell: ShellModel
    let model: StartModel
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.captionsTab")
        let columns = max(3, Int((width + 12) / 170)), tile = CGSize(width: ((width - 12 * CGFloat(columns - 1)) / CGFloat(columns)).rounded(.down), height: 100)
        let styles = model.styles.answer?.styles ?? [], isOff = model.look.value?.captions == false
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: "\(model.styles.answer?.example == nil ? "Point at one, and it says his words." : "This clip has no words, so an example speaks.") Click, and all new clips\(model.streamer.map { " of \(name($0))" } ?? "") use it.")
                .font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(1).padding(.top, 16)
            if styles.isEmpty, let failure = model.styles.failure {
                PageFailed(failure: failure) { model.styles.readAgain() }
            } else if styles.isEmpty {
                PageWaits(title: "Reading the styles")
            } else {
                ScrollViewReader { reader in
                    ScrollView(.vertical) {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(model.shelves) { shelf in
                                if let title = shelf.title { PartTitle(title, size: 15).padding(.top, 22).padding(.bottom, 10) }
                                // Beside the first ones stands the way to none at all.
                                grid(shelf.styles, of: styles, columns, tile, isOff, hasOff: shelf.title == nil).padding(.top, shelf.title == nil ? 8 : 0)
                            }
                        }
                        .padding(.bottom, 8)
                        .padding(.horizontal, ClipsMeasure.edge)
                    }
                    .onChange(of: shell.looks.walked) { if let pointed = model.styles.pointed { reader.scrollTo(pointed, anchor: .center) } }
                }
                .scrollIndicators(.never)
                .onChange(of: columns, initial: true) { shell.looks.columns = columns }
                .padding(.horizontal, -ClipsMeasure.edge)
                .padding(.top, 10)
                if let style = model.style { CaptionPanel(shell: shell, model: model, style: style, width: width).padding(.top, 14).padding(.bottom, 26) } else { Spacer(minLength: 26) }
            }
        }
    }

    private func grid(_ shown: [ClipsCaptions.Style], of all: [ClipsCaptions.Style], _ columns: Int, _ tile: CGSize, _ isOff: Bool, hasOff: Bool) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.fixed(tile.width), spacing: 12), count: columns), alignment: .leading, spacing: 12) {
            ForEach(shown) { style in
                CaptionTile(model: model, style: style, ground: all.firstIndex { $0.id == style.id } ?? 0, size: tile, isChosen: !isOff && style.id == model.style?.id, words: sample)
            }
            if hasOff { off(tile, isOff) }
        }
    }

    /// What he says, and never the name of the clip: one that nobody named is called "At 10:58".
    private var sample: [String] {
        let words = (model.styles.answer?.phrase ?? "").split(separator: " ").map(String.init)
        return words.isEmpty ? ["his", "words"] : words
    }

    private func name(_ slug: String) -> String { shell.streamers.first { $0.slug == slug }?.name ?? slug }

    private func off(_ size: CGSize, _ isOn: Bool) -> some View {
        Button { model.turnCaptionsOff() } label: {
            Text("No captions").font(ClipsFont.part(15)).foregroundStyle(skin(.second)).frame(width: size.width, height: size.height)
                .background(skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                .overlay { if isOn { TileRing() } }
        }
        .buttonStyle(CardPress())
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// The ring around the tile that holds.
struct TileRing: View {
    var corner: CGFloat = 25
    @Environment(\.clipsSkin) private var skin
    var body: some View { RoundedRectangle(cornerRadius: corner, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) }
}

private struct CaptionTile: View {
    let model: StartModel
    let style: ClipsCaptions.Style
    let ground: Int
    let size: CGSize
    let isChosen: Bool
    /// Two words that he says, so that a style is tried on him.
    let words: [String]
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    /// The grounds go round, dark after colour, and one never has the colour of its own letters.
    private static let grounds: [ClipsReason?] = [.shout, .chat, nil, .viewers, .laugh, nil, .game, .sound]

    var body: some View {
        let _ = RenderProbe.hit("clips.captionTile")
        let styles = model.styles, isPointed = styles.pointed == style.id
        let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
        // lint-rules-ignore: short list (33 styles in a lazy grid, about 16 on screen)
        Button { model.choose(style) } label: {
            ZStack(alignment: .bottomLeading) {
                (Self.grounds[ground % Self.grounds.count].map { skin($0) } ?? skin(.ink)).frame(width: size.width, height: size.height)
                Group {
                    if let picture = styles.pictures[style.id] {
                        Image(decorative: picture, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fit).padding(.horizontal, 6).padding(.bottom, 10)
                    } else {
                        WrittenStyle(style: style, words: words).padding(.bottom, 8)
                    }
                }
                .frame(width: size.width, height: size.height)
                Text(verbatim: style.title).font(ClipsFont.label(11)).foregroundStyle(Self.grounds[ground % Self.grounds.count] == nil ? .white.opacity(0.8) : skin(.ink).opacity(0.75)).lineLimit(1).padding(.leading, 12).padding(.bottom, 8)
                if styles.making == style.id { ProgressView().controlSize(.mini).environment(\.colorScheme, .dark).padding(8).frame(width: size.width, height: size.height, alignment: .topTrailing) }
            }
            .frame(width: size.width, height: size.height)
            .clipShape(shape)
            .overlay { if isChosen { TileRing() } }
            .scaleEffect(isPointed && moves.isFull ? 1.06 : 1)
            .rotationEffect(.degrees(isPointed && moves.isFull ? -1.5 : 0))
            .contentShape(shape)
        }
        .buttonStyle(CardPress())
        .zIndex(isPointed ? 1 : 0)
        .animation(moves.animation(isPointed ? ClipsMotion.pointIn : ClipsMotion.pointOut), value: isPointed)
        .onHover { inside in
            if inside { styles.point(at: style.id) } else if styles.pointed == style.id { styles.point(at: nil) }
        }
        .accessibilityLabel(style.title)
        .accessibilityHint(style.about)
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }
}

/// The chosen style: how large, how many words, its loud colour, and how a word comes in.
private struct CaptionPanel: View {
    let shell: ShellModel
    let model: StartModel
    let style: ClipsCaptions.Style
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.captionPanel")
        let controls = model.controls
        VStack(alignment: .leading, spacing: 20) {
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: style.title).font(.system(size: 22, weight: .black, design: .rounded)).lineLimit(1)
                Text(verbatim: style.about).font(ClipsFont.read(13.5)).lineLimit(1)
                Spacer(minLength: 12)
                OnlyForHim(shell: shell, streamer: model.streamer) { model.streamer = $0 }
            }
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 36, alignment: .top), GridItem(.flexible(), alignment: .top)], alignment: .leading, spacing: 14) {
                ForEach(controls) { param in PanelControl(param: param, value: model.value(param)) { model.set(param, to: $0) } }
            }
        }
        .foregroundStyle(skin(.ink))
        .padding(.horizontal, 24)
        .padding(.vertical, 20)
        .frame(width: width, height: 224, alignment: .topLeading)
        .background(skin(.shout), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(style.title)
    }
}

/// Says whether a choice holds for everybody or only for the streamer of the clip on the stage.
struct OnlyForHim: View {
    let shell: ShellModel
    let streamer: String?
    let set: (String?) -> Void

    var body: some View {
        let _ = RenderProbe.hit("clips.onlyForHim")
        if let slug = streamer ?? shell.looked?.streamer {
            let name = shell.streamers.first { $0.slug == slug }?.name ?? slug
            Button(streamer == nil ? "Only for \(name)" : "For everybody") { set(streamer == nil ? slug : nil) }.buttonStyle(.clipsKey(.paper))
                .instantTooltip(streamer == nil ? "This panel changes all new clips. Press to change only the ones of \(name)." : "This panel changes only the new clips of \(name). Press to go back to all.")
        }
    }
}
