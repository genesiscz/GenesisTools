import SwiftUI

/// What the check found: does the clip keep the rules of its streamer's programme?
struct CheckResult: View {
    let model: ClipsWindowModel
    @Binding var caption: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.checkResult")
        result
    }

    @ViewBuilder private var result: some View {
        switch model.check {
        case .idle:
            Text("The app reads the text in the picture and compares it with what the streamer asks for.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
        case .loading:
            HStack(spacing: 10) {
                Snip(size: 22, mood: .works)
                Text("Reading the picture").font(ClipsFont.name(13.5)).foregroundStyle(skin(.text))
            }
        case .failed(let failure):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(skin(.warning)).accessibilityHidden(true)
                Text(verbatim: failure.sentence).font(ClipsFont.read(13.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            }
        case .loaded(let check):
            VStack(alignment: .leading, spacing: 9) {
                Text(Self.verdict(check)).font(ClipsFont.part(17)).foregroundStyle(skin(.text))
                ForEach(Array(check.findings.enumerated()), id: \.offset) { _, finding in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Self.glyph(finding.status)
                        Text(verbatim: finding.message.prefix(1).uppercased() + finding.message.dropFirst()).font(ClipsFont.read(13.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                    }
                }
                if !check.suggestedCaption.isEmpty, caption != check.suggestedCaption {
                    Button("Use “\(check.suggestedCaption)”") { caption = check.suggestedCaption }.buttonStyle(.clipsKey())
                }
            }
        }
    }

    private static func verdict(_ check: ClipsCheck) -> String {
        switch check.verdict {
        case "ready": return "Ready to post"
        case "no-rules": return "This streamer has no written rules"
        default:
            let missing = check.findings.count { $0.status == "missing" }
            return "\(Plural.count(missing, "thing")) \(missing == 1 ? "is" : "are") missing"
        }
    }

    @ViewBuilder static func glyph(_ status: String) -> some View {
        switch status {
        case "ok": Image(systemName: "checkmark.circle.fill").foregroundStyle(Color(nsColor: TimelineInk.keptWord)).accessibilityLabel("Fulfilled")
        case "missing": Image(systemName: "xmark.circle.fill").foregroundStyle(.red).accessibilityLabel("Missing")
        default: Image(systemName: "eye.circle").foregroundStyle(.orange).accessibilityLabel("Look yourself")
        }
    }
}

/// Beside the clip: where it is out, with the views that were counted. Without an account the way to one.
struct PublishedDesk: View {
    let model: ClipsWindowModel
    @State private var platform = ""
    @State private var address = ""
    @Environment(\.clipsSkin) private var skin

    private var channels: [ClipsChannel] { model.overview.value?.channels ?? [] }
    private var channel: ClipsChannel? { channels.first { $0.id == model.checkChannel } }
    private var clipID: String? { model.clipID }

    var body: some View {
        let _ = RenderProbe.hit("clips.publishedDesk")
        VStack(alignment: .leading, spacing: 12) {
            if channels.isEmpty {
                NewAccountForm(model: model) { _ in model.runCheck(caption: nil) }
            } else {
                published
            }
            StreamPart(model: model).padding(.top, 10)
        }
        .padding(3)
        .padding(.bottom, 8)
    }

    /// A clip that a person posted by himself: its link is kept, so that its views can be read.
    @ViewBuilder private var published: some View {
        PartTitle("Where is it out?", size: 17)
        let sent = (model.overview.value?.publications ?? []).filter { $0.clipId == clipID }
        ForEach(Array(sent.enumerated()), id: \.offset) { _, item in PublicationRow(item: item, title: channelName(item.channelId)) }
        let platforms = channel?.accounts.map(\.platform) ?? []
        if !platforms.isEmpty {
            Text("Did you post it by hand? Paste its link, and the app counts the views.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 6) {
                ForEach(platforms, id: \.self) { site in
                    Button { platform = site } label: {
                        HStack(spacing: 7) {
                            SiteSign(platform: site, size: 18)
                            Text(verbatim: SiteSign.name(site))
                        }
                    }
                    .buttonStyle(.clipsKey(platform == site ? .main : .quiet)).accessibilityAddTraits(platform == site ? .isSelected : [])
                }
            }
            .onChange(of: platforms, initial: true) { _, known in if !known.contains(platform) { platform = known[0] } }
            HStack(spacing: 8) {
                WrappingField(title: "Link of the post", prompt: "https://…", text: $address)
                Button("Save", action: save).buttonStyle(.clipsKey()).disabled(platform.isEmpty || URL(string: address)?.host == nil)
            }
        }
    }

    private func save() {
        model.publish(platform: platform, address: address.isEmpty ? nil : address)
        address = ""
    }

    private func channelName(_ id: String) -> String { channels.first { $0.id == id }?.name ?? id }
}

struct PublicationRow: View {
    let item: ClipsPublication
    let title: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.publicationRow")
        HStack(spacing: 10) {
            SiteSign(platform: item.platform, size: 24)
            Text(verbatim: title).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(1)
            Spacer(minLength: 8)
            if let views = item.views.last { Text(verbatim: "\(views.count.formatted(.number.locale(Locale(identifier: "en_US")))) views").font(ClipsFont.read(13)).monospacedDigit().foregroundStyle(skin(.second)) }
            if let url = item.url.flatMap(URL.init) { IconButton(systemName: "arrow.up.right", tooltip: "Open the post in the browser", size: 13, tint: skin(.second)) { NSWorkspace.shared.open(url) } }
        }
    }
}
