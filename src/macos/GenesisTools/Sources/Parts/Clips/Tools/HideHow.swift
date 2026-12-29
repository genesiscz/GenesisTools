import SwiftUI

/// How words are hidden: ready mixes as small moving pictures of this clip, and under them the three parts that mix freely.
/// They are for all hidden words, or for the chosen one alone.
struct HideHowSection: View {
    let model: ClipsWindowModel
    @State private var isNaming = false
    @State private var name = ""
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.hideHowSection")
        if let clip = model.clipID, model.audience?.mix != nil {
            let mixes = model.mixes, one = model.chosenRude.flatMap { $0.isScream ? nil : $0 }, only = model.mixedWord
            ToolSection("How words are hidden") {
                if let one {
                    @Bindable var shelf = mixes
                    Picker("For which words", selection: $shelf.isForOne) {
                        Text("All words").tag(false)
                        Text(verbatim: one.text.isEmpty ? "Only this place" : "Only “\(one.text)”").tag(true)
                    }
                    .pickerStyle(.segmented).labelsHidden()
                    if only?.ownMix == true {
                        ToolLine("It has a mix of its own") { Button("As all others") { model.hideAsOthers(one) }.buttonStyle(.clipsKey(.quiet)) }
                    }
                }
                ToolTiles(mixes.sets, chosen: model.mixChosen, columns: 3, height: 128, title: { $0.title }, pick: { model.hide(with: $0, named: $0.title) }) { MixPicture(model: model, set: $0) }
                if let ways = mixes.answer?.ways {
                    let mix = model.mixShown
                    // lint-rules-ignore: short list (the parts of one mix)
                    ForEach(ways.params(for: mix)) { param in
                        if param.id == "file" {
                            ToolLine("Your sound") { Button(mix["file"]?.text ?? "Choose…") { model.chooseSound() }.buttonStyle(.clipsKey(.quiet)) }
                        } else {
                            ParamControl(handle: model.handle(mix: param))
                        }
                    }
                    if ways.pictures.contains(where: { $0.blocked != nil }) {
                        Text("No face was found in this clip, so nothing can lie on the mouth.").font(ClipsFont.read()).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    }
                }
                HStack(spacing: 8) {
                    // A ready one stands there already.
                    if model.mixChosen == nil {
                        Button("Save it…") { isNaming = true }.buttonStyle(.clipsKey())
                            .popover(isPresented: $isNaming, arrowEdge: .bottom) { naming }
                    }
                    MenuButton(style: .clipsKey(), items: { keeping }) {
                        HStack(spacing: 6) { Text("Use always"); Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)) }
                    }
                    .instantTooltip("New clips start with it. The ones that are made stay as they are")
                }
                .padding(.top, 4)
            } trailing: {
                if let word = only ?? model.audience?.words.first(where: { $0.hidden && !$0.isScream }) {
                    Button("Hear it") { model.hear(word) }.buttonStyle(.plain).instantTooltip("Plays the clip from just before \(word.text.isEmpty ? "the place" : "the word")")
                }
            }
            .task(id: clip) { mixes.open(clip) }
            .onDisappear { mixes.close() }
        }
    }

    private var naming: some View {
        HStack(spacing: 8) {
            TextField("Its name", text: $name, prompt: Text("Its name")).textFieldStyle(.roundedBorder).labelsHidden().frame(width: 180).onSubmit(save)
            Button("Save", action: save).keyboardShortcut(.defaultAction).disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .padding(14)
    }

    private func save() {
        let title = name.trimmingCharacters(in: .whitespaces)
        guard !title.isEmpty else { return }
        model.saveMix(as: title)
        (name, isNaming) = ("", false)
    }

    private var keeping: [MenuButtonItem] {
        let streamer = model.clip.value?.clip.streamer.map { slug in [MenuButtonItem.action("In Every New Clip of \(model.streamerName(slug))") { model.keepMix(for: .streamer) }] }
        return (streamer ?? []) + [.action("In Every New Clip") { model.keepMix(for: .all) }]
    }
}

/// Two seconds of this clip with a word hidden like this. They move when they come and while the pointer rests on them; a picture
/// that never stops would only heat the Mac.
private struct MixPicture: View {
    let model: ClipsWindowModel
    let set: ClipsMixSet
    @State private var isFresh = true
    @State private var isPointed = false
    @Environment(\.clipsSkin) private var skin

    private static let shows = Duration.seconds(10)

    var body: some View {
        let _ = RenderProbe.hit("clips.mixPicture")
        let mixes = model.mixes, movie = mixes.movies[set.id]
        ZStack {
            if let movie, isFresh || isPointed {
                LoopingMovie(url: movie, middle: mixes.middle)
            } else if let poster = mixes.posters[set.id] {
                GeometryReader { proxy in
                    let height = proxy.size.width * 16 / 9
                    Image(decorative: poster, scale: 1).resizable().frame(width: proxy.size.width, height: height)
                        .offset(y: min(0, max(proxy.size.height - height, proxy.size.height / 2 - height * mixes.middle)))
                }
            } else {
                VStack(spacing: 7) {
                    Image(systemName: Self.symbol(set.values["sound"].flatMap { $0 }?.text)).font(.system(size: 22, weight: .bold)).foregroundStyle(.white.opacity(0.85))
                    if mixes.making.contains(set.id) { ProgressView().controlSize(.small) }
                }
                // The tile is dark in both looks.
                .environment(\.colorScheme, .dark)
            }
        }
        .clipped()
        .onHover { isPointed = $0 }
        .instantTooltip(set.about)
        .contextMenu { if set.own { Button("Forget “\(set.title)”") { model.forget(mix: set) } } }
        .task(id: movie) {
            guard movie != nil else { return }
            isFresh = true
            try? await Task.sleep(for: Self.shows)
            if !Task.isCancelled { isFresh = false }
        }
    }

    private static func symbol(_ sound: String?) -> String {
        switch sound {
        case "silence": "speaker.slash.fill"
        case "horn": "megaphone.fill"
        case "duck": "bird.fill"
        case "backwards": "backward.fill"
        case "underwater": "water.waves"
        case "own": "music.note"
        default: "waveform"
        }
    }
}

extension ClipsWindowModel {
    /// Plays the clip from just before a word, so that he hears what others will.
    func hear(_ word: ClipsRudeWord) {
        show(max(0, word.fromSec - 1))
        player.play()
    }
}
