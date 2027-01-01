import SwiftUI

struct SiteColumn: View {
    let post: PublishModel
    /// The programme that pays for clips of this streamer.
    var program: String?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.siteColumn")
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                PartTitle("Where", size: 16)
                Spacer()
                if post.channels.count > 1 {
                    MenuButton(items: { post.channels.map { channel in MenuButtonItem.action(channel.name, checked: channel.id == post.channel) { post.channel = channel.id } } }) {
                        HStack(spacing: 6) { Text(verbatim: post.channelName).font(ClipsFont.name(13)); Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)) }.foregroundStyle(skin(.second))
                    }
                }
            }
            .padding(.bottom, -2)
            if post.asksForLabel { PaidQuestion(post: post) }
            // The same rule at every site is one rule, so it stands once over them.
            let shared = program == nil ? [] : ProgramRules.shared(post.sites)
            if let program, !shared.isEmpty { ProgramCard(program: program, rules: shared) }
            ForEach(post.sites) { SiteCard(post: post, site: $0, program: program, shared: shared) }
            if let failure = post.publishers.failure { Text(verbatim: failure.sentence).font(ClipsFont.read(13)).foregroundStyle(skin(.warning)).fixedSize(horizontal: false, vertical: true) }
            if post.channel == nil, !post.sites.isEmpty { Text("Connect asks for the name of your account, and then you sign in.").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
            if let failure = post.failure { Text(verbatim: failure.sentence).font(ClipsFont.read(13)).foregroundStyle(skin(.warning)) }
        }
    }
}

/// A question that the law or a programme asks. Nothing is chosen for him, and the answers look alike.
private struct Question<Answers: View>: View {
    let title: String
    let words: String
    @ViewBuilder let answers: Answers
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.question")
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: title).font(ClipsFont.part(15)).foregroundStyle(skin(.ink))
            Text(verbatim: words).font(ClipsFont.read(12.5)).foregroundStyle(skin(.ink)).fixedSize(horizontal: false, vertical: true)
            FlowRow(gap: 9) { answers }.padding(.top, 7).padding(.bottom, 3)
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(skin(.laugh), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

private struct PaidQuestion: View {
    let post: PublishModel

    var body: some View {
        let _ = RenderProbe.hit("clips.paidQuestion")
        if post.label == nil {
            Question(title: "Does somebody pay for this clip?", words: "A programme pays for clips of him, so the post needs a label. Only you know which one.") {
                ForEach(PublishModel.labels, id: \.0) { label in Button(label.1) { post.set(label: label.0) }.buttonStyle(.clipsKey(.paper)) }
            }
        } else {
            Answered(name: "Label", value: PublishModel.labels.first { $0.0 == post.label }?.1 ?? "", choices: PublishModel.labels.map { ($0.0, $0.1, nil) }) { post.set(label: $0) }
        }
    }
}

/// An answer that stands, with the way to another one.
private struct Answered: View {
    let name: String
    let value: String
    let choices: [(id: String, title: String, blocked: String?)]
    let choose: (String) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.answered")
        HStack(spacing: 8) {
            Text(verbatim: name).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
            Spacer(minLength: 0)
            // lint-rules-ignore: short list (one to three fields of a site)
            MenuButton(items: { choices.map { choice in
                MenuButtonItem.action(choice.blocked.map { "\(choice.title) (\($0))" } ?? choice.title, checked: choice.title == value, enabled: choice.blocked == nil) { choose(choice.id) }
            } }) {
                HStack(spacing: 6) {
                    Text(verbatim: value).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).lineLimit(1)
                    Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold)).foregroundStyle(skin(.second))
                }
            }
            .accessibilityLabel("\(name): \(value)")
        }
    }
}

/// What a programme that pays asks of a clip.
enum ProgramRules {
    /// What src/clips/lib/rules-check.ts asks for a programme.
    static let demands: Set<String> = ["platform", "screen", "hashtag", "mention", "bio", "submit"]

    /// What the head of a programme's card says. A rule that only a person can check is not done.
    static func standing(_ statuses: [String]) -> String {
        let missing = statuses.count { $0 == "missing" }, open = statuses.count { $0 != "ok" && $0 != "missing" }
        return missing > 0 ? "\(missing) missing" : open > 0 ? "\(open) to look at" : "All done"
    }

    static func own(_ site: PublishModel.Site) -> [ClipsCheck.Finding]? { site.preview.value?.findings.filter { demands.contains($0.rule) } }

    /// The rules that stand the same at every site that is switched on.
    static func shared(_ sites: [PublishModel.Site]) -> [ClipsCheck.Finding] {
        let known = sites.filter(\.isOn).compactMap(own)
        guard known.count > 1, let first = known.first else { return [] }
        return first.filter { rule in known.allSatisfy { $0.contains(rule) } }
    }
}

/// One rule of a programme or a site: done, missing, or something that only he can look at.
private struct RuleRow: View {
    let finding: ClipsCheck.Finding
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.ruleRow")
        let (symbol, colour, says) = switch finding.status {
        case "ok": ("checkmark", ClipsSkin.Role.second, "done")
        case "missing": ("exclamationmark.triangle.fill", .warning, "missing")
        default: ("eye.fill", .second, "look at it")
        }
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol).font(.system(size: 10.5, weight: .bold)).foregroundStyle(skin(colour)).frame(width: 14).accessibilityLabel(says)
            Text(verbatim: finding.message.prefix(1).uppercased() + finding.message.dropFirst()).font(ClipsFont.read(12.5)).foregroundStyle(finding.status == "missing" ? skin(.text) : skin(.second)).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
        if let submit = finding.submit { SubmitKey(submit: submit).padding(.leading, 22) }
    }
}

/// Without its rules the programme does not pay, so the whole list stands there, also what is done already.
private struct ProgramCard: View {
    let program: String
    let rules: [ClipsCheck.Finding]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.programCard")
        let missing = rules.count { $0.status == "missing" }
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: "What \(program) asks for").font(ClipsFont.name(14.5)).foregroundStyle(skin(.text))
                Spacer(minLength: 8)
                Text(verbatim: ProgramRules.standing(rules.map(\.status))).font(ClipsFont.name(12)).foregroundStyle(missing == 0 ? skin(.second) : skin(.warning))
            }
            ForEach(Array(rules.enumerated()), id: \.offset) { RuleRow(finding: $1) }
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}

private struct SiteCard: View {
    let post: PublishModel
    let site: PublishModel.Site
    let program: String?
    /// What stands over all sites already.
    let shared: [ClipsCheck.Finding]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.siteCard")
        let shown = site.preview.value, name = SiteSign.name(site.platform)
        VStack(alignment: .leading, spacing: 13) {
            HStack(spacing: 10) {
                SiteSign(platform: site.platform, size: 28)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: name).font(ClipsFont.name(15)).foregroundStyle(skin(.text)).lineLimit(1).fixedSize()
                    Text(verbatim: words(shown)).font(ClipsFont.read(12)).foregroundStyle(shown?.over == nil ? skin(.second) : skin(.warning)).lineLimit(2)
                }
                Spacer(minLength: 0)
                if !post.isSent {
                    if post.isSignedOut(site) {
                        Button("Sign in") { post.connect(site.platform) }.buttonStyle(.clipsKey(.main)).fixedSize()
                    } else if post.publishers.value != nil, post.signInWay(site.platform) != nil, post.connection(site.platform) == nil {
                        Button("Connect") { post.connect(site.platform) }.buttonStyle(.clipsKey()).fixedSize().instantTooltip("Then the app posts it. Without it you finish the post on the site.")
                    }
                    // Without an account there is nothing to switch, and Connect is the way on.
                    if post.channel != nil { Toggle(name, isOn: Binding(get: { site.isOn }, set: { post.set(site.platform, on: $0) })).toggleStyle(ClipsSwitch()).labelsHidden() }
                }
            }
            if post.isSent, site.isOn { SentLine(post: post, site: site) } else if site.isOn, let shown { asks(shown) }
        }
        .padding(.horizontal, 15)
        .padding(.vertical, 14)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        // Without an account Connect is the way on, so nothing is faint there.
        .opacity(site.isOn || post.channel == nil ? 1 : 0.6)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(name)
    }

    private func words(_ shown: ClipsPostPreview?) -> String {
        let isConnected = post.connection(site.platform) != nil || post.publishers.value == nil
        guard site.isOn else { return isConnected ? "Not this time" : "No account is connected" }
        if let failure = site.preview.failure { return failure.sentence }
        guard let shown else { return post.movie == .ready ? "Looking at it" : "It waits for the movie" }
        if let over = shown.over { return "\(ClipsNumbers.whole(over.used - over.max)) \(over.unit) too long for the \(over.field)" }
        return shown.posts ? shown.gets : isConnected ? "\(shown.gets). You finish it on the site" : "No account is connected. The app opens the site, and you finish it there"
    }

    @ViewBuilder private func asks(_ shown: ClipsPostPreview) -> some View {
        if let version = shown.version { VersionLine(post: post, version: version) }
        // Without the login the site names no choices, so there is one thing to say and one to do.
        let isOut = post.isSignedOut(site)
        ForEach(isOut ? [] : shown.fields) { field in
            if let value = field.value {
                Answered(name: field.label, value: field.options.first { $0.id == value }?.label ?? value, choices: field.options.map { ($0.id, $0.label, $0.blocked) }) { post.set(site.platform, field: field.id, to: $0) }
            } else {
                Question(title: field.label, words: field.help ?? "\(SiteSign.name(site.platform)) asks you. The app never answers this.") {
                    ForEach(field.options.filter { $0.blocked == nil }) { option in
                        Button { post.set(site.platform, field: field.id, to: option.id) } label: { Text(verbatim: option.label).frame(minWidth: 104) }.buttonStyle(.clipsKey(.paper))
                    }
                }
            }
        }
        // Only what this site asks beside the others.
        let rules = program == nil ? [] : (ProgramRules.own(site) ?? []).filter { !shared.contains($0) }
        if let program, !rules.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
                if shared.isEmpty { Text(verbatim: "What \(program) asks for").font(ClipsFont.name(13)).foregroundStyle(skin(.text)) }
                ForEach(Array(rules.enumerated()), id: \.offset) { RuleRow(finding: $1) }
            }
        }
        // What the site wants, except the answers that stand above as questions. Who sends it and when stands once, under "When".
        let open = Set(shown.fields.map(\.id) + ["disclosure", "audience"]).union(program == nil ? [] : ProgramRules.demands)
        ForEach(Array(shown.findings.filter { $0.status != "ok" && (!isOut || $0.rule == "account") && !open.contains($0.rule) && !($0.rule == "time" && $0.status == "check") }.enumerated()), id: \.offset) { RuleRow(finding: $1) }
        if let cost = shown.cost {
            skin(.hairline).frame(height: 1)
            HStack(spacing: 12) {
                Text(verbatim: PublishModel.dollars(cost.usd)).font(.system(size: 22, weight: .heavy, design: .rounded)).monospacedDigit().foregroundStyle(skin(.text)).fixedSize()
                Text(verbatim: cost.why).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// This account is watched by others than the clip is made for, so it gets a version of its own.
private struct VersionLine: View {
    let post: PublishModel
    let version: ClipsPostPreview.Version
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.versionLine")
        let job = post.versions[version.level]
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "person.2.crop.square.stack.fill").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.second)).frame(width: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text(verbatim: "Its own version: \(version.title)").font(ClipsFont.name(13)).foregroundStyle(skin(.text))
                    Text(verbatim: "\(version.say) Your clip stays as it is.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                if !version.isMade, job == nil { Button("Make it") { Task { await post.make(version: version.level) } }.buttonStyle(.clipsKey()).fixedSize() }
            }
            if let job { CutLine(share: job.progress).frame(height: 22) }
        }
        .accessibilityElement(children: .contain)
    }
}

/// What became of the post after the click.
private struct SentLine: View {
    let post: PublishModel
    let site: PublishModel.Site
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.sentLine")
        VStack(alignment: .leading, spacing: 10) {
            if let job = site.job {
                CutLine(share: job.progress).frame(height: 26)
                if let message = job.message { Text(verbatim: message).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)) }
                Button(ClipsPostAct.cancel.title) { post.cancel(site.platform) }.buttonStyle(.clipsKey())
            } else if let record = site.record {
                Text(verbatim: record.title ?? Self.words(record, time: post.time)).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                if let message = record.message { Text(verbatim: message).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
                ForEach(Array(record.afterwards.enumerated()), id: \.offset) { index, line in
                    Text(verbatim: "\(index + 1). \(line)").font(ClipsFont.read(12.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                }
                FlowRow(gap: 8) {
                    if let address = (record.url ?? record.look).flatMap(URL.init), record.can(.open) || record.url != nil {
                        Button(ClipsPostAct.open.title) { ClipsPage.open(address) }.buttonStyle(.clipsKey())
                    }
                    if record.can(.signin) { Button(ClipsPostAct.signin.title) { post.connect(site.platform) }.buttonStyle(.clipsKey(.main)) }
                    if record.can(.done) { Button(ClipsPostAct.done.title) { post.finish(site.platform, url: nil) }.buttonStyle(.clipsKey()) }
                    if record.can(.gone) { Button(ClipsPostAct.gone.title) { post.forget(site.platform) }.buttonStyle(.clipsKey()) }
                    if record.can(.ask) { Button(ClipsPostAct.ask.title) { post.askSites() }.buttonStyle(.clipsKey()) }
                    if record.can(.cancel) { Button(ClipsPostAct.cancel.title) { post.cancel(site.platform) }.buttonStyle(.clipsKey()) }
                    if record.can(.letgo) { Button(ClipsPostAct.letgo.title) { post.cancel(site.platform) }.buttonStyle(.clipsKey()) }
                }
                if record.state == "published", record.url == nil {
                    Text("Paste its link, and the app counts the views.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                    PostLinkField { post.finish(site.platform, url: $0) }
                }
            } else {
                CutLine(share: nil).frame(height: 26)
            }
        }
    }

    static func words(_ record: ClipsPostRecord, time: Date?) -> String {
        switch record.state {
        case "published": "It is out"
        case "planned": "This Mac sends it \(time.map { PublishModel.words(of: $0).lowercased() } ?? "at its time")"
        case "scheduled": "The site has it and posts it \(time.map { PublishModel.words(of: $0).lowercased() } ?? "at its time")"
        case "processing": "The site works on it"
        case "needs-person": "The last step is yours"
        case "uploading": "The upload stopped and can go on"
        case "failed": "It was not sent"
        case "unknown": "The answer got lost. Look first"
        default: record.state.capitalized
        }
    }
}

/// The one key that sends, with what is missing and the price beside it.
struct SendBar: View {
    let shell: ShellModel
    let post: PublishModel
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    /// Where the key stands in the window, for the answers that open over it.
    @State private var key = CGRect.zero

    var body: some View {
        let _ = RenderProbe.hit("clips.sendBar")
        let isTight = width < 340, next = post.isSent ? shell.nextToPost : nil
        let line = isTight ? AnyLayout(VStackLayout(alignment: .leading, spacing: 10)) : AnyLayout(HStackLayout(spacing: 14))
        line {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(post.isSent ? next.map { ["\u{201C}\($0.title)\u{201D} has no day yet."] } ?? [] : post.foot, id: \.self) { Text(verbatim: $0).lineLimit(2) }
            }
            .font(ClipsFont.read(13)).monospacedDigit().foregroundStyle(skin(.second))
            .frame(maxWidth: .infinity, alignment: .leading)
            if post.isSent {
                HStack(spacing: 10) {
                    if post.active.contains(where: { $0.record?.canGoAgain == true }) { Button("Try again") { post.tryAgain() }.buttonStyle(.clipsKey(.plain, .large)).fixedSize() }
                    if next == nil { done(.main).keyboardShortcut(.return, modifiers: .command) } else {
                        done(.plain)
                        Button { shell.openNext() } label: { KeyLabel(title: "Next clip", letter: "⌘⏎") }.buttonStyle(.clipsKey(.main, .large)).fixedSize().keyboardShortcut(.return, modifiers: .command)
                    }
                }
            } else {
                // While an answer is missing the key asks for it, so the arrows and Return give it too.
                let asked = post.movie == .ready ? post.asked.first : nil
                Button { if let asked { ask(asked) } else { post.post() } } label: { KeyLabel(title: asked == nil ? post.sendTitle : "Answer first", letter: "⌘⏎").frame(maxWidth: .infinity) }
                    .buttonStyle(.clipsKey(asked == nil ? .main : .plain, .large, fills: true)).frame(width: isTight ? width : 214).disabled(asked == nil && !post.canPost)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityHint(asked?.title ?? "")
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { key = $0 }
            }
        }
        .padding(.top, 8)
        .padding(.bottom, 28)
    }

    private func done(_ kind: ClipsKeyStyle.Kind) -> some View { Button("Done") { shell.close() }.buttonStyle(.clipsKey(kind, .large)).fixedSize() }

    private func ask(_ asked: PublishModel.Asked) {
        let window = NSApp.keyWindow
        MenuButtonPresenter.pop([.note(asked.title)] + asked.answers.map { answer in .action(answer.title) { answer.take() } }, in: window,
                                at: window?.contentView.map { NSPoint(x: key.minX, y: $0.bounds.height - key.minY + 6) })
    }
}

/// The buttons and the words of the site on the clip, so that nothing important stands under them. It is only a picture.
struct SiteOverlay: View {
    let platform: String
    let name: String
    let text: String

    var body: some View {
        let _ = RenderProbe.hit("clips.siteOverlay")
        ZStack(alignment: .bottomLeading) {
            VStack(spacing: 17) {
                ForEach(platform == "x" ? ["bubble.left", "arrow.2.squarepath", "heart", "square.and.arrow.up"] : ["heart.fill", "ellipsis.message.fill", "bookmark.fill", "arrowshape.turn.up.right.fill"], id: \.self) {
                    Image(systemName: $0).font(.system(size: 24)).frame(width: 28, height: 28).shadow(color: .black.opacity(0.6), radius: 1.5, y: 1)
                }
            }
            .opacity(0.94)
            .padding(.trailing, 12)
            .padding(.bottom, 128)
            .frame(maxWidth: .infinity, alignment: .trailing)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: name).font(.system(size: 13.5, weight: .bold))
                Text(verbatim: text.replacingOccurrences(of: "\n\n", with: " ")).font(.system(size: 13.5, weight: .medium)).lineLimit(3)
            }
            .shadow(color: .black.opacity(0.7), radius: 2, y: 1)
            .padding(.leading, 16)
            .padding(.trailing, 70)
            .padding(.bottom, 20)
        }
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
