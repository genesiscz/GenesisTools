import SwiftUI

/// The public link of a post that a person finished by hand. The app reads the views from it.
enum PostLink {
    /// The address in a pasted text, or nil when it is none. A site also shows its links without "https".
    static func address(_ text: String) -> String? {
        let bare = text.trimmingCharacters(in: .whitespacesAndNewlines), full = bare.contains("://") ? bare : "https://\(bare)"
        guard !bare.contains(where: \.isWhitespace), let url = URL(string: full), ["https", "http"].contains(url.scheme?.lowercased()), let host = url.host,
              host.contains("."), url.path.count > 1 else { return nil }
        return full
    }
}

/// The field for that link, with its key.
struct PostLinkField: View {
    var isOff = false
    let save: (String) -> Void
    @State private var text = ""

    var body: some View {
        let _ = RenderProbe.hit("clips.postLinkField")
        HStack(spacing: 8) {
            WrappingField(title: "Link of the post", prompt: "https://…", text: $text)
            Button("Save") {
                guard let address = PostLink.address(text) else { return }
                save(address)
                text = ""
            }
            .buttonStyle(.clipsKey()).disabled(isOff || PostLink.address(text) == nil)
        }
    }
}

/// On top of Posting after "It is out": that post has no link yet. It goes with "Not now", and the Check page still asks.
struct PostLinkBand: View {
    let model: PostingModel
    let row: ClipsPlanRow
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.postLinkBand")
        HStack(spacing: 14) {
            SiteSign(platform: row.platform, size: 30)
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: "It is out on \(ClipsWords.site(row.platform))").font(ClipsFont.part(16)).foregroundStyle(skin(.text)).lineLimit(1)
                Text("Paste its link, and the app counts the views.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            PostLinkField { model.give(link: $0, to: row) }.frame(maxWidth: 330).id(row.id)
            Button("Not now") { model.give(link: nil, to: row) }.buttonStyle(.clipsKey(.quiet)).fixedSize()
        }
        .padding(.leading, 18)
        .padding(.trailing, 16)
        .frame(minHeight: 72)
        .background(skin(.chosenRow), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}
