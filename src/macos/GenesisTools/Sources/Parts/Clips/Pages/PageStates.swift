import SwiftUI

/// The name of a page, in its largest letters.
struct PageTitle: View {
    let words: String
    var size: CGFloat = 38
    @Environment(\.clipsSkin) private var skin

    init(_ words: String, size: CGFloat = 38) {
        self.words = words
        self.size = size
    }

    var body: some View {
        Text(verbatim: words).font(ClipsFont.page(size)).tracking(ClipsFont.tracking(size)).foregroundStyle(skin(.text)).lineLimit(1).minimumScaleFactor(0.6).frame(height: size).accessibilityAddTraits(.isHeader)
    }
}

/// A page with nothing on it: Snip, one large sentence, one fact, and the next step.
struct PageEmpty: View {
    let title: String
    let fact: String
    var key: String?
    var mood = SnipDrawing.Mood.looks
    var act: () -> Void = {}
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.pageEmpty")
        VStack(spacing: 0) {
            Snip(size: 74, mood: mood)
            Text(verbatim: title).font(ClipsFont.page(32)).tracking(-0.8).foregroundStyle(skin(.text)).padding(.top, 26).accessibilityAddTraits(.isHeader)
            Text(verbatim: fact).font(ClipsFont.read(15)).lineSpacing(3).foregroundStyle(skin(.second)).multilineTextAlignment(.center).frame(maxWidth: 420).padding(.top, 10)
            if let key { Button(key, action: act).buttonStyle(.clipsKey(.main, .large)).padding(.top, 26) }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

extension EnvironmentValues {
    /// There while all work is stopped: it starts the work again.
    var clipsGoOn: (@MainActor () -> Void)? {
        get { self[GoOnKey.self] }
        set { self[GoOnKey.self] = newValue }
    }
}

/// While all work is stopped, every page that could not be read gets the key that starts it again.
struct OffersGoOn: ViewModifier {
    let shell: ShellModel

    func body(content: Content) -> some View {
        content.environment(\.clipsGoOn, goOn)
    }

    private var goOn: (@MainActor () -> Void)? {
        guard shell.activity.paused else { return nil }
        return { shell.panel.pause(false) }
    }
}

private struct GoOnKey: EnvironmentKey {
    static let defaultValue: (@MainActor () -> Void)? = nil
}

/// A page that could not be read says three things: what failed, that nothing is lost, and what to do.
struct PageFailed: View {
    let failure: ClipsFailure
    let retry: () -> Void
    @Environment(\.clipsSkin) private var skin
    @Environment(\.clipsGoOn) private var goOn
    @State private var showsDetail = false

    /// The service words a refusal for a command or an agent. In this window he himself reads it, so while he has stopped
    /// all work it says what he can press here.
    static func title(of failure: ClipsFailure, isHeld: Bool) -> String {
        isHeld && failure.code == -32002 ? "You stopped all work. Press Go on, and this works again." : failure.sentence
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.pageFailed")
        if failure.isUnknownMethod { PageEmpty(title: failure.sentence, fact: failure.detail, mood: .sleeps) } else { failed }
    }

    private var keys: some View {
        HStack(spacing: 10) {
            startKey.buttonStyle(.clipsKey(.main, .large))
            if !failure.detail.isEmpty { Button("What happened") { showsDetail.toggle() }.buttonStyle(.clipsKey(.plain, .large)) }
        }
    }

    private var startKey: Button<Text> {
        if let goOn { return Button("Go on") { goOn() } }
        return Button("Try again") { retry() }
    }

    private var failed: some View {
        VStack(spacing: 0) {
            Snip(size: 74, mood: .oops)
            Text(verbatim: Self.title(of: failure, isHeld: goOn != nil)).font(ClipsFont.page(28)).tracking(-0.7).foregroundStyle(skin(.text)).multilineTextAlignment(.center).padding(.top, 26).accessibilityAddTraits(.isHeader)
            Text("Your clips are safe on this Mac. Nothing was changed.").font(ClipsFont.read(15)).foregroundStyle(skin(.second)).padding(.top, 10)
            keys
            .padding(.top, 26)
            if showsDetail {
                Text(verbatim: failure.detail).font(.system(size: 12, design: .monospaced)).foregroundStyle(skin(.second)).textSelection(.enabled).padding(.top, 18)
            }
        }
        .frame(maxWidth: 560)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // The work goes again, so the page reads again by itself.
        .onChange(of: goOn == nil) { _, isFree in if isFree { retry() } }
    }
}

/// The first read of a page. It is short, so there is one word and nothing that moves.
struct PageWaits: View {
    let title: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.pageWaits")
        VStack(spacing: 18) {
            Snip(size: 54, mood: .works)
            Text(verbatim: title).font(ClipsFont.part(18)).foregroundStyle(skin(.second))
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

/// Nothing came in: what the app looked at, and what comes next.
struct TodayEmpty: View {
    let shell: ShellModel
    let today: ClipsToday

    var body: some View {
        let _ = RenderProbe.hit("clips.todayEmpty")
        // Who streams now is the best news of a quiet evening.
        let live = shell.streamers.first { $0.live }
        if let held = shell.heldWords {
            PageEmpty(title: "All work is stopped", fact: held, key: "Go on", mood: .sleeps) { shell.panel.pause(false) }
        } else if isWorking {
            PageEmpty(title: "The first clips are on their way", fact: "\(shell.activity.say). Each clip shows here as soon as it is ready.", key: "Show the work", mood: .works) { shell.showsWork = true }
        } else if let run = shell.work.prepareRuns.first(where: { $0.isFruitless() }), let id = run.sourceId, today.clips.isEmpty {
            PageEmpty(title: "Nothing stood out", fact: "\u{201C}\(run.title ?? "This stream")\u{201D} has no moment that the app would cut by itself. Look at its moments, and cut the one that you like.", key: "Look at the moments", mood: .looks) { shell.open(recording: id) }
        } else { PageEmpty(title: "Nothing new", fact: live.map { "\($0.name) is live now." + ($0.after == .prepare ? " His clips come after he stops." : "") } ?? words, key: "Add a streamer", mood: .sleeps) { shell.work.asksForAddress = true } }
    }

    /// A page that says "nothing" while the app works on the first clips looks like nothing happened.
    private var isWorking: Bool { shell.activity.running + shell.activity.waiting > 0 && !shell.activity.paused || shell.work.prepareRuns.contains { $0.state == .running } }

    private var words: String {
        if !shell.can(ClipsAPI.Watch.name) { return "The next clips show here by themselves." }
        return shell.streamers.contains { $0.watched } ? "No stream ended since you last looked. The next one shows here by itself." : "You watch nobody yet. Paste the link of a stream, and its best moments show here."
    }
}
