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
    /// Answers whether the link was saved. The field keeps its text until then, so a failed save costs no second paste.
    let save: (String) -> Task<Bool, Never>
    @State private var text = ""
    @State private var isSaving = false

    var body: some View {
        let _ = RenderProbe.hit("clips.postLinkField")
        HStack(spacing: 8) {
            WrappingField(title: "Link of the post", prompt: "https://…", text: $text)
            Button("Save") {
                guard let address = PostLink.address(text) else { return }
                let sent = text
                isSaving = true
                Task {
                    if await save(address).value, text == sent { text = "" }
                    isSaving = false
                }
            }
            .buttonStyle(.clipsKey()).disabled(isOff || isSaving || PostLink.address(text) == nil)
        }
    }
}

/// On top of Posting after "It is out": that post has no link yet. It goes with "Not now", and the Check page still asks.
struct PostLinkBand: View {
    let model: PostingModel
    let row: ClipsPlanRow
    /// The title of the clip. Two posts of one site can wait, and a link must not land on the other one.
    let clip: String?
    @Environment(\.clipsSkin) private var skin

    static func headline(clip: String?, platform: String) -> String {
        let site = ClipsWords.site(platform)
        guard let clip, !clip.isEmpty else { return "It is out on \(site)" }
        return "\(clip) is out on \(site)"
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.postLinkBand")
        // The field has a row of its own: beside it the name of the clip was cut in the middle, and a link took three lines.
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 14) {
                SiteSign(platform: row.platform, size: 30)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: Self.headline(clip: clip, platform: row.platform)).font(ClipsFont.part(16)).foregroundStyle(skin(.text)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    Text("Paste its link, and the app counts the views.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button("Not now") { model.give(link: nil, to: row) }.buttonStyle(.clipsKey(.quiet)).fixedSize()
            }
            PostLinkField { model.give(link: $0, to: row) }.id(row.id)
        }
        .padding(.leading, 18)
        .padding(.trailing, 16)
        .padding(.vertical, 14)
        .background(skin(.chosenRow), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}
