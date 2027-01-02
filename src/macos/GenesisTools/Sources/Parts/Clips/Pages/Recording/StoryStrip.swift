import SwiftUI

/// His words under the landscape: who could read them and what that uses, the reading as it runs, and then the stories that
/// it found as notes on paper. It has one height in every state, so nothing on the page moves when an answer comes.
struct StoryStrip: View {
    static let height: CGFloat = 96

    let shell: ShellModel
    let model: RecordingModel
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    /// Whether the page has a place for it. A video of YouTube nearly always has words, so its place is kept from the start.
    static func shows(_ model: RecordingModel) -> Bool {
        if !model.stories.isEmpty { return true }
        return switch model.reading.state {
        case .nothing: false
        case .asking: (model.activity.value?.vod.site ?? model.known?.site) == "youtube"
        default: true
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.storyStrip")
        Group {
            switch model.reading.state {
            case .reads(let job): reads(job)
            case .failed(let failure):
                slip("It stopped before the end", failure.sentence, mood: .oops) {
                    again(failure, help: "It goes on where it stopped") { model.reading.start() }
                }
            case _ where !model.stories.isEmpty: stories
            case .offer(let account): offer(account)
            case .needs(let why):
                slip("Claude could read what he says", why) {
                    Button("Choose an account") { ClipsSettings.show(shell, tab: .who) }.buttonStyle(.clipsKey(.paper))
                }
            case .isDone: slip("No story stands alone here", "Claude read all of it. The moments above come from the chat, the sound and the viewers.", mood: .sleeps) { EmptyView() }
            case .asking, .nothing: slip("What does he tell?", "Looking for his words") { EmptyView() }
            case .unwritten(let workSec):
                slip("Nobody wrote down what he says", "This Mac can do it, for free, in about \(Self.minutes(workSec)).") {
                    Button("Read this stream") { model.reading.write() }.buttonStyle(.clipsKey(.paper)).instantTooltip("This Mac writes the words down. Nothing is sent anywhere.")
                }
            case .writes(let job):
                runs(job, working: "This Mac writes down what he says", otherwise: "You can go on here. Claude can read it when the words are there.", stopHelp: "What it has written stays")
            case .writeFailed(let failure):
                slip("It stopped before the end", failure.sentence, mood: .oops) {
                    again(failure, help: "It goes on where it stopped") { model.reading.write() }
                }
            case .planFailed(let failure):
                slip("Nobody wrote down what he says", failure.sentence, mood: .oops) {
                    again(failure, help: "Asks again whether this Mac can write it down") { model.reading.askPlanAgain() }
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: Self.height)
    }

    // MARK: Before and while it reads

    /// The keys under a failure: what the program said, and once more.
    private func again(_ failure: ClipsFailure, help: String, _ retry: @escaping () -> Void) -> some View {
        HStack(spacing: 8) {
            if !failure.detail.isEmpty { DetailKey(text: failure.detail) }
            Button("Try again", action: retry).buttonStyle(.clipsKey(.paper)).instantTooltip(help)
        }
    }

    private func offer(_ account: String) -> some View {
        slip("Find the stories he tells", "\(Self.reach(model.reading.answer?.words.share)) It uses your Claude plan (\(account)) and no money.", help: model.reading.answer?.words.say) {
            Button("Let Claude read it") { model.reading.start() }.buttonStyle(.clipsKey(.paper)).instantTooltip("His words go to Claude. Nothing is cut or posted.")
        }
    }

    /// How much of the evening there are words for.
    static func reach(_ share: Double?) -> String {
        let percent = share.map { Int(($0 * 100).rounded()) }
        let what = switch percent {
        case nil: "what he said"
        case .some(98...): "the whole evening"
        case .some(let percent): "\(max(1, percent))% of the evening"
        }
        return "Claude reads \(what) and picks what a stranger understands."
    }

    private func reads(_ job: ClipsJob?) -> some View {
        runs(job, working: "Claude reads what he said", otherwise: "You can go on here. The stories come by themselves.", stopHelp: "What it has read stays")
    }

    /// A job of this page: its share, and the key that stops it.
    private func runs(_ job: ClipsJob?, working: String, otherwise: String, stopHelp: String) -> some View {
        let isHeld = job?.state == .queued && shell.activity.paused
        let title = isHeld ? "You stopped all work" : job?.state == .queued ? "It waits for its turn" : working
        return slip(title, isHeld ? "It starts when all work goes on." : job?.message ?? otherwise, mood: isHeld ? .sleeps : .works, share: job?.state == .running ? job?.progress ?? 0 : nil) {
            if isHeld {
                Button("Go on") { shell.panel.pause(false) }.buttonStyle(.clipsKey(.paper)).instantTooltip("Starts all work of the app again")
            } else if let job {
                Button("Stop") { shell.panel.stop(job) }.buttonStyle(.clipsKey(.paper)).instantTooltip(stopHelp)
            }
        }
    }

    /// Whole minutes, rounded up: "29 minutes".
    static func minutes(_ workSec: Double) -> String {
        Plural.count(max(1, Int((workSec / 60).rounded(.up))), "minute")
    }

    private func slip(_ title: String, _ words: String, mood: SnipDrawing.Mood? = nil, share: Double? = nil, help: String? = nil, @ViewBuilder key: () -> some View) -> some View {
        HStack(spacing: 16) {
            Group {
                if let mood, shell.choices.snip != .never { Snip(size: 36, mood: mood) } else { ReasonSign(reason: .said, size: 50, tilt: -7) }
            }
            .frame(width: 52)
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: title).font(ClipsFont.part(18)).tracking(-0.3).foregroundStyle(skin(.text)).lineLimit(1).minimumScaleFactor(0.82).accessibilityAddTraits(.isHeader)
                Text(verbatim: words).font(ClipsFont.read(13)).lineSpacing(1.5).foregroundStyle(skin(.text).opacity(0.86)).lineLimit(share == nil ? 3 : 1).fixedSize(horizontal: false, vertical: true)
                    .modifier(TooltipWhen(text: help))
                if let share {
                    Capsule().fill(skin(.text).opacity(0.14)).frame(height: 8)
                        .overlay(alignment: .leading) { GeometryReader { place in Capsule().fill(skin(.said, .sign)).frame(width: max(8, place.size.width * min(1, share))) } }
                        .padding(.top, 4)
                        .accessibilityElement()
                        .accessibilityLabel("How much is read")
                        .accessibilityValue("\(Int((share * 100).rounded()))%")
                }
            }
            Spacer(minLength: 0)
            key().fixedSize()
        }
        .padding(.horizontal, 20)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(skin(.said, .band), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    // MARK: What it found

    private var stories: some View {
        HStack(spacing: 18) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: Plural.count(model.stories.count, "story", "stories")).font(ClipsFont.part(20)).tracking(-0.4).foregroundStyle(skin(.text)).lineLimit(1)
                Text("in his words, the best first").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
            .frame(width: 104, alignment: .leading)
            .accessibilityElement(children: .combine)
            ScrollViewReader { reader in
                ScrollView(.horizontal) {
                    HStack(spacing: 14) {
                        // lint-rules-ignore: short list (a reader names at most a few for each quarter of an hour)
                        ForEach(model.stories) { story in StoryNote(shell: shell, model: model, story: story) }
                    }
                    // Room for the ring and the tilt.
                    .padding(.horizontal, 8)
                    .frame(height: Self.height)
                    .scrollOverflowContent()
                }
                .scrollIndicators(.never)
                .scrollOverflowHints(.horizontal)
                .onChange(of: model.moment) { _, now in
                    guard let now, model.stories.contains(where: { $0.id == now }) else { return }
                    withAnimation(moves.animation(ClipsMotion.land)) { reader.scrollTo(now) }
                }
            }
        }
    }
}

/// One story as a note on paper: the sentence that carries it and where he says it. A click puts that place on the stage.
private struct StoryNote: View {
    let shell: ShellModel
    let model: RecordingModel
    let story: ClipsCandidate
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false

    var body: some View {
        let range = story.fromSec...max(story.fromSec + 1, story.toSec), clip = shell.clip(in: range), quote = story.told?.quote ?? ""
        let isFront = model.moment == story.id || clip != nil && !model.isInFront && shell.chosen == clip?.id
        let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
        Button { shell.open(story: story) } label: {
            VStack(alignment: .leading, spacing: 5) {
                Text(verbatim: "\u{201C}\(quote)\u{201D}").font(.system(size: 14, weight: .heavy, design: .rounded)).lineLimit(2).minimumScaleFactor(0.9).multilineTextAlignment(.leading)
                Spacer(minLength: 0)
                HStack(spacing: 6) {
                    if let level = story.level { LevelMark(level: level, size: 10) }
                    if story.danger?.isRed == true { DangerMark(size: 10) }
                    Text(verbatim: "\(ClipsTime.clock(story.told?.quoteSec ?? story.fromSec)), \(ClipsTime.length(story.toSec - story.fromSec))").monospacedDigit()
                    if clip != nil {
                        Image(systemName: "film").font(.system(size: 10, weight: .bold))
                        Text("a clip")
                    }
                }
                .font(ClipsFont.label(12)).foregroundStyle(skin(.inkSecond)).lineLimit(1)
            }
            .foregroundStyle(skin(.ink))
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(width: 214, height: 78, alignment: .topLeading)
            .background(shape.fill(skin(.said)).shadow(color: .black.opacity(0.22), radius: 3, y: 2))
            .overlay { if isFront { RoundedRectangle(cornerRadius: 16, style: .continuous).inset(by: -4.5).strokeBorder(skin(.text), lineWidth: 3) } }
            .rotationEffect(.degrees(isPointed && moves.isFull || isFront ? 0 : SignDrawing.tilt(story.id) / 9))
            .contentShape(shape)
        }
        .buttonStyle(CardPress())
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .instantTooltip(story.reasons?.first ?? quote)
        .accessibilityLabel("\(quote). At \(ClipsTime.clock(story.told?.quoteSec ?? story.fromSec)). \(story.reasons?.first ?? "")")
        .accessibilityAddTraits(isFront ? .isSelected : [])
        .id(story.id)
    }
}
