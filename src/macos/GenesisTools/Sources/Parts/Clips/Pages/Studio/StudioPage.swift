import SwiftUI

/// The place Studio: all videos that are made from sentences, or the open one.
struct StudioPage: View {
    let shell: ShellModel
    let size: CGSize

    private var model: StudioModel { shell.studio }

    var body: some View {
        let _ = RenderProbe.hit("clips.studioPage")
        Group {
            if !model.can(ClipsAPI.StudioList.name) {
                PageEmpty(title: "Not here yet", fact: "The Studio comes with the next update of GenesisTools.", mood: .follows)
            } else if model.isOpen {
                switch model.video {
                case .idle, .loading: PageWaits(title: "Opening the video")
                case .failed(let failure): StudioFailed(failure: failure, retry: { Task { await model.readVideo() } }, back: model.close)
                case .loaded(let studio): VideoPage(model: model, studio: studio, size: size)
                }
            } else {
                switch model.list {
                case .idle, .loading: PageWaits(title: "Reading the videos")
                case .failed(let failure): PageFailed(failure: failure) { Task { await model.read() } }
                case .loaded(let list): VideoList(model: model, shell: shell, list: list, size: size)
                }
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .sheet(item: Binding(get: { model.sheet }, set: { if $0 == nil { model.closeSheet() } else { model.sheet = $0 } })) { StudioSheetView(model: model, sheet: $0) }
    }
}

/// The open video could not be read. The way back to the others stays.
private struct StudioFailed: View {
    let failure: ClipsFailure
    let retry: () -> Void
    let back: () -> Void

    var body: some View {
        let _ = RenderProbe.hit("clips.studioFailed")
        PageFailed(failure: failure, retry: retry)
            .overlay(alignment: .topTrailing) { Button("All videos", action: back).buttonStyle(.clipsKey()).padding(24) }
    }
}

/// A question for a new video, and the videos that there are, each in its series.
private struct VideoList: View {
    let model: StudioModel
    let shell: ShellModel
    let list: ClipsStudioList
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    /// The questions of the first page that no video answers yet.
    private var fresh: [(place: Int, question: String)] {
        StudioModel.questions(in: model.wishLanguage).enumerated().map { ($0.offset, $0.element) }.filter { idea in
            !StudioModel.isAsked(idea.place, in: list.videos.map(\.question))
        }
    }

    /// A poster is at least this wide, so that its question is read at a glance.
    private static let least: CGFloat = 186
    private static let gap: CGFloat = 16

    var body: some View {
        let _ = RenderProbe.hit("clips.videoList")
        let width = size.width - ClipsMeasure.edge * 2
        if list.videos.isEmpty { FirstVideo(model: model) } else {
            let columns = max(2, Int((width + Self.gap) / (Self.least + Self.gap))), poster = ((width - Self.gap * CGFloat(columns - 1)) / CGFloat(columns)).rounded(.down)
            VStack(alignment: .leading, spacing: 0) {
                PageTitle("Studio").padding(.top, 26)
                Text(verbatim: "\(Plural.count(list.videos.count, "question")), each answered in a short video.").font(ClipsFont.read(15)).foregroundStyle(skin(.second)).lineLimit(1).padding(.top, 8)
                NewVideo(model: model, width: min(760, width)).padding(.top, 24)
                ScrollViewReader { reader in
                    ScrollView(.vertical) {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(list.groups, id: \.title) { group in
                                PartTitle(group.title).padding(.top, 22).padding(.bottom, 30)
                                LazyVGrid(columns: Array(repeating: GridItem(.fixed(poster), spacing: Self.gap, alignment: .top), count: columns), alignment: .leading, spacing: 34) {
                                    ForEach(group.videos) { VideoPoster(model: model, video: $0, number: (list.videos.firstIndex(of: $0) ?? 0) + 1, width: poster) }
                                }
                            }
                            // A short list leaves room for the next question.
                            if list.videos.count < 6, !fresh.isEmpty {
                                PartTitle("Or answer one of these").padding(.top, 44).padding(.bottom, 24)
                                HStack(spacing: 18) {
                                    // lint-rules-ignore: short list (three questions)
                                    ForEach(fresh, id: \.question) { idea in
                                        QuestionPoster(question: idea.question, place: idea.place) { model.start(idea.question, language: model.wishLanguage) }.disabled(model.isStarting)
                                    }
                                }
                            }
                        }
                        .padding(.bottom, 30)
                        .padding(.horizontal, ClipsMeasure.edge)
                    }
                    .onChange(of: model.chosenVideo) { if let id = model.chosenVideo { reader.scrollTo(id) } }
                }
                .padding(.horizontal, -ClipsMeasure.edge)
                .padding(.top, 10)
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .onChange(of: columns, initial: true) { model.columns = columns }
        }
    }
}

/// One video as the poster of its question: the thing it is about steps over the edge, and the question stands under it.
private struct VideoPoster: View {
    let model: StudioModel
    let video: ClipsStudioList.Row
    let number: Int
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.videoPoster")
        let tint = StudioRow.colors[(number - 1) % StudioRow.colors.count], isChosen = model.chosenVideo == video.id, corner: CGFloat = 24
        Button { model.open(video.id) } label: {
            VStack(alignment: .leading, spacing: 10) {
                VStack(alignment: .leading, spacing: 0) {
                    if let cover = model.covers[video.id] {
                        StudioCard(path: cover, tint: tint, size: CGSize(width: width, height: (width * 0.62).rounded()), over: 20)
                    } else {
                        Text("?").font(.system(size: width * 0.5, weight: .black, design: .rounded)).foregroundStyle(skin(.ink).opacity(0.22)).frame(width: width, height: (width * 0.62).rounded()).accessibilityHidden(true)
                    }
                    Text(verbatim: video.question).font(.system(size: 17, weight: .heavy, design: .rounded)).tracking(-0.2).foregroundStyle(skin(.ink)).lineLimit(3).minimumScaleFactor(0.85).multilineTextAlignment(.leading)
                        .padding(.horizontal, 14).padding(.top, 12).frame(width: width, height: 92, alignment: .topLeading)
                }
                .background(skin(tint), in: RoundedRectangle(cornerRadius: corner, style: .continuous))
                .overlay { if isChosen { RoundedRectangle(cornerRadius: corner + 5, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                .scaleEffect(isPointed && moves.isFull ? 1.03 : 1)
                Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1).padding(.leading, 2)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .task { await model.drawCover(video) }
        .id(video.id)
        .accessibilityLabel("\(video.question) \(words)")
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }

    private var words: String {
        [video.sentences == 0 ? "No sentence yet" : Plural.count(video.sentences, "sentence"), StudioVoices.language(video.language), video.clipId == nil ? nil : "a clip"].compactMap { $0 }.joined(separator: ", ")
    }
}

/// The question and its language, on one line.
struct NewVideo: View {
    let model: StudioModel
    let width: CGFloat
    var hint = "What do you want to explain?"
    @Environment(\.clipsSkin) private var skin
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.newVideo")
        @Bindable var model = model
        HStack(spacing: 10) {
            TextField(hint, text: $model.wish)
                .textFieldStyle(.plain).font(ClipsFont.read(15)).foregroundStyle(skin(.text))
                .focused($isTyping)
                .padding(.horizontal, 14).frame(height: 46)
                .modifier(FieldFace(isTyping: isTyping))
                .onSubmit { model.startWish() }
                .onExitCommand { isTyping = false }
            if !model.kinds.isEmpty { KindMenu(model: model) }
            LanguageMenu(model: model)
            Button { model.startWish() } label: { Text(model.isStarting ? "Starting" : "Start").frame(minWidth: 52) }
                .buttonStyle(.clipsKey(.main))
                .disabled(model.isStarting || model.wish.trimmingCharacters(in: .whitespaces).isEmpty || !model.can(ClipsAPI.StudioNew.name))
        }
        .frame(width: width)
    }
}

/// Which kind of video a new one is, and the keys that make and change a kind.
private struct KindMenu: View {
    let model: StudioModel

    var body: some View {
        let _ = RenderProbe.hit("clips.kindMenu")
        MenuButton(style: .clipsKey(), items: {
            var items: [MenuButtonItem] = model.kinds.map { kind in .action(kind.title, checked: kind.id == model.wishedKind?.id) { model.choose(kind: kind) } }
            if model.canChangeKinds {
                items += [.divider, .action("New Kind of Video\u{2026}") { model.editKind(new: true) }, .action("Change This Kind\u{2026}") { model.editKind(new: false) }]
            }
            return items
        }) {
            HStack(spacing: 7) {
                Text(verbatim: model.wishedKind?.title ?? "Kind").lineLimit(1).truncationMode(.tail).frame(maxWidth: 150)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
            }
            .fixedSize()
        }
        .accessibilityLabel("Kind of video: \(model.wishedKind?.title ?? "none")")
    }
}

private struct LanguageMenu: View {
    let model: StudioModel

    var body: some View {
        let _ = RenderProbe.hit("clips.languageMenu")
        MenuButton(style: .clipsKey(), items: {
            StudioVoices.languages.map { language in .action(language.name, checked: language.code == model.wishLanguage) { model.wishLanguage = language.code } }
        }) {
            HStack(spacing: 7) {
                Text(verbatim: StudioVoices.language(model.wishLanguage))
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
            }
        }
        .accessibilityLabel("Language: \(StudioVoices.language(model.wishLanguage))")
    }
}

/// A question to begin with. It lies on the table like a cut-out card, and a click makes the video of it.
private struct QuestionPoster: View {
    let question: String
    let place: Int
    let start: () -> Void
    private static let looks: [(ClipsReason, String, Double)] = [(.laugh, "sun.max.fill", -3), (.chat, "cloud.fill", 1.5), (.viewers, "snowflake", -1.5)]
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.questionPoster")
        let look = Self.looks[place % Self.looks.count]
        // lint-rules-ignore: short list (the three questions of the first page)
        Button(action: start) {
            VStack(alignment: .leading, spacing: 0) {
                Image(systemName: look.1).font(.system(size: 54, weight: .black)).foregroundStyle(skin(.ink)).frame(height: 62).accessibilityHidden(true)
                Spacer(minLength: 0)
                Text(verbatim: question).font(.system(size: 18, weight: .heavy, design: .rounded)).tracking(-0.2).foregroundStyle(skin(.ink)).lineLimit(4).minimumScaleFactor(0.8).multilineTextAlignment(.leading)
            }
            .padding(16)
            .frame(width: 168, height: 196, alignment: .topLeading)
            .background(skin(look.0), in: RoundedRectangle(cornerRadius: 24, style: .continuous))
            .rotationEffect(.degrees(isPointed && moves.isFull ? 0 : look.2))
            .scaleEffect(isPointed && moves.isFull ? 1.04 : 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .accessibilityLabel(question)
        .accessibilityHint("Makes a short video that answers it")
    }
}

/// No video yet: three questions to start with, or an own one.
private struct FirstVideo: View {
    let model: StudioModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.firstVideo")
        VStack(spacing: 0) {
            Snip(size: 74, mood: .looks)
            Text("What do you want to know?").font(ClipsFont.page(32)).tracking(-0.8).foregroundStyle(skin(.text)).padding(.top, 26).accessibilityAddTraits(.isHeader)
            Text("A question becomes a short video: a few sentences, each with a picture and its source. It costs nothing.")
                .font(ClipsFont.read(15)).lineSpacing(3).foregroundStyle(skin(.second)).multilineTextAlignment(.center).frame(maxWidth: 430).padding(.top, 10)
            HStack(spacing: 18) {
                // lint-rules-ignore: short list (three questions)
                ForEach(Array(StudioModel.questions(in: model.wishLanguage).enumerated()), id: \.element) { index, question in
                    QuestionPoster(question: question, place: index) { model.start(question, language: model.wishLanguage) }.disabled(model.isStarting)
                }
            }
            .padding(.top, 34)
            NewVideo(model: model, width: 560, hint: "Or your own question").padding(.top, 36)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
