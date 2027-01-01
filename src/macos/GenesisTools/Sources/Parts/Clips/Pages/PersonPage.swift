import SwiftUI

/// One streamer: he himself, may I clip him, his clips and streams, and what counts as a moment for him.
struct PersonPage: View {
    let shell: ShellModel
    let model: StreamerModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.personPage")
        switch model.page {
        case .idle, .loading: PageWaits(title: "Looking him up")
        case .failed(let failure): PageFailed(failure: failure) { Task { await shell.readPage() } }
        case .loaded(let page): filled(page)
        }
    }

    private func filled(_ page: ClipsStreamerPage) -> some View {
        let width = size.width - ClipsMeasure.edge * 2
        return VStack(alignment: .leading, spacing: 0) {
            PersonBanner(shell: shell, page: page, width: width).padding(.top, 52)
            // His settings stand beside the tabs, and under them where the window is too narrow for both.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    tabs
                    Spacer(minLength: 8)
                    settings(page)
                }
                VStack(alignment: .leading, spacing: 10) {
                    tabs
                    HStack(spacing: 12) { settings(page) }
                }
            }
            .padding(.top, 20)
            // The lists of the site scroll by themselves and have their own bar at the foot.
            if model.tab == .viewers {
                PersonViewers(model: shell.viewers, slug: model.slug, width: size.width).padding(.horizontal, -ClipsMeasure.edge)
            } else {
                stored(page, width)
            }
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }

    private var tabs: some View {
        ChoiceBar(name: "What to show", choices: StreamerModel.Tab.allCases.map { .init($0, $0.rawValue) }, chosen: model.tab) { model.tab = $0 }
    }

    @ViewBuilder private func settings(_ page: ClipsStreamerPage) -> some View {
        if shell.can("compilation.clippers"), let named = page.namesClippers {
            Toggle(isOn: Binding(get: { named }, set: { shell.nameClippers(page.row.slug, $0) })) {
                Text("Name who clipped it").font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(1)
            }
            .toggleStyle(.switch).controlSize(.small).fixedSize().accessibilityLabel("Name who clipped it")
            .instantTooltip("A note of a clip or a video may name the viewer who clipped the moment")
        }
        // Without the method nobody knows what happens, so nothing is said.
        if model.can(ClipsAPI.Watch.name) { WhenItEnds(shell: shell, model: model, row: page.row) }
    }

    private func stored(_ page: ClipsStreamerPage, _ width: CGFloat) -> some View {
            PageScroll {
                Group {
                    switch model.tab {
                    case .clips: clips(width)
                    case .viewers: EmptyView()
                    case .recordings: PersonEvenings(shell: shell, model: model, width: width)
                    case .moments: PersonMoments(shell: shell, model: model, width: width, name: page.row.name)
                    case .camera: PersonCamera(shell: shell, model: model, width: width)
                    }
                }
                .padding(.horizontal, ClipsMeasure.edge)
                .padding(.bottom, 26)
            }
            .padding(.horizontal, -ClipsMeasure.edge)
    }

    @ViewBuilder private func clips(_ width: CGFloat) -> some View {
        let own = shell.order
        if own.isEmpty {
            PageEmpty(title: "No clip of him yet", fact: "Choose what happens when his next stream ends, or paste the link of one.", key: "Paste a link") { shell.work.asksForAddress = true }.frame(height: 420)
        } else {
            CardRows(shell: shell, cards: own, width: width, size: ClipsMeasure.wallCard, setting: .wall).padding(.top, 48)
            // A few clips leave most of the page free, and his last stream is where the next ones are.
            if own.count <= 10, let last = model.recordings.value?.first { Evening(shell: shell, row: last, width: width, isFirst: true).padding(.top, 40) }
        }
    }
}

private struct PersonBanner: View {
    let shell: ShellModel
    let page: ClipsStreamerPage
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin
    @State private var showsMay = false

    var body: some View {
        let _ = RenderProbe.hit("clips.personBanner")
        let own = page.face ?? shell.order.compactMap(\.cover).best
        let hasFace = own != nil && page.neverCutOut != true && skin.look == .cutouts
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous).fill(skin(streamer: page.row.mark)).frame(width: width, height: 142)
            VStack(alignment: .leading, spacing: 0) {
                Text(verbatim: page.row.name).font(ClipsFont.page(44)).lineLimit(1).minimumScaleFactor(0.6).frame(height: 44).accessibilityAddTraits(.isHeader)
                // The names of the sites give way before a number is cut in half.
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: words(all: true)).lineLimit(1)
                    Text(verbatim: words(all: false)).lineLimit(1)
                }
                .font(ClipsFont.label(14.5)).padding(.top, 9)
                HStack(spacing: 8) {
                    may
                    if let program = page.row.program { note(program) }
                    ForEach(page.names ?? [], id: \.self) { OtherName(shell: shell, name: $0) }
                }
                .padding(.top, 13)
            }
            .foregroundStyle(skin(.ink))
            .padding(.leading, 24)
            .padding(.top, 20)
            .frame(width: hasFace ? width - 224 : width - 24, alignment: .leading)
            if hasFace, let face = own {
                PersonWindow(cover: face)
                    .offset(x: width - PersonWindow.size.width - 26, y: 142 - PersonWindow.size.height)
                    .contextMenu { never(true) }
                    .accessibilityHidden(true)
            } else if page.row.picture != nil {
                StreamerFace(row: page.row, size: 96).padding(.trailing, 26).frame(width: width, height: 142, alignment: .trailing)
            }
        }
        // His head goes over the upper edge; the banner itself keeps its place.
        .frame(width: width, height: 142, alignment: .topLeading)
        .contextMenu {
            if page.may.quote != nil { Button("Read What He Said") { showsMay = true } }
            never(page.neverCutOut != true)
        }
    }

    private func never(_ next: Bool) -> some View {
        Button(next ? "Never Cut Out \(page.row.name)" : "Cut Out \(page.row.name) Again") { shell.neverCutOut(page.row.slug, next) }.disabled(!shell.can("streamer.cutout"))
    }

    private func words(all: Bool) -> String {
        var parts: [String] = []
        if page.row.live { parts.append("Live now") }
        if all, !page.sites.isEmpty { parts.append(page.sites.map(ClipsWords.site).formatted(.list(type: .and).locale(Locale(identifier: "en_GB")))) }
        // The app knows the streams that it read, and he may have streamed since.
        if let last = page.last {
            let newest = "from \(ClipsTime.date(last.at).map { ClipsTime.within(ClipsTime.night($0, lasting: last.durationSec)) } ?? "some time ago"), \(ClipsTime.length((last.durationSec / 60).rounded() * 60))"
            parts.append(page.recordings == 1 ? "1 recording here, \(newest)" : "\(page.recordings) recordings here, the newest \(newest)")
        } else {
            parts.append(Plural.count(page.recordings, "recording"))
        }
        return parts.joined(separator: ". ") + "."
    }

    /// The answer in his words, and a click opens the place where he said it.
    @ViewBuilder private var may: some View {
        // A long answer is cut to its first words here, and a click shows all of it with what can be done.
        let long = page.may.say.count > 46
        Button { showsMay = true } label: { note("May I clip him? \(long ? Self.short(page.row.verdict) : page.may.say)", symbol: "chevron.down") }
            .buttonStyle(CardPress())
            .accessibilityHint("Shows what he said and how to ask him")
            .popover(isPresented: $showsMay, arrowEdge: .bottom) { MayIClipHim(page: page) }
    }

    /// The answer in two or three words. The whole of it is one click away.
    static func short(_ verdict: String?) -> String {
        switch verdict {
        case "allowed", "official-program": "Yes"
        case "allowed-with-conditions": "Yes, with rules"
        case "tolerated": "He lets it happen"
        case "ask-first": "Ask him first"
        case "forbidden", "refused": "No"
        default: "Nobody knows yet"
        }
    }

    private func note(_ words: String, symbol: String? = nil) -> some View {
        HStack(spacing: 7) {
            Text(verbatim: words).lineLimit(1)
            if let symbol { Image(systemName: symbol).font(.system(size: 9.5, weight: .bold)).opacity(0.75) }
        }
        .font(ClipsFont.name(13)).foregroundStyle(.white).padding(.horizontal, 12).frame(height: 30)
            .background(skin(.ink), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    }
}

/// Another name of his that a person put to him, and the way to take that back.
private struct OtherName: View {
    let shell: ShellModel
    let name: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.otherName")
        // lint-rules-ignore: short list (one or two names of a streamer)
        MenuButton(items: { [.action("Make \(name) a streamer of its own") { shell.run("streamer.separate", ["streamer": .text(name)]) }] }) {
            HStack(spacing: 7) {
                Text(verbatim: "also \(name)").lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 9.5, weight: .bold)).opacity(0.75)
            }
            .font(ClipsFont.name(13)).foregroundStyle(skin(.ink)).padding(.horizontal, 12).frame(height: 30)
            .background(skin(.ink).opacity(0.14), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
    }
}

/// The whole answer: what is known, his own words and where they stand, and a question to send him when nobody knows.
struct MayIClipHim: View {
    let page: ClipsStreamerPage
    @Environment(\.clipsSkin) private var skin
    @State private var isCopied = false

    private static let question = "Hi! I like your streams. May I cut short clips from them and post them on TikTok, YouTube Shorts and Instagram, with your name and a link to your channel?"

    var body: some View {
        let _ = RenderProbe.hit("clips.mayIClipHim")
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: "May I clip \(page.row.name)?").font(ClipsFont.part(17)).foregroundStyle(skin(.text))
            Text(verbatim: page.may.say).font(ClipsFont.read(13.5)).lineSpacing(3).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            if let quote = page.may.quote {
                // His own words are the proof, so they stand here with their day, and the browser is only the second step.
                VStack(alignment: .leading, spacing: 7) {
                    Text(verbatim: "\u{201C}\(quote)\u{201D}").font(ClipsFont.label(15)).lineSpacing(3).foregroundStyle(skin(.text)).textSelection(.enabled)
                    if let translation = page.may.translation { Text(verbatim: translation).font(ClipsFont.read(13)).lineSpacing(2).foregroundStyle(skin(.second)).textSelection(.enabled) }
                    Text(verbatim: page.may.place).font(ClipsFont.name(12)).foregroundStyle(skin(.second))
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(skin(streamer: page.row.mark, .band), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                if let address = page.may.url.flatMap(URL.init) { PagePicture(page: address).frame(height: 150) }
            }
            HStack(spacing: 8) {
                if let address = page.may.url.flatMap(URL.init) { Button("Open the page") { ExternalOpener.open(address) }.buttonStyle(.clipsKey()).instantTooltip("In your browser") }
                Button(isCopied ? "Copied" : "Copy a question to him") {
                    Clipboard.copy(Self.question)
                    isCopied = true
                }
                .buttonStyle(.clipsKey(page.may.quote == nil ? .main : .plain))
                .instantTooltip(Self.question)
            }
            .padding(.top, 4)
        }
        .padding(20)
        .frame(width: 400, alignment: .leading)
    }
}

/// He looks out of a round window, and his head goes over its upper edge. His camera cuts his shoulders in a straight line, and
/// the sides of the window stand where that line would be.
private struct PersonWindow: View {
    static let size = CGSize(width: 190, height: 188)
    private static let hole: CGFloat = 126
    let cover: ClipCard.Cover
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.personWindow")
        ZStack(alignment: .bottom) {
            UnevenRoundedRectangle(topLeadingRadius: 63, topTrailingRadius: 63, style: .continuous).fill(skin(.ink).opacity(0.2)).frame(width: Self.size.width, height: Self.hole)
            HeadPicture(path: cover.person, head: cover.head, width: 126, middle: Self.size.width / 2, top: 6, foot: Self.size.height)
                .frame(width: Self.size.width, height: Self.size.height, alignment: .topLeading)
                .clipShape(OutOfWindow(hole: Self.hole, corner: 63))
        }
        .frame(width: Self.size.width, height: Self.size.height, alignment: .bottom)
    }

    /// The window below, and above its round corners only the middle, where his head is.
    private struct OutOfWindow: Shape {
        let hole: CGFloat
        let corner: CGFloat
        func path(in rect: CGRect) -> Path {
            var path = Path(CGRect(x: rect.minX, y: rect.maxY - hole + corner, width: rect.width, height: hole - corner))
            path.addRect(CGRect(x: rect.minX + 8, y: rect.minY - 30, width: rect.width - 16, height: rect.height - hole + corner + 30))
            return path
        }
    }
}

/// What happens by itself when his stream ends. It never goes further than a draft.
private struct WhenItEnds: View {
    let shell: ShellModel
    let model: StreamerModel
    let row: ClipsStreamerRow
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.whenItEnds")
        ViewThatFits(in: .horizontal) {
            bar("When a stream ends")
            bar("After a stream")
            bar(nil)
        }
        .accessibilityElement(children: .contain)
    }

    private func bar(_ words: String?) -> some View {
        HStack(spacing: 12) {
            if let words { Text(verbatim: words).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(1) }
            MenuButton(style: .clipsKey(), items: {
                [MenuButtonItem.action("Do nothing", checked: row.after == .nothing) { choose(.nothing) },
                 .action("Find the moments", checked: row.after == .find) { choose(.find) }]
                    + [3, 5, 8, 12].map { count in .action("Make \(count) clips", checked: row.after == .prepare && row.count == count) { choose(.prepare, count) } }
            }) { KeyLabel(title: words == nil ? "After a stream: \(short)" : title, symbol: "chevron.down") }
                .accessibilityLabel("When a stream ends: \(title)")
        }
        .fixedSize()
    }

    /// The same in the key alone, where the words before it have no room.
    private var short: String {
        switch row.after {
        case .nothing: "nothing"
        case .find: "moments"
        case .prepare: Plural.count(row.count, "clip")
        }
    }

    private var title: String {
        switch row.after {
        case .nothing: "Do nothing"
        case .find: "Find the moments"
        case .prepare: "Make \(Plural.count(row.count, "clip"))"
        }
    }

    private func choose(_ after: ClipsStreamerRow.After, _ count: Int? = nil) {
        Task {
            if let rows = await model.watch(after, count: count) { shell.streamers = rows }
            await shell.readPage()
        }
    }
}
