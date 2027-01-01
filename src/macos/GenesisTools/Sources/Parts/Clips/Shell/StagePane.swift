import SwiftUI

/// The clip that is in front of a person: exactly what would be posted, nothing lies on it. Under it its sound as a hill with
/// what happens in it, and on the hill the keys.
struct StagePane<Keys: View, Over: View>: View {
    let shell: ShellModel
    let clip: CGSize
    let card: ClipCard?
    @ViewBuilder let keys: (ClipCard) -> Keys
    /// What a site puts over the clip, on the page of the text only.
    @ViewBuilder let over: Over
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.stagePane")
        GeometryReader { place in
            let edge = (place.size.width - clip.width) / 2
            ZStack(alignment: .topLeading) {
                if let card {
                    let sound = Hill.smooth(card.sound ?? [], 2)
                    // A clip that is not made yet has no sound to show, and an empty band looks like a fault.
                    if card.isShown {
                        StageHill(player: shell.player, reason: card.reason, seconds: card.stageSec, sound: sound, width: place.size.width)
                            .frame(width: place.size.width, height: StageMeasure.hill)
                            .offset(y: place.size.height - StageMeasure.hill)
                    }
                    StageTitle(shell: shell, card: card, isTight: clip.width < 320).frame(width: clip.width, height: 34).offset(x: edge, y: 12)
                    StagePicture(player: shell.player, card: card, isDrawn: shell.drawing.clip == card.id && card.lost == nil, toggle: shell.playOrPause)
                        .overlay(alignment: .bottom) {
                            if let lost = card.lost, card.gone == nil, ![.planned, .out].contains(shell.stage(of: card)) { LostNotice(shell: shell, card: card, lost: lost) }
                        }
                        .overlay { over.clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous)) }
                        .overlay(alignment: .top) {
                            if let danger = card.danger {
                                DangerLine(danger: danger, play: { shell.player.seek($0); shell.player.play() }, take: { shell.wayOut($0, of: card.id, at: $1) }).padding(10)
                            }
                        }
                        .frame(width: clip.width, height: clip.height)
                        .offset(x: edge, y: 54)
                        .id(card.id)
                        .transition(moves.isFull ? .asymmetric(insertion: .offset(x: 46).combined(with: .opacity), removal: .opacity.animation(ClipsMotion.stageFade)) : .opacity)
                    if card.isShown { StageMarks(id: card.id, marks: card.hillMarks, seconds: card.stageSec, sound: sound, width: place.size.width).offset(y: place.size.height - StageMeasure.hill) }
                    if card.gone == nil, card.isShown { StageClock(player: shell.player, seconds: card.stageSec, width: place.size.width).offset(y: place.size.height - 174) }
                    keys(card).frame(width: clip.width, height: 50).offset(x: edge, y: place.size.height - 80)
                }
            }
            .frame(width: place.size.width, height: place.size.height, alignment: .topLeading)
            .animation(moves.animation(ClipsMotion.next), value: card?.id)
        }
        .background(card.map { skin($0.reason, .room) } ?? skin(.window))
        .clipped()
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The clip")
    }
}

enum StageMeasure {
    static let hill: CGFloat = 214
}

extension StagePane where Over == EmptyView {
    init(shell: ShellModel, clip: CGSize, card: ClipCard?, @ViewBuilder keys: @escaping (ClipCard) -> Keys) {
        self.init(shell: shell, clip: clip, card: card, keys: keys) { EmptyView() }
    }
}

/// Drop, Change and Keep, or what the state of the clip has in their place.
struct ClipKeys: View {
    let shell: ShellModel
    let card: ClipCard
    let width: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.clipKeys")
        let stage = shell.stage(of: card), part = (width - 20) / 3.25
        HStack(spacing: 10) {
            if stage == .planned {
                Button { shell.open(text: card.id) } label: { KeyLabel(title: "Look at the post", letter: "P") }.buttonStyle(.clipsKey(.room, .large, fills: true))
            } else if stage != .out {
                Button { if stage != .dropped || !SecondClick.isNow { shell.decide(card.id, stage == .dropped ? .new : .dropped) } } label: { KeyLabel(title: stage == .dropped ? "Back" : "Drop", letter: "D") }
                    .buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: part)
            }
            Button { shell.open(clip: card.id) } label: { KeyLabel(title: "Change", letter: "E") }
                .buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: part)
            if stage == .out {
                Button("Post again") { shell.open(text: card.id) }.buttonStyle(.clipsKey(.room, .large, fills: true)).instantTooltip("On the sites that do not have it yet")
                if let address = card.out?.lazy.compactMap(\.url).compactMap(URL.init).first {
                    ShareLink(item: address) { Text("Share") }.buttonStyle(.clipsKey(.main, .large, fills: true))
                }
            } else if stage == .kept {
                Button { if !SecondClick.isNow { shell.open(text: card.id) } } label: { KeyLabel(title: "Post", letter: "P") }.buttonStyle(.clipsKey(.main, .large, fills: true))
            } else if stage == .new || stage == .dropped {
                Button { shell.decide(card.id, .kept) } label: { KeyLabel(title: "Keep", letter: "A") }.buttonStyle(.clipsKey(.main, .large, fills: true))
            }
        }
    }
}

/// The clip that shows a look: another one, or the look goes into this one.
struct TryKeys: View {
    let shell: ShellModel
    let card: ClipCard

    var body: some View {
        let _ = RenderProbe.hit("clips.tryKeys")
        HStack(spacing: 10) {
            Button("Another clip") { shell.step(1, around: true) }.buttonStyle(.clipsKey(.room, .large, fills: true))
            if shell.looks.tab == .captions {
                if let style = shell.looks.start.style { Button("Put it in") { shell.put(style: style, into: card.id) }.buttonStyle(.clipsKey(.main, .large, fills: true)).disabled(!shell.can(ClipsAPI.SetCaptions.name)) }
            } else if shell.looks.tab == .layouts {
                Button("Change this one") { shell.open(clip: card.id) }.buttonStyle(.clipsKey(.main, .large, fills: true))
            } else if let effect = shell.looks.effect { Button("Put it in") { shell.put(effect: effect.id, into: card.id) }.buttonStyle(.clipsKey(.main, .large, fills: true)).disabled(!shell.can("effect.add") || shell.looks.seen.refusal != nil) }
        }
    }
}

/// From clip to clip, while a person tunes what counts and wants to see what it finds.
struct WalkKeys: View {
    let shell: ShellModel

    var body: some View {
        HStack(spacing: 10) {
            Button { shell.step(-1) } label: { KeyLabel(title: "Before", symbol: "chevron.left") }.buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: 142)
            Button("Next one") { shell.step(1) }.buttonStyle(.clipsKey(.main, .large, fills: true))
        }
    }
}

/// The keys of a post under its clip: the ones that its state has, the likely one last.
struct PostKeys: View {
    let shell: ShellModel
    let post: ClipsPlan.Card
    let width: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.postKeys")
        // The likely key has the longest word, so it gets more than its third.
        let acts = PostingModel.acts(of: post), likely = acts.first, part = (width - 20) / 3.4
        HStack(spacing: 10) {
            if let row = shell.unsentLink(post) {
                if let likely { Button(likely.title) { shell.posting.act(likely, on: post) }.buttonStyle(.clipsKey(.room, .large, fills: true)) }
                if let submit = shell.submit(of: post.clipId) { SubmitKey(submit: submit, style: .clipsKey(.room, .large, fills: true)) }
                Button("I sent the link") { shell.sentLink(of: row) }.buttonStyle(.clipsKey(.main, .large, fills: true)).instantTooltip("\(shell.program(of: post.clipId) ?? "The programme") pays only for clips whose link you hand in")
            } else {
                ForEach(acts.dropFirst().filter { ![.time, .move, .change].contains($0) }.prefix(1), id: \.self) { act in
                    Button { shell.posting.act(act, on: post) } label: { Text(act.title).lineLimit(1).minimumScaleFactor(0.7) }.buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: part)
                }
                Button { shell.open(clip: post.clipId) } label: { KeyLabel(title: "Change", letter: "E") }.buttonStyle(.clipsKey(.room, .large, fills: true)).frame(width: part)
                if let likely { Button(likely.title) { shell.posting.act(likely, on: post) }.buttonStyle(.clipsKey(.main, .large, fills: true)) }
            }
        }
    }
}

/// The movie, with its own first picture until it has a frame.
private struct StagePicture: View {
    let player: ClipsPlayer
    let card: ClipCard
    /// The clip as it would be posted is made at this moment.
    let isDrawn: Bool
    let toggle: () -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var hasStarted = false

    var body: some View {
        let _ = RenderProbe.hit("clips.stagePicture")
        ZStack {
            StageStart(player: player) { hasStarted = true }
            if card.isShown { Color.black } else { skin(.field) }
            ClipsPicture(path: card.still, pixels: 1400) { image in
                if image.width > image.height {
                    // Not made upright yet: the whole picture stands in its own soft light, as the movie does when it plays.
                    FilledPicture(image: image).blur(radius: 28, opaque: true).overlay(.black.opacity(0.35))
                    Image(decorative: image, scale: 1).resizable().interpolation(.high).aspectRatio(contentMode: .fit)
                } else { FilledPicture(image: image) }
            }
            // The first frame of a clip is seldom its best one, so its poster stands there until somebody plays or goes to a second.
            if card.plays != nil, player.status == .ready { PlayerSurface(player: player).opacity(hasStarted ? 1 : 0) }
            if isDrawn { StageDraws().transition(.opacity) }
            if card.gone != nil { GoneNotice(card: card) } else if !card.isShown { UnmadeNotice(card: card) }
        }
        .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 26, style: .continuous).strokeBorder(.white.opacity(0.28), lineWidth: 0.5))
        .shadow(color: skin(.stageShadow), radius: 20, y: 16)
        .contentShape(Rectangle())
        .onTapGesture(perform: toggle)
        .accessibilityElement()
        .accessibilityLabel("\(card.title), \(ClipsTime.length(card.stageSec))")
        .accessibilityAddTraits(.startsMediaSession)
        .accessibilityAction { toggle() }
    }
}

/// Over a picture that is not the finished clip yet: what is done, and that it comes by itself.
private struct StageDraws: View {
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        HStack(spacing: 9) {
            Snip(size: 20, mood: .works)
            Text("Making it look as it will be posted").font(ClipsFont.label(13)).foregroundStyle(skin(.ink)).fixedSize()
        }
        .padding(.leading, 10).padding(.trailing, 14)
        .frame(height: 36)
        .background(skin(.paper), in: Capsule())
        .shadow(color: .black.opacity(0.3), radius: 6, y: 3)
        .frame(maxHeight: .infinity, alignment: .bottom)
        .padding(.bottom, 18)
        .allowsHitTesting(false)
        .accessibilityElement(children: .combine)
    }
}

/// Hears the first play or the first jump. It reads the clock of the player alone, so the picture is not drawn again for it.
private struct StageStart: View {
    let player: ClipsPlayer
    let started: () -> Void

    var body: some View {
        let _ = RenderProbe.hit("clips.stageStart")
        Color.clear.onChange(of: player.isPlaying || player.second > 0.05, initial: true) { _, now in if now { started() } }
    }
}

/// The sound of the clip. What has played has the full colour; a drag goes to a second.
struct StageHill: View {
    let player: ClipsPlayer
    /// nil: nobody measured why, and the hill is neutral.
    let reason: ClipsReason?
    let seconds: Double
    let sound: [Double]
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.stageHill")
        // Without a curve the ground is flat and still says how far the clip is.
        let curve = sound.count > 1 ? sound : [0, 0]
        ZStack(alignment: .leading) {
            Hill(values: curve, floor: 0.4).fill(skin(reason, .rest))
            PlayedPart(player: player, duration: seconds, width: width) { Hill(values: curve, floor: 0.4).fill(skin(reason)) }
        }
        .contentShape(Rectangle())
        .gesture(DragGesture(minimumDistance: 0)
            .onChanged {
                StepPace.step("clips.stage.scrub.drag")
                player.seek($0.location.x / max(1, width) * seconds)
            }
            .onEnded { _ in StepPace.end("clips.stage.scrub.drag") })
        .accessibilityHidden(true)
    }
}

/// Only this reads the clock of the player, so a playing clip draws one mask again and no page.
private struct PlayedPart<Content: View>: View {
    let player: ClipsPlayer
    let duration: Double
    let width: CGFloat
    @ViewBuilder let content: Content

    var body: some View {
        let _ = RenderProbe.hit("clips.playedPart")
        content.mask(alignment: .leading) { Rectangle().frame(width: max(0, min(1, player.second / max(0.1, duration))) * width) }
    }
}

/// What happens in the clip, at its second. The signs stand on the hill and never on the picture.
struct StageMarks: View {
    /// The clip: its signs lean the same way each time.
    let id: String
    let marks: [ClipCard.Mark]
    let seconds: Double
    let sound: [Double]
    let width: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.stageMarks")
        ZStack(alignment: .topLeading) {
            Color.clear
            ForEach(Array(Self.places(marks, seconds: seconds, width: width).enumerated()), id: \.offset) { index, place in
                let ground = (0.4 + Hill.height(of: sound, at: (place.x + 16) / max(1, width)) * 0.6) * StageMeasure.hill
                ReasonSign(reason: place.reason, size: 32, tilt: SignDrawing.tilt(id, index), says: place.says)
                    .offset(x: place.x, y: StageMeasure.hill - max(84, min(ground - 12, 138)) - 32)
            }
        }
        .frame(width: width, height: StageMeasure.hill)
        .allowsHitTesting(true)
    }

    struct Place: Equatable {
        let reason: ClipsReason
        let x: CGFloat
        var says: String
    }

    /// No sign covers another one: two laughs that meet are one sign that says both, and a shout beside a laugh stands next to it.
    static func places(_ marks: [ClipCard.Mark], seconds: Double, width: CGFloat) -> [Place] {
        var found: [Place] = []
        for mark in marks.sorted(by: { $0.fromSec < $1.fromSec }) {
            let x = min(width - 40, max(8, width * min(1, mark.fromSec / max(0.1, seconds)) - 16)), near = found.indices.filter { abs(found[$0].x - x) < 34 }
            if let same = near.first(where: { found[$0].reason == mark.reason }) {
                found[same].says += "\n" + sentence(mark)
            } else {
                let beside = (near.map { found[$0].x }.max() ?? x - 34) + 34
                if beside <= width - 40, !found.contains(where: { abs($0.x - max(x, beside)) < 34 }) { found.append(Place(reason: mark.reason, x: max(x, beside), says: sentence(mark))) }
            }
        }
        return Array(found.prefix(12))
    }

    /// "He laughs, 0:16 to 0:19"
    static func sentence(_ mark: ClipCard.Mark) -> String {
        "\(mark.say.prefix(1).uppercased() + mark.say.dropFirst()), \(ClipsTime.clock(mark.fromSec)) to \(ClipsTime.clock(mark.toSec))"
    }
}

/// The second under the playhead, on its pin.
struct StageClock: View {
    let player: ClipsPlayer
    let seconds: Double
    let width: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.stageClock")
        let at = max(0, min(1, player.second / max(0.1, seconds))) * width, own = ClockPin.width(60, player)
        ClockPin(player: player, seconds: seconds).frame(width: own).offset(x: min(width - own + (player.speed == 1 ? 6 : 0), max(-6, at - own / 2)))
    }
}
