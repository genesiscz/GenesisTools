import GenesisKitEditing
import SwiftUI

/// What goes out with a video: its picture at the left, its title and its text at the right. Nothing is posted here.
struct PostPage: View {
    let model: CompilationModel
    @Bindable var page: VideoPostModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.postPage")
        switch page.post {
        case .idle, .loading: PageWaits(title: "Drawing three pictures")
        case .failed(let failure):
            PageFailed(failure: failure) { Task { await page.read() } }
                .overlay(alignment: .topTrailing) { back.padding(24) }
        case .loaded(let post): loaded(post)
        }
    }

    private var back: some View {
        Button("Back to the board", action: model.closePost).buttonStyle(.clipsKey()).instantTooltip("Back to the board (Esc)")
    }

    private func loaded(_ post: VideoPost) -> some View {
        let isWide = size.width >= 900
        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 10) {
                Text("Title, text and thumbnail").font(ClipsFont.page(isWide ? 30 : 24)).foregroundStyle(skin(.text)).lineLimit(1).minimumScaleFactor(0.7).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 0)
                if model.isFinished, let clip = model.open?.clipId {
                    Button("Post it") {
                        page.keepWords()
                        model.postClip(clip)
                    }
                    .buttonStyle(.clipsKey(.main)).instantTooltip("Shows what would go out. Nothing is posted before you say so")
                }
                back
            }
            if isWide {
                HStack(alignment: .top, spacing: 26) {
                    scroll { PostPicture(model: model, page: page, post: post) }.frame(width: (size.width - ClipsMeasure.edge * 2 - 26) * 0.55)
                    PostWords(page: page, post: post)
                }
            } else {
                scroll {
                    VStack(alignment: .leading, spacing: 18) {
                        PostPicture(model: model, page: page, post: post)
                        PostWords(page: page, post: post).frame(height: 460)
                    }
                }
            }
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .padding(.vertical, 20)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .onDisappear { page.keepWords() }
    }

    private func scroll(@ViewBuilder _ content: () -> some View) -> some View {
        ScrollView(.vertical) { content().padding(.horizontal, 4).padding(.bottom, 12) }.scrollIndicators(.never).padding(.horizontal, -4)
    }
}
