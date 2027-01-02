import SwiftUI

/// The moments are being found: what happens now, how far it is, and that nobody has to wait here.
private struct FindingPage: View {
    let job: ClipsJob
    let isHeld: Bool
    let goOn: () -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.findingPage")
        VStack(spacing: 0) {
            Snip(size: 74, mood: isHeld ? .sleeps : .works)
            Text(isHeld ? "You stopped all work" : "Finding the moments").font(ClipsFont.page(32)).tracking(-0.8).foregroundStyle(skin(.text)).padding(.top, 26).accessibilityAddTraits(.isHeader)
            Text(verbatim: words).font(ClipsFont.read(15)).lineSpacing(3).monospacedDigit().foregroundStyle(skin(.second)).multilineTextAlignment(.center).frame(maxWidth: 420).padding(.top, 10)
            if isHeld { Button("Go on", action: goOn).buttonStyle(.clipsKey(.main, .large)).padding(.top, 26) } else { CutLine(share: job.progress).frame(width: 300, height: 27).padding(.top, 26) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
    }

    private var words: String {
        if isHeld { return "The moments are found when all work goes on." }
        // The heading has said the first of its messages.
        let step = job.message.flatMap { $0.hasPrefix("Its moments") ? nil : $0 } ?? (job.state == .queued ? "It waits for its turn." : "It reads the chat and the clips of the viewers.")
        return step + (step.hasSuffix(".") ? "" : ".") + " You can go on elsewhere. They show here by themselves."
    }
}

/// One recording: the night as a landscape, what was counted in it, and the thing in front with its next step.
struct RecordingPage: View {
    let shell: ShellModel
    let model: RecordingModel
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    private static let head: CGFloat = 118
    private static let row: CGFloat = 33.5
    private static let panel: CGFloat = 186
    private static let gaps = (rows: CGFloat(17), stories: CGFloat(20), panel: CGFloat(20), foot: CGFloat(24))
    /// Under this height nothing stands on the landscape any more.
    private static let leastField: CGFloat = 240

    var body: some View {
        let _ = RenderProbe.hit("clips.recordingPage")
        VStack(alignment: .leading, spacing: 0) {
            top
            switch model.activity {
            case .idle, .loading:
                if let job = shell.finding(model) { FindingPage(job: job, isHeld: shell.work.isHeld, goOn: shell.work.goOn) } else { PageWaits(title: "Reading the recording") }
            case .failed(let failure): failed(failure)
            case .loaded(let activity): loaded(activity)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .sheet(isPresented: .init(get: { model.measure.isOpen }, set: { model.measure.isOpen = $0 })) { MeasureSheet(model: model).environment(\.clipsSkin, skin) }
    }

    private var top: some View {
        HStack(alignment: .top, spacing: 14) {
            Button { shell.close() } label: { Image(systemName: "chevron.left").font(.system(size: 13, weight: .bold)) }
                .buttonStyle(.clipsKey()).instantTooltip("Back (Esc)").accessibilityLabel("Back").padding(.top, 1)
            VStack(alignment: .leading, spacing: 9) {
                PageTitle(model.title, size: 30)
                Text(verbatim: model.nothingBecause ?? words).font(ClipsFont.read(14)).foregroundStyle(skin(.second)).lineLimit(1)
            }
            Spacer(minLength: 0)
            UndoKey(shell: shell).padding(.top, 1)
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .padding(.top, 28)
        .frame(width: size.width, height: Self.head, alignment: .topLeading)
    }

    private var words: String {
        let activity = model.activity.value, slug = activity?.vod.streamer ?? model.known?.streamer
        let name = slug.map { slug in shell.streamers.first { $0.slug == slug }?.name ?? slug }
        let start = ClipsTime.date(model.row?.startedAt), site = (activity?.vod.site ?? model.known?.site).map(ClipsWords.site)
        let night = start.map { ClipsTime.within(ClipsTime.night($0, lasting: model.duration)) }
        let where_ = [name, [night, site].compactMap { $0 }.joined(separator: " on ")].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
        let counted = [ClipsTime.length((model.duration / 60).rounded(.down) * 60), model.words?.messages.map { "\(ClipsNumbers.whole($0)) messages" },
                       activity.flatMap { $0.clips.isEmpty ? nil : Plural.count($0.clips.count, "clip") + " by viewers" }].compactMap { $0 }.joined(separator: ", ")
        return "\(where_). \(counted)."
    }

    @ViewBuilder private func failed(_ failure: ClipsFailure) -> some View {
        if failure.code == -32001 {
            let cut = shell.order, room = size.height - Self.head, width = size.width - ClipsMeasure.edge * 2
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 0) {
                    Group { if let job = shell.finding(model) { FindingPage(job: job, isHeld: shell.work.isHeld, goOn: shell.work.goOn) } else { notLooked } }
                        .frame(width: width, height: cut.isEmpty ? room : max(330, room - 340))
                    if !cut.isEmpty {
                        PartTitle("Cut from it already").padding(.bottom, 44)
                        CardRows(shell: shell, cards: cut, width: width, size: ClipsMeasure.card).padding(.bottom, 30)
                    }
                }
                .padding(.horizontal, ClipsMeasure.edge)
            }
            .scrollBounceBehavior(.basedOnSize)
        } else {
            PageFailed(failure: failure) { Task { await model.read() } }
        }
    }

    /// YouTube gives neither the chat nor the clips of the viewers, so nothing finds its moments but a person or Claude.
    private var notLooked: some View {
        let isQuiet = model.known?.site == "youtube"
        return PageEmpty(title: "Not looked at yet",
                         fact: isQuiet ? "YouTube keeps the chat to itself. Open it, then mark a part by hand, or let Claude read what he says."
                             : "The app reads the chat and the clips of the viewers, and finds the moments. It says here when it is done.",
                         key: model.lookJob != nil ? nil : isQuiet ? "Open it" : "Find the moments", mood: model.lookJob != nil ? .works : .looks) { model.find() }
    }

    @ViewBuilder private func loaded(_ activity: ClipsActivity) -> some View {
        let width = size.width - ClipsMeasure.edge * 2
        let lines = RecordingLine.all(activity, model.words, bins: max(4, Int((width - RecordingLines.label) / RecordingLines.chip)))
        let rows = lines.isEmpty ? 0 : CGFloat(lines.count) * Self.row + Self.gaps.rows, hasStories = StoryStrip.shows(model)
        let hasList = MomentList.shows(shell, model), list = hasList ? MomentList.height + Self.gaps.rows : 0
        // Everything has its height from the window, so the landscape takes what is left and is never measured.
        let room = size.height - Self.head - (hasStories ? StoryStrip.height + Self.gaps.stories : 0) - list - Self.gaps.panel - Self.panel - Self.gaps.foot
        // In a small window the counts go under the panel, because the thing in front and its keys are needed first.
        let areLast = room - rows < Self.leastField, field = min(620, max(Self.leastField, areLast ? room : room - rows))
        let counts = RecordingLines(shell: shell, lines: lines, duration: activity.vod.durationSec, width: width, row: Self.row).padding(.top, Self.gaps.rows)
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 0) {
                RecordingField(shell: shell, model: model, activity: activity, size: CGSize(width: width, height: field))
                if hasList { MomentList(shell: shell, model: model).frame(width: width).padding(.top, Self.gaps.rows) }
                if !lines.isEmpty, !areLast { counts }
                if hasStories { StoryStrip(shell: shell, model: model).frame(width: width).padding(.top, Self.gaps.stories) }
                RecordingPanel(shell: shell, model: model, activity: activity).frame(width: width, height: Self.panel).padding(.top, Self.gaps.panel)
                if !lines.isEmpty, areLast { counts }
            }
            .padding(.horizontal, ClipsMeasure.edge)
            .padding(.bottom, Self.gaps.foot)
            .scrollOverflowContent()
        }
        .scrollOverflowHints()
        .scrollIndicators(.never)
        .scrollBounceBehavior(.basedOnSize)
    }
}

/// One row for each thing that was counted, in groups. A click goes to where the most of a group was.
struct RecordingLines: View {
    static let label: CGFloat = 84
    static let chip: CGFloat = 29

    let shell: ShellModel
    let lines: [RecordingLine]
    let duration: Double
    let width: CGFloat
    let row: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.recordingLines")
        VStack(spacing: 0) {
            ForEach(lines) { line in
                ZStack(alignment: .leading) {
                    HStack(spacing: 6) {
                        if let picture = line.picture { ClipsPicture(path: picture, pixels: 48) { Image(decorative: $0, scale: 1).resizable().aspectRatio(contentMode: .fit) }.frame(width: 18, height: 18) }
                        VStack(alignment: .leading, spacing: 0) {
                            Text(verbatim: line.title).font(ClipsFont.name(12.5)).foregroundStyle(skin(.text))
                            if let unit = line.unit { Text(verbatim: unit).font(ClipsFont.read(10.5)).foregroundStyle(skin(.second)).fixedSize() }
                        }
                        .lineLimit(1)
                    }
                    .frame(width: Self.label - 6, alignment: .leading)
                    skin(.hairline).frame(width: width - Self.label, height: 1).offset(x: Self.label)
                    let lefts = Self.places(line.groups.map { ($0.middle / max(1, duration), $0.count) }, in: width - Self.label)
                    ForEach(Array(zip(line.groups, lefts)), id: \.0.id) { group, left in chip(line, group).offset(x: Self.label + left) }
                }
                .frame(width: width, height: row, alignment: .leading)
                .accessibilityElement(children: .contain)
                .accessibilityLabel(line.title)
            }
        }
    }

    private static func width(of count: Int) -> CGFloat { count > 99 ? 38 : chip }

    /// The chips over their time, side by side where they would cover each other.
    static func places(_ groups: [(share: Double, count: Int)], in room: CGFloat) -> [CGFloat] {
        var lefts: [CGFloat] = groups.map { min(room - width(of: $0.count), max(0, room * CGFloat($0.share) - width(of: $0.count) / 2)) }
        for index in lefts.indices.dropFirst() { lefts[index] = max(lefts[index], lefts[index - 1] + width(of: groups[index - 1].count)) }
        var limit = room
        for index in lefts.indices.reversed() {
            lefts[index] = min(lefts[index], limit - width(of: groups[index].count))
            limit = lefts[index]
        }
        return lefts
    }

    private func chip(_ line: RecordingLine, _ group: RecordingLine.Group) -> some View {
        // lint-rules-ignore: short list (at most one for each 29 points of the row)
        return Button { shell.go(toSecond: group.atSec) } label: {
            Text(verbatim: "\(group.count)").font(ClipsFont.part(13)).monospacedDigit().foregroundStyle(skin(.ink)).frame(width: Self.width(of: group.count), height: 26)
                .background(skin(line.reason), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(CardPress())
        .instantTooltip("\(line.counted(group.count)), around \(ClipsTime.clock(group.atSec))")
        .accessibilityLabel("\(line.counted(group.count)), around \(ClipsTime.clock(group.atSec))")
    }
}

/// The thing in front in words, and what can be done with it. The keys that belong to the whole recording stand below.
struct RecordingPanel: View {
    let shell: ShellModel
    let model: RecordingModel
    let activity: ClipsActivity
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.recordingPanel")
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 18) {
                VStack(alignment: .leading, spacing: 7) {
                    Text(verbatim: title).font(ClipsFont.part(22)).tracking(-0.3).foregroundStyle(skin(.text)).lineLimit(1)
                    Text(verbatim: says).font(ClipsFont.read(14)).lineSpacing(3).foregroundStyle(skin(.text).opacity(0.86)).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
                VStack(spacing: 11) {
                    main
                    Button { shell.step(1) } label: { KeyLabel(title: "Next moment", letter: "N") }.buttonStyle(.clipsKey(.plain, .small, fills: true)).disabled(shell.items.count < 2)
                }
                .frame(width: 152)
            }
            Spacer(minLength: 8)
            ViewThatFits(in: .horizontal) { keys(.full); keys(.short); keys(.least) }
        }
        .padding(20)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
    }

    /// How many words the keys have room for.
    private enum Words { case full, short, least }

    /// Other ways from here. With the clips of viewers among them the first one is shorter, then the laughs too.
    private func keys(_ words: Words) -> some View {
        HStack(spacing: 8) {
            Button { shell.go(toSecond: model.isInFront ? model.player.second : shell.onStage?.atSec ?? 0) } label: { KeyLabel(title: words == .full ? "Cut another part by hand" : "Cut by hand", symbol: "scissors", letter: "I O") }
                .buttonStyle(.clipsKey(.plain)).instantTooltip("Drag over the landscape, or press I at the start and O at the end")
            ViewerClipsKeys(shell: shell, activity: activity, spike: spikeInFront)
            if activity.lane("chat") == nil {
                Button { model.find() } label: { KeyLabel(title: model.lookJob == nil ? "Read the chat" : "Reading the chat", symbol: "bubble.left") }.buttonStyle(.clipsKey(.plain)).disabled(model.lookJob != nil)
                    .instantTooltip(activity.lanes.first { $0.id == "chat" }?.missing ?? "The chat was not read yet")
            }
            if (activity.signals ?? []).isEmpty, shell.can(ClipsAPI.Measure.name) {
                Button { model.measure.isOpen = true } label: { KeyLabel(title: model.lookJob != nil ? "Looking" : words == .least ? "Laughs" : "Look for laughs", symbol: "face.smiling") }.buttonStyle(.clipsKey(.plain)).disabled(model.lookJob != nil)
                    .instantTooltip("In the whole recording. It says first how long that takes.")
            }
        }
    }

    /// The moment in front, also when the stage shows the clip that was cut of it.
    private var spikeInFront: ClipsActivity.Spike? {
        if model.isByHand { return nil }
        if let chosen = model.chosen { return chosen }
        guard let second = shell.onStage?.atSec else { return nil }
        return activity.spikes.first { second >= $0.fromSec && second < $0.toSec }
    }

    @ViewBuilder private var main: some View {
        // A moment has its one large key on the stage, beside what it would cut.
        if model.waits != nil, shell.activity.paused {
            Button("Go on") { shell.panel.pause(false) }.buttonStyle(.clipsKey(.main, .small, fills: true)).instantTooltip("Starts all work of the app again")
        } else if !model.isInFront, let card = shell.onStage {
            Button("Open the clip") { shell.open(clip: card.id) }.buttonStyle(.clipsKey(.main, .small, fills: true))
        }
    }

    private var title: String {
        if let moment = model.chosen { return model.told?.hook ?? "A moment at \(ClipsTime.clock(moment.fromSec))" }
        if model.isByHand { return "A part by hand" }
        return shell.onStage?.title ?? (shell.items.isEmpty ? "Nothing stood out" : "Choose a moment")
    }

    private var says: String {
        if let waits = model.waits { return waits.hasSuffix(".") ? waits : waits + "." }
        if model.isByHand {
            guard let range = model.range else { return "Press I where the clip starts and O where it ends. Or drag over the landscape." }
            return "From \(ClipsTime.clock(range.lowerBound)) to \(ClipsTime.clock(range.upperBound)), \(ClipsTime.length((range.upperBound - range.lowerBound).rounded()))."
        }
        // The note above has his own words, so here stands why it is one, and what a stranger must know.
        if let moment = model.chosen, let told = model.told { return [moment.says, told.context].filter { !$0.isEmpty }.map(Self.sentence).joined(separator: " ") }
        if let moment = model.chosen { return moment.reasons.prefix(3).map(Self.sentence).joined(separator: " ") }
        if let card = shell.onStage { return card.why.map(\.say).map(Self.sentence).joined(separator: " ") }
        return shell.items.isEmpty ? "The chat stayed calm and nobody clipped it. You can still cut a part by hand." : "Each picture over the landscape is one."
    }

    /// "he laughs for 15 seconds" becomes a sentence of its own.
    nonisolated static func sentence(_ words: String) -> String {
        guard let first = words.first else { return "" }
        return first.uppercased() + words.dropFirst() + (words.hasSuffix(".") || words.hasSuffix(".\"") ? "" : ".")
    }
}
