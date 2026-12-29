import GenesisKitBase
import SwiftUI

/// The title and the text. They are saved when the field is left.
struct PostWords: View {
    @Bindable var page: VideoPostModel
    let post: VideoPost
    @Environment(\.clipsSkin) private var skin
    @FocusState private var field: Field?

    private enum Field { case title, text }

    var body: some View {
        let _ = RenderProbe.hit("clips.postWords")
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Text("Title").font(ClipsFont.label(12.5)).foregroundStyle(skin(.second))
                Spacer(minLength: 0)
                Text(verbatim: "\(page.title.count) of 100").font(ClipsFont.read(11.5)).foregroundStyle(page.title.count > 100 ? skin(.text) : skin(.third))
                if post.titles.count > 1 {
                    MenuButton(style: .genHoverPlain(), items: {
                        post.titles.map { one in
                            .action(one, checked: one == page.title) {
                                page.title = one
                                page.keepWords()
                            }
                        }
                    }) { Text("Other titles").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)) }
                        .fixedSize()
                }
            }
            TextField("Title of the video", text: $page.title).textFieldStyle(.plain).font(ClipsFont.read(15)).foregroundStyle(skin(.text)).focused($field, equals: .title).onSubmit(page.keepWords)
                .padding(.horizontal, 12).frame(height: 38).background(box)
            Text("Text").font(ClipsFont.label(12.5)).foregroundStyle(skin(.second)).padding(.top, 4)
            TextEditor(text: $page.text).font(ClipsFont.read(13.5)).foregroundStyle(skin(.text)).scrollContentBackground(.hidden).focused($field, equals: .text)
                .padding(10).background(box).frame(maxHeight: .infinity).accessibilityLabel("Text of the video")
            Text(verbatim: note).font(ClipsFont.read(12)).foregroundStyle(skin(.third)).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 8) {
                Button("Copy the title") { Clipboard.copy(page.title) }.buttonStyle(.clipsKey(.room))
                Button("Copy the text") { Clipboard.copy(page.text) }.buttonStyle(.clipsKey(.room))
                Spacer(minLength: 0)
                if page.title != post.made.title || page.text != post.made.text {
                    Button("As made", action: page.asMade).buttonStyle(.clipsKey()).instantTooltip("Your words go away, and the title and the text follow the clips again")
                }
            }
        }
        .onChange(of: field) { page.keepWords() }
    }

    private var box: some View { RoundedRectangle(cornerRadius: 12, style: .continuous).fill(skin(.text).opacity(0.06)) }

    private var note: String {
        post.chapters.isEmpty ? "\(post.source) It has no chapter lines: YouTube wants three chapters of 10 s or more, of a video that is drawn." : post.source
    }
}
