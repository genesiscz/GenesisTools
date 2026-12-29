import SwiftUI

/// What just happened, in a strip of its own under the page, so that it never lies over a key. It leaves by itself after six
/// seconds; an error and a question stay until a click.
struct ShellNotice: View {
    static let height: CGFloat = 68
    static let stays = Duration.seconds(6)

    let shell: ShellModel
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var showsDetail = false

    var body: some View {
        let _ = RenderProbe.hit("clips.shellNotice")
        let notice = shell.work.notice
        ZStack {
            if let notice {
                let told = PlainWords(notice.text, instead: notice.isError ? "That did not work." : notice.text)
                HStack(spacing: 12) {
                    if notice.isError { Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 13)).foregroundStyle(skin(.warning)).accessibilityHidden(true) }
                    Text(verbatim: told.sentence).font(ClipsFont.label(13.5)).foregroundStyle(skin(.text)).lineLimit(2)
                    if let detail = notice.detail ?? told.detail {
                        DetailKey(text: detail, isOpen: $showsDetail)
                    }
                    if let link = notice.link { Button(link.title) { shell.follow(link) }.buttonStyle(.clipsKey(.main)).fixedSize() }
                    Button { shell.work.notice = nil } label: { Image(systemName: "xmark").font(.system(size: 10, weight: .bold)).frame(width: 20, height: 20) }
                        .buttonStyle(.genHoverPlain()).instantTooltip("Close this message").accessibilityLabel("Close this message")
                }
                .padding(.horizontal, 16)
                .frame(maxWidth: 640)
                .frame(height: 44)
                .background(skin(.key), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                .transition(.opacity)
                .padding(.horizontal, ClipsMeasure.edge)
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: notice == nil ? 0 : Self.height)
        // The page ends here: without the line a card that is cut by the end of the page looks covered by the message.
        .overlay(alignment: .top) { if notice != nil { skin(.hairline).frame(height: 1) } }
        .clipped()
        .animation(moves.animation(ClipsMotion.fade), value: notice?.id)
        .task(id: notice?.id) {
            guard let notice, notice.leavesByItself else { return }
            try? await Task.sleep(for: Self.stays)
            if !Task.isCancelled, shell.work.notice?.id == notice.id, !showsDetail { shell.work.notice = nil }
        }
    }
}

/// "Show details", and behind it what the program said, word for word, to read and to copy.
struct DetailKey: View {
    let text: String
    @Binding var isOpen: Bool
    @State private var own = false

    init(text: String, isOpen: Binding<Bool>? = nil) {
        self.text = text
        _isOpen = isOpen ?? .constant(false)
        isBound = isOpen != nil
    }

    private let isBound: Bool
    private var shows: Binding<Bool> { isBound ? $isOpen : $own }

    var body: some View {
        Button("Show details") { shows.wrappedValue = true }.buttonStyle(.clipsKey()).fixedSize().popover(isPresented: shows, arrowEdge: .top) { DetailText(text: text) }
    }
}

private struct DetailText: View {
    let text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ScrollView { Text(verbatim: text).font(.system(size: 12, design: .monospaced)).textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading) }.frame(width: 440, height: 160)
            Button("Copy") { Clipboard.copy(text) }.controlSize(.small)
        }
        .padding(16)
    }
}

/// The last Keep or Drop and the way back from it, beside the head of a page. ⌘Z does the same.
struct UndoKey: View {
    let shell: ShellModel

    var body: some View {
        let _ = RenderProbe.hit("clips.undoKey")
        if let title = shell.undoTitle { Button(title) { shell.undo() }.buttonStyle(.clipsKey()).fixedSize().instantTooltip("⌘Z") }
    }
}
