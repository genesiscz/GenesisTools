import SwiftUI

/// The week: a clip is its cut-out, the hour and the sites. A kept clip is carried from the shelf to an hour.
struct PostingPage: View {
    let shell: ShellModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    private var model: PostingModel { shell.posting }

    var body: some View {
        let _ = RenderProbe.hit("clips.postingPage")
        let width = size.width - ClipsMeasure.edge * 2
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                PageTitle("Posting")
                Spacer(minLength: 0)
                ChoiceBar(name: "What to show", choices: PostingModel.Face.allCases.map { .init($0, $0.rawValue) }, chosen: model.face) { model.face = $0 }
            }
            .padding(.top, 26)
            HStack(spacing: 8) {
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: lead).lineLimit(1)
                    Text(verbatim: lead.components(separatedBy: ". ")[0] + (lead.contains(". ") ? "." : "")).lineLimit(1)
                }
                .font(ClipsFont.read(15)).foregroundStyle(skin(.second))
                Spacer(minLength: 8)
                if model.face != .accounts, model.plan.value != nil { PeriodKeys(model: model) }
            }
            .frame(height: 30)
            .padding(.top, 3)
            if let row = model.linkless.first { PostLinkBand(model: model, row: row, clip: shell.card(row.clipId)?.title).padding(.top, 18) }
            switch model.face {
            case .accounts: AccountsList(shell: shell).padding(.top, 24)
            case .week:
                switch model.plan {
                case .idle, .loading: PageWaits(title: "Reading the week")
                case .failed(let failure): PageFailed(failure: failure) { Task { await model.read() } }
                case .loaded(let plan):
                    if let late = plan.urgent.first { LateBand(shell: shell, card: late, more: plan.urgent.count - 1, isNarrow: size.width < 640).padding(.top, 22) }
                    switch model.week {
                    case .idle, .loading: PageWaits(title: "Reading that week")
                    case .failed(let failure): PageFailed(failure: failure) { Task { await model.readWalked() } }
                    case .loaded(let week): WeekBoard(shell: shell, plan: week, start: model.start, width: width).padding(.top, plan.urgent.isEmpty ? 22 : 18)
                    }
                }
            case .month:
                switch model.walked {
                case .idle, .loading: PageWaits(title: "Reading the month")
                case .failed(let failure): PageFailed(failure: failure) { Task { await model.readWalked() } }
                case .loaded(let plan): MonthBoard(shell: shell, plan: plan, month: model.month, width: width).padding(.top, 18).padding(.bottom, 26)
                }
            }
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .task { await model.read() }
    }

    private var lead: String {
        guard model.face != .accounts else { return "Your names on the sites, and whether each one is signed in." }
        guard let plan = model.plan.value else { return "Nothing goes out without your click." }
        let waits = plan.cards.count { $0.group == .waits }
        let words = ["Nothing is planned yet", "One waits for its time", "Two wait for their time", "Three wait for their time", "Four wait for their time", "Five wait for their time",
                     "Six wait for their time", "Seven wait for their time", "Eight wait for their time", "Nine wait for their time"]
        let label = model.face == .week ? model.week.value?.sharedLabel.map { " Each has the label \u{201C}\($0)\u{201D}." } : nil
        return (waits < words.count ? words[waits] : "\(waits) wait for their time") + "." + (label ?? "") + " Nothing goes out without your click."
    }
}

/// A post that needs a person, on top of the page. Never with Snip and without a movement.
private struct LateBand: View {
    let shell: ShellModel
    let card: ClipsPlan.Card
    let more: Int
    /// Its own sentence needs the room of the third key, which stands under the clip too.
    let isNarrow: Bool
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.lateBand")
        // With its clip on the stage the keys stand there, and only the ones that the stage does not have stay here.
        let isOnStage = shell.posting.face == .week && shell.posting.card?.id == card.id && shell.pickedClip == nil && shell.onStage?.clipId == card.clipId
        let acts = PostingModel.acts(of: card).prefix(isNarrow ? 2 : 3).filter { !isOnStage || [.time, .move].contains($0) }
        HStack(spacing: 14) {
            if let clip = shell.card(card.clipId) { ClipCover(card: clip, size: CGSize(width: 56, height: 52), head: 12, gameHeight: 16, headWidth: 40).padding(.top, 8) }
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: title).font(ClipsFont.part(16)).foregroundStyle(skin(.text)).lineLimit(1)
                Text(verbatim: [card.rows.first?.title, card.rows.first?.say].compactMap { $0 }.joined(separator: " ")).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(Array(acts.reversed().enumerated()), id: \.element) { index, act in
                Button(act.title) { shell.posting.act(act, on: card) }.buttonStyle(.clipsKey(index == acts.count - 1 && !isOnStage ? .main : .plain)).fixedSize()
            }
        }
        .padding(.leading, 18)
        .padding(.trailing, 16)
        .frame(height: 82)
        .background(skin(.shout, .band), in: RoundedRectangle(cornerRadius: 22, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    private var title: String {
        let words = switch card.rows.first?.state {
        case "late": "This one is late"
        case "needs-person": "This one waits for you"
        case "unknown": "Nobody knows whether this one is out"
        case "failed": "This one did not go out"
        default: "Look at this one"
        }
        return more > 0 ? "\(words), and \(more) more" : words
    }
}

/// Where we post: the accounts, each with its sites, and whether each one is signed in.
private struct AccountsList: View {
    let shell: ShellModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.accountsList")
        let accounts = shell.work.overview.value?.channels ?? [], doors = shell.posting.publishers.value ?? []
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 26) {
                if accounts.isEmpty {
                    // The words and the form are one thing, so they stand in one column.
                    HStack(alignment: .top, spacing: 34) {
                        Snip(size: 92, mood: .looks).padding(.top, 6)
                        VStack(alignment: .leading, spacing: 0) {
                            PageTitle("Where shall your clips go?", size: 32)
                            Text("Choose the sites and give your account a name. Then you sign in to each of them.").font(ClipsFont.read(15)).lineSpacing(3).foregroundStyle(skin(.second)).frame(maxWidth: 520, alignment: .leading).padding(.top, 10)
                            AddAccount(shell: shell, isFirst: true).padding(.leading, -16).padding(.top, 14)
                        }
                    }
                    .padding(.top, 40)
                    .frame(maxWidth: .infinity)
                }
                ForEach(accounts) { account in
                    VStack(alignment: .leading, spacing: 0) {
                        PartTitle(account.name, size: 17)
                        Text(verbatim: scope(account)).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).padding(.top, 2).padding(.bottom, 8)
                        ForEach(pages(of: account, doors), id: \.platform) { page in
                            let connection = doors.lazy.flatMap(\.connections).first { $0.channelId == account.id && $0.platform == page.platform }
                            HStack(spacing: 12) {
                                SiteSign(platform: page.platform, size: 28)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(verbatim: SiteSign.name(page.platform)).font(ClipsFont.name(14.5)).foregroundStyle(skin(.text))
                                    Text(verbatim: connection.map { "Signed in as \($0.handle ?? $0.name)" } ?? "Not signed in. You finish each post on the site.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                                }
                                Spacer(minLength: 0)
                                if !page.url.isEmpty, shell.can(ClipsAPI.WatchedBy.name) { WatchedBy(shell: shell, account: account, page: page) }
                                if connection == nil, doors.contains(where: { !$0.isByHand && $0.platforms.contains(page.platform) }) {
                                    Button("Connect") { shell.posting.connect(page.platform, of: account) }.buttonStyle(.clipsKey(.main))
                                } else if connection != nil {
                                    Button("Sign out") { shell.posting.disconnect(page.platform, of: account) }.buttonStyle(.clipsKey()).instantTooltip("Forgets the login on this Mac. The account on the site stays.")
                                }
                                if let address = URL(string: page.url) { Button("Look") { ExternalOpener.open(address) }.buttonStyle(.clipsKey()) }
                            }
                            .padding(.vertical, 10)
                            .overlay(alignment: .bottom) { skin(.hairline).frame(height: 1).padding(.leading, 40) }
                        }
                    }
                }
                if !accounts.isEmpty { AddAccount(shell: shell, isFirst: false) }
            }
            .padding(.bottom, 28)
        }
        .task { await shell.posting.readAccounts() }
        .sheet(isPresented: Binding(get: { shell.posting.door?.signIn != nil }, set: { if !$0 { shell.posting.door?.cancelSignIn() } })) { if let door = shell.posting.door { SignInSheet(publish: door) } }
    }

    /// The pages that were named for an account, and after them every site that the app can sign in to.
    private func pages(of account: ClipsChannel, _ doors: [ClipsPublisher]) -> [ClipsChannel.Account] {
        let named = account.accounts, others = doors.filter { !$0.isByHand }.flatMap(\.platforms).filter { platform in !named.contains { $0.platform == platform } }
        return named + others.reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }.map { ClipsChannel.Account(platform: $0, url: "") }
    }

    private func scope(_ account: ClipsChannel) -> String {
        switch account.scope.kind {
        case "streamer": "Only for \(account.scope.slug.map(shell.work.streamerName) ?? "one streamer")"
        case "client": "For a client"
        case "mixed": "For everybody"
        default: account.scope.kind.capitalized
        }
    }
}

/// Who watches an account. A clip that is made for others goes there in a stricter version of its own.
private struct WatchedBy: View {
    let shell: ShellModel
    let account: ClipsChannel
    let page: ClipsChannel.Account
    @Environment(\.clipsSkin) private var skin

    /// The same four as on the dial of a clip.
    private static let levels = [("grown-ups", "Grown-ups"), ("every-app", "Every app"), ("with-children", "With children")]

    var body: some View {
        let _ = RenderProbe.hit("clips.watchedBy")
        let now = Self.levels.first { $0.0 == page.audience }?.1 ?? "Everybody who may see the clip"
        MenuButton(style: PopStyle(), items: {
            [.action("Everybody Who May See the Clip", checked: page.audience == nil) { set(nil) }, .divider]
                + Self.levels.map { id, title in .action(title, checked: page.audience == id) { set(id) } }
                + [.divider, .note("A clip that is more open goes there in a version of its own")]
        }) {
            HStack(spacing: 6) {
                Image(systemName: "person.2.fill").font(.system(size: 11, weight: .bold)).foregroundStyle(skin(.second))
                Text(verbatim: page.audience == nil ? "As the clip" : now).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(skin(.second))
            }
        }
        .fixedSize()
        .instantTooltip("Who watches there: \(now)")
        .accessibilityLabel("Who watches there: \(now)")
    }

    private func set(_ level: String?) { shell.posting.setWatched(page.platform, of: account, by: level) }
}

/// A new account, under the ones that are there. An older service has no way to add one, so there the words are ready to paste.
private struct AddAccount: View {
    let shell: ShellModel
    /// Nobody has an account yet, so the form is open.
    let isFirst: Bool
    @State private var isOpen = false
    private static let command = "tools clips channels add my-account --name \"My account\""
    @Environment(\.clipsSkin) private var skin
    @State private var isCopied = false

    var body: some View {
        let _ = RenderProbe.hit("clips.addAccount")
        let canAdd = shell.can(ClipsAPI.AddChannel.name)
        Group {
            if canAdd, isOpen || isFirst {
                HStack(alignment: .top) {
                    NewAccountForm(model: shell.work, hasHead: !isFirst) { id in
                        isOpen = false
                        shell.work.notice = .init(text: "The account is there. Connect signs you in on its sites.")
                        Task { await shell.posting.readAccounts() }
                    }
                    Spacer(minLength: 0)
                    if !isFirst { Button("Cancel") { isOpen = false }.buttonStyle(.clipsKey()) }
                }
            } else {
                HStack(spacing: 14) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Another account").font(ClipsFont.name(14.5)).foregroundStyle(skin(.text))
                        Text(canAdd ? "For another streamer, or for other sites." : "One command in the Terminal makes it. Then it stands here, and Connect signs you in.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second))
                    }
                    Spacer(minLength: 0)
                    if canAdd {
                        Button("Add an account") { isOpen = true }.buttonStyle(.clipsKey())
                    } else {
                        Button(isCopied ? "Copied" : "Copy the command") {
                            Clipboard.copy(Self.command)
                            isCopied = true
                        }
                        .buttonStyle(.clipsKey())
                        .instantTooltip(Self.command)
                    }
                }
            }
        }
        .padding(16)
        .background(canAdd && (isOpen || isFirst) ? .clear : skin(.field), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}
