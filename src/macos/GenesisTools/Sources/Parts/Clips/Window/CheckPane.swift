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
                    if let submit = finding.submit { SubmitKey(submit: submit) }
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

/// The way to a programme's form: a web address opens, any other address is copied.
struct SubmitKey: View {
    let submit: ClipsSubmit
    var style = ClipsKeyStyle.clipsKey()
    @State private var isCopied = false

    var body: some View {
        let _ = RenderProbe.hit("clips.submitKey")
        Group {
            if let form = submit.form {
                Button("Open the form") { NSWorkspace.shared.open(form) }.instantTooltip("Opens \(form.host ?? "the form") in the browser")
            } else {
                Button(isCopied ? "Copied" : "Copy the address") {
                    Clipboard.copy(submit.to)
                    isCopied = true
                    Task {
                        try? await Task.sleep(for: .seconds(2))
                        isCopied = false
                    }
                }
                .instantTooltip(submit.to)
            }
        }
        .buttonStyle(style)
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
        ForEach(sent, id: \.platform) { item in PublicationRow(model: model, item: item, title: channelName(item.channelId)) }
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

/// One place a clip is out: its newest count and how old it is, a key that counts now, and the field for a site that
/// shows no number to this app.
struct PublicationRow: View {
    let model: ClipsWindowModel
    let item: ClipsPublication
    let title: String
    @State private var isCounting = false
    @State private var answer: ClipsWindowModel.ViewCount?
    @State private var typed = ""
    @Environment(\.clipsSkin) private var skin

    private var url: URL? { item.url.flatMap(URL.init) }
    /// These two often show a number only to a person.
    private var mayHideNumbers: Bool { item.platform == "instagram" || item.platform == "tiktok" }
    private var hint: String? {
        if case .gaveNone(let words) = answer { return words }
        guard mayHideNumbers, item.views.isEmpty else { return nil }
        return "\(ClipsWords.site(item.platform)) may give no number. Read it on the post and write it here."
    }

    static func number(_ count: Int) -> String { count.formatted(.number.locale(Locale(identifier: "en_US"))) }
    /// The field stays for a site that hides its number, so that a later count can be written too.
    private var asksNumber: Bool { mayHideNumbers || (answer != nil && answer != .counted) }

    /// "12,300", "12 300" and "12300" are one number; "1.5" and anything else is none.
    static func count(_ text: String) -> Int? {
        let typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let groups = typed.split(omittingEmptySubsequences: false) { $0.isWhitespace || $0 == "," || $0 == "." }
        guard let first = groups.first, !first.isEmpty, groups.count == 1 || (first.count <= 3 && groups.dropFirst().allSatisfy { $0.count == 3 }),
              Set(typed.filter { !$0.isNumber }).count <= 1, groups.allSatisfy({ $0.allSatisfy { $0.isASCII && $0.isNumber } }) else { return nil }
        return Int(groups.joined())
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.publicationRow")
        VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 10) {
                SiteSign(platform: item.platform, size: 24)
                Text(verbatim: title).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(1)
                Spacer(minLength: 8)
                if let url { IconButton(systemName: "arrow.up.right", tooltip: "Open the post in the browser", size: 13, tint: skin(.second)) { NSWorkspace.shared.open(url) } }
            }
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                if let views = item.views.last {
                    Text(verbatim: "\(Self.number(views.count)) \(views.count == 1 ? "view" : "views")").font(ClipsFont.read(13.5)).monospacedDigit().foregroundStyle(skin(.text))
                    LiveAgo(date: ClipsTime.date(views.at), format: { "counted \($0)" }).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                } else {
                    Text("Not counted yet").font(ClipsFont.read(13)).foregroundStyle(skin(.second))
                }
                Spacer(minLength: 8)
                if url != nil {
                    Button(isCounting ? "Counting" : "Count now", action: countNow).buttonStyle(.clipsKey()).disabled(isCounting)
                }
            }
            if let hint {
                Text(verbatim: hint).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
            if case .failed(let failure) = answer {
                FailureInline(failure.report("Count the views"), form: .compact, identifier: "clips-views-failure") { countNow() }
            }
            if asksNumber {
                HStack(spacing: 8) {
                    WrappingField(title: "Number of views", prompt: "1200", text: $typed, done: write)
                    Button("Save number", action: write).buttonStyle(.clipsKey()).disabled(Self.count(typed) == nil)
                }
            }
        }
    }

    private func countNow() {
        isCounting = true
        Task {
            answer = await model.countViews(of: item)
            isCounting = false
        }
    }

    private func write() {
        guard let count = Self.count(typed) else { return }
        model.writeViews(of: item, count: count)
        typed = ""
        answer = nil
    }
}
