import SwiftUI

/// The window: the side list, the page in the middle and the clip on its stage.
struct ShellView: View {
    let shell: ShellModel
    @Environment(\.colorScheme) private var face
    @GenReduceMotion private var reduceMotion
    @State private var isOver = false

    var body: some View {
        let _ = RenderProbe.hit("clips.shellView")
        GeometryReader { window in
            let layout = ShellLayout(size: window.size, isListHidden: shell.isListHidden)
            Group {
                switch shell.inner {
                case nil: home(layout)
                case .clip: ClipPage(shell: shell)
                case .recording: home(layout)
                case .text(let id):
                    if let card = shell.card(id), let post = shell.text { TextPage(shell: shell, layout: layout, card: card, post: post) } else { MissingPage(shell: shell, title: "Text to post", words: "This clip is gone.") }
                }
            }
            .frame(width: window.size.width, height: window.size.height, alignment: .topLeading)
            .accessibilityHidden(shell.showsWork)
            .overlay(alignment: .bottomLeading) {
                ZStack(alignment: .bottomLeading) {
                    if shell.showsWork {
                        Color.black.opacity(face == .dark ? 0.38 : 0.12).contentShape(Rectangle()).onTapGesture { shell.showsWork = false }.transition(.opacity)
                        WorkPanel(shell: shell, room: window.size).padding(14).transition(.scale(scale: 0.4, anchor: .bottomLeading).combined(with: .opacity))
                    }
                }
                .frame(width: window.size.width, height: window.size.height, alignment: .bottomLeading)
                .allowsHitTesting(shell.showsWork)
                .animation(GenMotion.animation(expanding: shell.showsWork, reduceMotion: reduceMotion), value: shell.showsWork)
            }
        }
        .overlay { if isOver { DropSign(owner: shell.dropOwner).transition(.opacity) } }
        .overlay { if shell.can(ClipsAPI.AddClip.name) { MovieDrop(take: shell.drop) { over in withAnimation(reduceMotion ? nil : ClipsMotion.stageFade) { isOver = over } } } }
        .ignoresSafeArea()
        .background(shell.choices.skin(.window).ignoresSafeArea())
        .environment(\.clipsSkin, shell.choices.skin)
        .environment(\.clipsMotion, shell.choices.motion)
        .environment(\.clipsIsLookedAt, shell.attention.isLookedAt)
        .modifier(OffersGoOn(shell: shell))
        .titlebarZone()
        .modifier(ShellSheets(model: shell.work))
    }

    private func home(_ layout: ShellLayout) -> some View {
        HStack(spacing: 0) {
            if !shell.isListHidden { SideList(shell: shell, isNarrow: layout.isNarrow).frame(width: layout.list) }
            VStack(spacing: 0) {
                page(layout)
                    .frame(width: hasStage || hasRoom ? layout.middle() : layout.size.width - layout.list, height: room(layout))
                ShellNotice(shell: shell)
            }
            .padding(.top, layout.head)
            .overlay(alignment: .topLeading) {
                if shell.isListHidden {
                    HStack(spacing: 6) {
                        IconButton(systemName: "sidebar.left", tooltip: "Show the list (⌃⌘S)") { shell.isListHidden = false }
                        IconButton(systemName: VoicesKey.symbol, tooltip: VoicesKey.tooltip) { shell.studio.openVoices() }
                    }
                    .foregroundStyle(shell.choices.skin(.second)).padding(.leading, 92).padding(.top, 13)
                }
            }
            if let recording = shell.recording, recording.isInFront {
                MomentStage(shell: shell, model: recording, clip: layout.clip).frame(width: layout.stage, height: layout.size.height)
            } else if hasStage {
                // The way back from the editor builds the whole window. The page that a person goes back to comes first.
                BuiltInTurn(place: 0) { stage(layout) } waiting: { stageCard.map { shell.choices.skin($0.reason, .room) } ?? shell.choices.skin(.window) }
                    .frame(width: layout.stage, height: layout.size.height)
            } else if hasRoom { CompilationRoom(shell: shell, layout: layout) }
        }
    }

    private func stage(_ layout: ShellLayout) -> some View {
        StagePane(shell: shell, clip: layout.clip, card: stageCard, keys: { card in
            if card.gone != nil {
                GoneKeys(shell: shell, card: card)
            } else if !card.isShown {
                UnmadeKeys(shell: shell, card: card)
            } else if shell.recording != nil {
                ClipKeys(shell: shell, card: card, width: layout.clip.width)
            } else if shell.place == .studio {
                StudioKeys(shell: shell)
            } else if shell.place == .posting, shell.pickedClip == nil, let post = shell.posting.card {
                PostKeys(shell: shell, post: post, width: layout.clip.width)
            } else if shell.place == .looks {
                TryKeys(shell: shell, card: card)
            } else if case .streamer = shell.place, shell.person?.tab == .moments {
                WalkKeys(shell: shell)
            } else { ClipKeys(shell: shell, card: card, width: layout.clip.width) }
        }, over: {
            if shell.place == .looks, shell.recording == nil {
                if let movie = shell.looks.previewMovie { LoopingMovie(url: movie, middle: 0.5) }
                if shell.looks.tab == .effects { EffectOnStage(shell: shell, seen: shell.looks.seen) }
            }
        })
    }

    /// A video of clips has a room of its own at the right, in its own shape.
    private var hasRoom: Bool { shell.place == .compilations && shell.recording == nil && shell.compilations.hasRoom }

    private var hasStage: Bool {
        if let recording = shell.recording { return recording.isInFront || shell.onStage != nil }
        return switch shell.place {
        case .today: shell.today.value != nil && !shell.order.isEmpty
        case .clips: !(shell.clips.value ?? []).isEmpty
        case .streamer: shell.onStage != nil && shell.person?.tab != .viewers
        case .looks: shell.onStage != nil
        case .studio: stageCard != nil
        case .posting: shell.posting.face == .week && !shell.invitesPosts && (shell.posting.card != nil || shell.pickedClip != nil) && shell.onStage != nil
        default: false
        }
    }

    /// The strip of a message takes its own room, and the page is laid out above it.
    private func room(_ layout: ShellLayout) -> CGFloat { layout.room(withMessage: shell.work.notice != nil) }

    private var stageCard: ClipCard? { shell.place == .studio ? shell.studio.card(like: shell.card(shell.studio.studio?.clipId)) : shell.onStage }

    @ViewBuilder private func page(_ layout: ShellLayout) -> some View {
        let width = hasStage || hasRoom ? layout.middle() : layout.size.width - layout.list
        if let recording = shell.recording {
            RecordingPage(shell: shell, model: recording, size: CGSize(width: width, height: room(layout)))
        } else {
            home(width, layout)
        }
    }

    @ViewBuilder private func home(_ width: CGFloat, _ layout: ShellLayout) -> some View {
        switch shell.place {
        case .today: TodayPage(shell: shell, size: CGSize(width: width, height: room(layout)))
        case .browse: BrowsePage(shell: shell, model: shell.browse, size: CGSize(width: width, height: room(layout)))
        case .streamer(let slug):
            if let person = shell.person, person.slug == slug { PersonPage(shell: shell, model: person, size: CGSize(width: width, height: room(layout))) } else { PageWaits(title: "Looking him up") }
        case .looks: LooksPage(shell: shell, size: CGSize(width: width, height: room(layout)))
        case .posting: PostingPage(shell: shell, size: CGSize(width: width, height: room(layout)))
        case .clips: WallPage(shell: shell, size: CGSize(width: width, height: room(layout)))
        case .compilations: CompilationPage(shell: shell, size: CGSize(width: width, height: room(layout)))
        case .studio: StudioPage(shell: shell, size: CGSize(width: width, height: room(layout)))
        }
    }
}

/// The page of one clip: the editor, with the way back over its left part.
struct ClipPage: View {
    let shell: ShellModel

    var body: some View {
        let _ = RenderProbe.hit("clips.clipPage")
        WorkPane(model: shell.work, back: { shell.close() }) { ShellNotice(shell: shell).frame(maxWidth: 640) }
    }
}

/// The head of a page that was opened over a place. It starts beside the window's own buttons.
struct BackBar<Tools: View>: View {
    let shell: ShellModel
    let title: String
    let words: String
    /// A page inside the page goes back to it first.
    let back: (() -> Void)?
    @ViewBuilder let tools: Tools
    @Environment(\.clipsSkin) private var skin

    init(shell: ShellModel, title: String, words: String, back: (() -> Void)? = nil, @ViewBuilder tools: () -> Tools) {
        self.back = back
        self.shell = shell
        self.title = title
        self.words = words
        self.tools = tools()
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.backBar")
        HStack(spacing: 12) {
            Button { if let back { back() } else { shell.close() } } label: { Image(systemName: "chevron.left").font(.system(size: 13, weight: .bold)) }
                .buttonStyle(.clipsKey())
                .instantTooltip("Back (Esc)")
                .accessibilityLabel("Back")
            // The title is what a person looks for, so the small words give way first, then its size.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    name(24)
                    Text(verbatim: words).font(ClipsFont.read(13.5)).foregroundStyle(skin(.second)).lineLimit(1)
                }
                name(24)
                name(19)
            }
            .allowsHitTesting(false)
            Spacer(minLength: 8)
            tools
        }
        .foregroundStyle(skin(.text))
        .padding(.leading, 96)
        .padding(.trailing, 24)
        .frame(height: 56)
    }

    private func name(_ size: CGFloat) -> some View { Text(verbatim: title).font(.system(size: size, weight: .heavy, design: .rounded)).tracking(-0.43).lineLimit(1) }
}

extension BackBar where Tools == EmptyView {
    init(shell: ShellModel, title: String, words: String) { self.init(shell: shell, title: title, words: words) { EmptyView() } }
}

/// A place whose page is not built yet says so.
struct MissingPage: View {
    let shell: ShellModel
    let title: String
    let words: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.missingPage")
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: title).font(ClipsFont.page(38)).tracking(-0.95)
            Text(verbatim: words.isEmpty ? "This page is not built yet." : words).font(ClipsFont.read(15)).foregroundStyle(skin(.second))
            if shell.inner != nil { Button("Back") { shell.close() }.buttonStyle(.clipsKey()) }
        }
        .foregroundStyle(skin(.text))
        .padding(.horizontal, 24)
        .padding(.top, shell.inner == nil ? 26 : 60)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}
