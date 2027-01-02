import SwiftUI

/// The clip exactly as it will be posted, as large as its place. What a person chose on it has a frame with grips, and a small
/// bar with the values that he changes most.
struct EditorStage: View {
    let model: ClipsWindowModel
    @Environment(\.clipsSkin) private var skin
    private struct Rest: Equatable { let second: Double; let isPlaying: Bool }

    var body: some View {
        let _ = RenderProbe.hit("clips.editorStage")
        GeometryReader { place in
            let shape = RoundedRectangle(cornerRadius: min(28, place.size.width * 0.082), style: .continuous), poster = model.around?.card()?.still
            ZStack {
                Color.black
                if model.showsSource {
                    // The player shows the source beside it now, so the clip stands still here.
                    if let still = model.edit.picture { Image(decorative: still, scale: 1).resizable() } else { ClipsPicture(filling: poster, pixels: 1400) }
                } else if model.isLive, let desk = model.desk {
                    // The frames of the texts are drawn here, so the desk shows only the hands of the tools that it owns.
                    desk.stage(open: model.tool.flatMap { ClipTools.own.contains($0) ? nil : $0 })
                        // A click on the picture itself takes the part of the stream that shows there.
                        .simultaneousGesture(SpatialTapGesture().onEnded { model.press(x: $0.location.x / place.size.width, y: $0.location.y / place.size.height) })
                    PictureEdit(model: model)
                } else {
                    PlayerSurface(player: model.player)
                    // The clip as its card shows it, until the first picture of this second is drawn. Else the stage is black.
                    if model.isFirstPictureDue { ClipsPicture(filling: poster, pixels: 1400).background(.black) }
                    PictureEdit(model: model)
                    PlayerState(player: model.player, from: model.clip.value?.clip.source.fromSec ?? 0)
                }
            }
            .frame(width: place.size.width, height: place.size.height)
            .clipShape(shape)
            .overlay(shape.strokeBorder(.white.opacity(0.24), lineWidth: 0.5).allowsHitTesting(false))
            .overlay(alignment: .topTrailing) { if !model.isLive { PreviewState(preview: model.preview).padding(10) } }
            .overlay(alignment: .top) { DrawingMark(edit: model.edit).padding(.top, 10) }
            .background(shape.fill(.black).shadow(color: skin(.stageShadow), radius: 20, y: 14))
            .contentShape(shape)
            .simultaneousGesture(SpatialTapGesture().onEnded { if !model.isLive, !model.showsSource { model.press(x: $0.location.x / place.size.width, y: $0.location.y / place.size.height) } })
            .overlay { QuickBar(model: model, size: place.size) }
            // After the tap of the stage, so a press on a key is only that.
            .overlay(alignment: .bottom) {
                if model.preview.canSwitch {
                    CompareKeys(model: model).padding(.bottom, 12)
                } else if model.preview.compares, let failure = model.preview.withoutFailure {
                    Text(verbatim: failure.sentence).font(ClipsFont.label(12)).foregroundStyle(.white)
                        .padding(.horizontal, 11).padding(.vertical, 7)
                        .background(.black.opacity(0.72), in: Capsule())
                        .instantTooltip(failure.detail)
                        .padding(.bottom, 12)
                }
            }
        }
        .onChange(of: model.desk?.chosen) { _, next in model.follow(desk: next) }
        .onChange(of: model.desk?.chosenWords) { _, next in model.follow(words: next) }
        .onChange(of: model.chosenWordSeconds) { _, next in
            // While the text is read again nothing is chosen there, and that is no wish of anybody.
            if let desk = model.desk, !desk.words.isEmpty { desk.chosenWords = next }
        }
        .task(id: Rest(second: model.showsSource ? (model.player.second * 5).rounded() / 5 : -1, isPlaying: model.player.isPlaying)) {
            // While the source is in front, a still says what the clip shows at that second.
            guard model.showsSource, !model.player.isPlaying else { return }
            try? await Task.sleep(for: .milliseconds(150))
            if !Task.isCancelled { model.edit.ask(model.player.second) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(model.clip.value?.clip.title ?? "The clip")
        .accessibilityAction { model.player.toggle() }
    }
}

/// The picture is older than the clip. It says so when that lasts longer than a glance, and it covers and dims nothing else:
/// on a busy Mac a person took the old picture for the answer to his change.
struct DrawingMark: View {
    let edit: ClipEdit
    @State private var isShown = false
    @Environment(\.accessibilityReduceMotion) private var isStill
    static let after = Duration.milliseconds(500)

    var body: some View {
        let _ = RenderProbe.hit("clips.drawingMark")
        ZStack {
            if isShown {
                HStack(spacing: 7) {
                    if isStill { Snip(size: 14) } else { SnipAtWork(size: 14).frame(width: 14, height: 17.5) }
                    Text("Drawing the change").font(ClipsFont.label(12)).foregroundStyle(.white).lineLimit(1).fixedSize()
                }
                .padding(.horizontal, 11).frame(height: 26)
                .background(.black.opacity(0.62), in: Capsule())
                .transition(.opacity)
            }
        }
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
        .accessibilityHidden(!isShown)
        .task(id: edit.isBehind) {
            if edit.isBehind { try? await Task.sleep(for: Self.after) }
            guard !Task.isCancelled else { return }
            withAnimation(isStill ? nil : .easeOut(duration: 0.16)) { isShown = edit.isBehind }
        }
    }
}

/// That the clip is made again, or why it could not be.
private struct PreviewState: View {
    let preview: ClipPreview
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.previewState")
        if preview.picture == .result, let failure = preview.failure {
            Button { preview.retry() } label: { Image(systemName: "arrow.clockwise").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.warning)).frame(width: 26, height: 26).background(.black.opacity(0.6), in: Circle()) }
                .buttonStyle(.genHoverPlain())
                .instantTooltip("\(failure.sentence) Click to try again.")
                .accessibilityLabel("Try again. \(failure.sentence)")
        } else if preview.picture == .result, preview.isRendering {
            ProgressView().controlSize(.small).padding(5).background(.black.opacity(0.6), in: Circle()).environment(\.colorScheme, .dark).instantTooltip("The clip is made with your changes").accessibilityLabel("The clip is made with your changes")
        }
    }
}

/// What stands over a movie that is not there yet, or that cannot play here.
struct PlayerState: View {
    let player: ClipsPlayer
    /// The second of the recording at which the movie begins: a clip has a clock of its own.
    var from = 0.0

    var body: some View {
        let _ = RenderProbe.hit("clips.playerState")
        Group {
            switch player.status {
            case .ready: EmptyView()
            case .loading where player.holdsPicture: EmptyView()
            case .empty, .loading: ProgressView().controlSize(.small)
            case .unavailable(let sentence, let page): PlayerUnavailable(sentence: sentence, page: page, second: from + player.second)
            }
        }
        .environment(\.colorScheme, .dark)
    }
}
