import SwiftUI

/// The place "Videos": all videos of clips, the first step of a new one, or the board of the open one.
struct CompilationPage: View {
    let shell: ShellModel
    let size: CGSize

    private var model: CompilationModel { shell.compilations }

    var body: some View {
        let _ = RenderProbe.hit("clips.compilationPage")
        Group {
            if model.isMissing {
                PageEmpty(title: "Not here yet", fact: "Videos of many clips come with the next update of GenesisTools.", mood: .follows)
            } else {
                switch model.face {
                case .board: board
                case .new: new
                case .list: list
                }
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }

    @ViewBuilder private var board: some View {
        switch model.video {
        case .idle, .loading: PageWaits(title: "Opening the video")
        case .failed(let failure):
            PageFailed(failure: failure) { Task { await model.readVideo() } }
                .overlay(alignment: .topTrailing) { Button("All videos", action: model.leave).buttonStyle(.clipsKey()).padding(24) }
        case .loaded(let video):
            if let post = model.post { PostPage(model: model, page: post, size: size) } else { BoardPage(shell: shell, model: model, video: video, size: size) }
        }
    }

    @ViewBuilder private var new: some View {
        switch shell.clips {
        case .idle, .loading: PageWaits(title: "Reading the clips")
        case .failed(let failure): PageFailed(failure: failure) { Task { await shell.readPage() } }
        case .loaded:
            let cards = model.offered(shell.stage)
            if cards.isEmpty { PageEmpty(title: "No clips yet", fact: "A video is made of clips. Look at a stream first, and keep the clips that you like.", key: "Look at the clips") { shell.go(.clips) } } else { NewVideoPage(shell: shell, model: model, cards: cards, size: size) }
        }
    }

    @ViewBuilder private var list: some View {
        switch model.list {
        case .idle, .loading: PageWaits(title: "Reading the videos")
        case .failed(let failure): PageFailed(failure: failure) { Task { await model.read() } }
        case .loaded(let list): VideoListPage(shell: shell, model: model, list: list, size: size)
        }
    }
}

/// The board: the name of the video, its train, and what holds for all of it.
private struct BoardPage: View {
    let shell: ShellModel
    let model: CompilationModel
    let video: ClipsCompilation
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.boardPage")
        let width = size.width - ClipsMeasure.edge * 2, isSmall = size.width < 680, head: CGFloat = isSmall ? 76 : 116, foot = WholeBar.height(width) + (isSmall ? 12 : 28)
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: isSmall ? 3 : 8) {
                    VideoTitle(title: video.compilation.title, size: isSmall ? 30 : 38) { model.change(.title($0)) }
                    HStack(spacing: 7) {
                        ShapeMenu(model: model, video: video, isSmall: isSmall)
                        Text(verbatim: facts(isSmall)).font(ClipsFont.read(isSmall ? 13 : 15)).foregroundStyle(skin(.second)).lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
                HStack(spacing: 8) {
                    step("arrow.uturn.backward", "Undo", model.undoTitle, act: model.undo)
                    step("arrow.uturn.forward", "Redo", model.redoTitle, act: model.redo)
                    Button(action: model.leave) { if isSmall { Image(systemName: "chevron.left").font(.system(size: 13, weight: .bold)) } else { Text("All videos") } }.buttonStyle(.clipsKey()).instantTooltip("All videos (Esc)").accessibilityLabel("All videos")
                }
                .padding(.top, isSmall ? 0 : 5)
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .padding(.top, isSmall ? 16 : 24)
            .frame(height: head, alignment: .top)
            // The heads of the first row reach over the board, into the air under the words of the page.
            TrainBoard(model: model, video: video, size: CGSize(width: width, height: size.height - head - foot), whole: size.height - head - foot + (shell.work.notice == nil ? 0 : ShellNotice.height)).frame(width: size.width, height: size.height - head - foot)
            WholeBar(model: model, video: video, width: width).padding(.horizontal, ClipsMeasure.edge).frame(height: foot, alignment: .top)
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }

    private func step(_ symbol: String, _ name: String, _ title: String?, act: @escaping () -> Void) -> some View {
        Button(action: act) { Image(systemName: symbol).font(.system(size: 13, weight: .bold)) }.buttonStyle(.clipsKey()).disabled(title == nil).instantTooltip(title ?? "Nothing to \(name.lowercased())").accessibilityLabel(title ?? name)
    }

    private func facts(_ isSmall: Bool) -> String {
        guard !video.entries.isEmpty else { return "No clip yet." }
        let count = "\(NumberWords.of(video.entries.count)) \(video.entries.count == 1 ? "clip" : "clips")", time = ClipsTime.clock(video.durationSec)
        guard !isSmall else { return "\(count.prefix(1).uppercased() + count.dropFirst()), \(time)" }
        // The shape stands before it as a choice of its own.
        let around = video.intro != nil && video.end != nil ? " with the intro and the end" : video.intro != nil ? " with the intro" : video.end != nil ? " with the end" : ""
        return "\(count.prefix(1).uppercased() + count.dropFirst()), \(time)\(around)."
    }
}

/// The shape of the video. The board stays the same in each of them.
private struct ShapeMenu: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let isSmall: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.shapeMenu")
        let format = model.format(video.compilation.format)
        MenuButton(style: .genHoverPlain(), items: {
            model.formats.map { one in .action("\(one.title), \(one.id.replacingOccurrences(of: "x", with: ":"))", checked: one.id == video.compilation.format) { model.change(.format(one.id)) } } + [.divider, .note("The cuts, the words and the sound of each clip stay")]
        }) {
            HStack(spacing: 4) {
                Text(verbatim: "\(format?.title ?? "Shape") \(video.compilation.format.replacingOccurrences(of: "x", with: ":"))").font(ClipsFont.read(isSmall ? 13 : 15))
                Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold))
            }
            .foregroundStyle(skin(.second))
        }
        .padding(.leading, -3)
        .fixedSize()
        .accessibilityLabel("Shape: \(format?.title ?? video.compilation.format)")
    }
}

/// The name of the video. A click makes it a field.
private struct VideoTitle: View {
    let title: String
    let size: CGFloat
    let set: (String) -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var draft: String?
    @State private var isPointed = false
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.videoTitle")
        if let draft {
            TextField("Name of the video", text: Binding(get: { draft }, set: { self.draft = $0 })).textFieldStyle(.plain).font(ClipsFont.page(size)).foregroundStyle(skin(.text)).focused($isTyping).frame(height: size * 1.15)
                .onSubmit(keep).onExitCommand { self.draft = nil }.onChange(of: isTyping) { if !isTyping { keep() } }.onAppear { isTyping = true }
        } else {
            Text(verbatim: title).font(ClipsFont.page(size)).tracking(ClipsFont.tracking(size)).foregroundStyle(skin(.text)).lineLimit(1).minimumScaleFactor(0.62).truncationMode(.tail).frame(height: size * 1.15)
                .overlay(alignment: .bottom) { skin(.text).frame(height: 2).opacity(isPointed ? 0.35 : 0).offset(y: 2) }
                .contentShape(Rectangle()).onHover { isPointed = $0 }.onTapGesture { draft = title }
                .instantTooltip("Click to give it another name")
                .accessibilityAddTraits([.isHeader, .isButton]).accessibilityHint("Click to give it another name").accessibilityAction { draft = title }
        }
    }

    private func keep() {
        let next = draft?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        draft = nil
        if !next.isEmpty, next != title { set(next) }
    }
}
